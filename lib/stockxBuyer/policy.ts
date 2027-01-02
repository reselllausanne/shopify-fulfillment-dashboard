import { redactSecrets } from "@/lib/stockxBuyer/redact";
import { isRebuyClaimRefusal } from "@/lib/stockxBuyer/rebuyClaimDetail";
import { REFUSAL_RECHECK_MS } from "@/lib/stockxBuyer/queueFairness";
import { addFail, capHit, failureClass, maxAttemptsBlocks, maxAttemptsReason } from "@/lib/stockxBuyer/attemptCap";
import { CARD_DECLINED_HALT_REASON, CARD_DECLINED_REASON, isCardDeclined } from "@/lib/stockxPaymentDiag";

/**
 * Pure policy for the unified StockX buyer (Shopify + Galaxus).
 * No I/O here: everything is unit-tested in policy.test.ts.
 */

export type BuySource = "shopify" | "galaxus";

/** Terminal-ish state of one buy job (one Shopify line or one Galaxus unit). */
export type JobStatus =
  | "bought" // StockX order number linked. Never touched again.
  | "done" // nothing to buy (already matched, dry run, pickup, physical stock)
  | "held" // manual hold (GOAT). Only a human releases it.
  | "too_expensive" // margin / cap verdict. Re-check later, prices move.
  | "no_sellers" // StockX sold out. Never auto rebuy; re-check later.
  | "not_stockx" // item not sold on StockX
  | "needs_review" // slug / size map / possible duplicate. Human or fix required.
  | "retry" // transient failure; waits for `nextAttemptAt`
  | "parked"; // retries exhausted; slow re-check

export type JobOutcome =
  | { kind: "bought"; stockxOrderNumber: string; totalChf: number | null; lane: string | null }
  | { kind: "done"; detail: string }
  | { kind: "verdict"; status: Exclude<JobStatus, "bought" | "done" | "retry" | "parked">; reason: string; detail: string | null }
  /** `checked`: the StockX history was read and Gmail searched; only this line stays blocked. */
  | { kind: "paid_no_number"; totalChf: number | null; lane: string | null; checked?: boolean }
  | { kind: "halt"; reason: string }
  | { kind: "retry"; reason: string; detail: string | null; rotateSession: boolean };

/** Loose input: StockxAutoCheckoutResult | Galaxus result | batch "aborted" row. */
export type RawCheckoutResult = {
  kind: string;
  reason?: string | null;
  detail?: string | null;
  stockxOrderNumber?: string | null;
  totalChf?: number | null;
  lane?: string | null;
};

const INF = Number.POSITIVE_INFINITY;
/** 01- Express, 03- Standard. */
const STOCKX_ORDER_NUMBER = /\b0[13]-[A-Z0-9]{10}\b/;

/** How long a verdict blocks a re-run. Prices and stock move, so most expire. */
export const RECHECK_MS: Record<JobStatus, number> = {
  bought: INF,
  done: INF,
  held: INF,
  too_expensive: REFUSAL_RECHECK_MS,
  no_sellers: REFUSAL_RECHECK_MS,
  not_stockx: REFUSAL_RECHECK_MS,
  needs_review: 3 * 3600_000,
  retry: 0, // governed by nextAttemptAt
  parked: 15 * 60_000,
};

export const MAX_TRIES = Number(process.env.STOCKX_BUYER_MAX_TRIES || 6);

/** Reasons that mean "the page did not behave", never a verdict on the product. */
const TRANSIENT_REASONS = new Set([
  "bot_fail",
  "proxy_blank",
  "oos",
  "express_unparsed",
  "price_moved",
  "multi_price",
  "express_only",
  "wrong_lane_only",
  "setup",
  "cf_abort_45s",
  "cf_no_sticky",
  "cf_sticky_abort",
]);

const SESSION_ROTATE_REASONS = new Set(["proxy_blank", "cf_abort_45s", "cf_no_sticky", "cf_sticky_abort", "proxy_402"]);

/**
 * Pure: the real Place Order button was clicked for this job. Only a linked number or a card
 * decline is a sure answer; anything else (crash, "no charge", wrong lane, retry) is a possible
 * buy that the StockX list must settle. 2026-12-10/11: 25 orphan buys from retries after the click.
 */
export function outcomeAfterPlaceOrderClick(o: JobOutcome): JobOutcome {
  if (o.kind === "bought" || o.kind === "paid_no_number" || o.kind === "halt") return o;
  if (o.kind === "verdict" && o.status === "needs_review" && o.reason === "inflight_possible_buy") return o;
  return { kind: "paid_no_number", totalChf: null, lane: null };
}

/** Pure: map any checkout result to the next action. */
export function classifyResult(r: RawCheckoutResult): JobOutcome {
  const lane = r.lane ? String(r.lane) : null;
  const reason = String(r.reason ?? "unknown");
  const detail = r.detail == null ? null : redactSecrets(r.detail);

  if (r.kind === "easy_buy") {
    if (r.stockxOrderNumber) {
      return {
        kind: "bought",
        stockxOrderNumber: r.stockxOrderNumber,
        totalChf: r.totalChf ?? null,
        lane: laneFromOrderNumber(r.stockxOrderNumber) ?? lane,
      };
    }
    if (/dry_run/i.test(detail ?? "")) return { kind: "done", detail: `dry_run ${detail ?? ""}`.trim() };
    return { kind: "paid_no_number", totalChf: r.totalChf ?? null, lane };
  }

  if (r.kind === "skipped") {
    // Another path (ops cron, stale sweep) is re-buying this very line right now: not "done" for ever.
    // If that buy fails the claim is released and this queue must be able to try again.
    if (isRebuyClaimRefusal(detail)) return { kind: "retry", reason: "rebuy_in_progress", detail, rotateSession: false };
    if (reason === "refunded" && detail === "refund_pending") {
      return { kind: "retry", reason: "refund_pending", detail, rotateSession: false };
    }
    if (reason === "non_stockx") {
      if (String(detail ?? "").startsWith("goat_")) {
        return { kind: "verdict", status: "held", reason: "goat_hold", detail };
      }
      return { kind: "verdict", status: "not_stockx", reason, detail };
    }
    return { kind: "done", detail: `${reason} ${detail ?? ""}`.trim() };
  }

  if (r.kind === "aborted") {
    if (reason === "proxy_402") return { kind: "halt", reason: `proxy_402: ${detail ?? "LemonPrime out of credit"}` };
    return { kind: "retry", reason, detail, rotateSession: SESSION_ROTATE_REASONS.has(reason) };
  }

  // Chrome died before Place Order (a click is settled by outcomeAfterPlaceOrderClick): the batch reopens it.
  if ((reason === "bot_fail" || reason === "setup") && /has been closed|browser has disconnected|Target closed/i.test(detail ?? "")) {
    return { kind: "retry", reason: "browser_closed", detail, rotateSession: false };
  }
  // The order has nothing left to buy for this line (shipped, removed, cancelled). 2026-12: #8091 retried 20 times.
  if (reason === "setup" && /: no open line\b/.test(detail ?? "")) return { kind: "done", detail: `no_open_line ${detail}` };
  // needs_human family
  if (reason === CARD_DECLINED_REASON || (reason === "bot_fail" && isCardDeclined(detail ?? ""))) {
    return { kind: "halt", reason: `${CARD_DECLINED_HALT_REASON}: ${String(detail ?? "").slice(0, 200)}` };
  }
  if (reason === "link_fail") return { kind: "halt", reason: `link_fail: ${detail ?? ""}` };
  // "Stayed on the review page" was read as "no charge", yet StockX had created the order (2026-12-10).
  // Both are possible buys: check the StockX list, never click Place Order again.
  if (reason === "bot_fail" && /paid but no stockx order number|stayed on the review page/i.test(detail ?? "")) {
    return { kind: "paid_no_number", totalChf: r.totalChf ?? null, lane };
  }
  // A failure that names a StockX order means that order exists: a person links it, the buyer never retries.
  if (STOCKX_ORDER_NUMBER.test(detail ?? "") && reason !== "prebuy_dedupe" && reason !== "already_matched") {
    return { kind: "verdict", status: "needs_review", reason: "inflight_possible_buy", detail };
  }
  if (reason === "margin" || reason === "margin_abort" || reason === "cap") {
    return { kind: "verdict", status: "too_expensive", reason, detail };
  }
  if (reason === "oos_no_ask") return { kind: "verdict", status: "no_sellers", reason, detail };
  if (reason === "non_stockx") return { kind: "verdict", status: "not_stockx", reason, detail };
  if (reason === "size_us_map" || reason === "slug" || reason === "size_grid") {
    return { kind: "verdict", status: "needs_review", reason, detail };
  }
  // The duplicate check itself could not run (expired token, Gmail down): nothing seen, nothing bought.
  // The check runs again before every attempt, so a retry is safe.
  if (reason === "prebuy_dedupe" && /prebuy check failed \(fail closed\)/i.test(detail ?? "")) {
    return { kind: "retry", reason: "prebuy_unavailable", detail, rotateSession: false };
  }
  // A possible duplicate (unlinked StockX buy, Gmail receipt) is NEVER bought through.
  if (reason === "prebuy_dedupe" || reason === "already_matched" || reason === "suspect_cheap") {
    return { kind: "verdict", status: "needs_review", reason, detail };
  }
  if (TRANSIENT_REASONS.has(reason) || r.kind === "needs_human") {
    return { kind: "retry", reason, detail, rotateSession: SESSION_ROTATE_REASONS.has(reason) };
  }
  return { kind: "retry", reason, detail, rotateSession: false };
}

/** StockX order number prefix is the real lane: 01- Express, 03- Standard. */
export function laneFromOrderNumber(n: string | null | undefined): "EXPRESS" | "STANDARD" | null {
  const t = String(n ?? "");
  if (t.startsWith("01-")) return "EXPRESS";
  if (t.startsWith("03-")) return "STANDARD";
  return null;
}

/** Exponential backoff with a ceiling: 30s, 1m, 2m, 4m, 8m, 15m. */
export function backoffMs(tries: number): number {
  const n = Math.max(1, Math.floor(tries));
  return Math.min(15 * 60_000, 30_000 * 2 ** (n - 1));
}

export type JobState = {
  key: string;
  status: JobStatus;
  reason: string;
  detail?: string | null;
  at: number;
  tries: number;
  nextAttemptAt?: number | null;
  stockxOrderNumber?: string | null;
  totalChf?: number | null;
  lane?: string | null;
  source?: BuySource;
  orderRef?: string;
  title?: string;
  /** Durable failure counters per error class (see attemptCap.ts). */
  failCounts?: Record<string, number>;
};

/** Pure: is a stored state still blocking a new attempt at `now`? */
export function stateBlocks(s: JobState | undefined, now: number): boolean {
  if (!s) return false;
  if (maxAttemptsBlocks(s)) return true; // capped line: only a release / higher limit frees it
  // A possible buy never times out: the halt heal (StockX list shows no buy) or a person releases it.
  if (s.status === "needs_review" && (s.reason === "paid_no_number" || s.reason === "inflight_possible_buy")) return true;
  if (s.status === "retry") return s.nextAttemptAt != null && now < s.nextAttemptAt;
  return now - s.at < RECHECK_MS[s.status];
}

/** Pure: a manual hold (console or CLI). Only a person releases it, whatever the channel. */
export function isManualHold(s: JobState | undefined): boolean {
  return s?.status === "held";
}

/**
 * Pure: copy into the running supervisor the holds a fresh ledger read carries. A hold written by another process
 * (the ops console) must stop the buyer without a restart. The ledger keeps the latest event per key, so a held
 * state in the fresh read is the current one. Returns how many keys became held.
 */
export function mergeFreshHolds(current: Map<string, JobState>, fresh: Map<string, JobState>): number {
  let added = 0;
  for (const [key, s] of fresh) {
    if (!isManualHold(s) || isManualHold(current.get(key))) continue;
    current.set(key, s);
    added += 1;
  }
  return added;
}

/** Pure: next state after an outcome. */
export function applyOutcome(
  prev: JobState | undefined,
  base: Pick<JobState, "key" | "source" | "orderRef" | "title">,
  out: JobOutcome,
  now: number
): JobState {
  const tries = (prev?.tries ?? 0) + 1;
  // Durable per-class failure counters: kept across passes, dropped once the line is bought / done.
  let failCounts = prev?.failCounts;
  const countFailure = (reason: string, detail: string | null | undefined) => {
    const cls = failureClass(reason, detail);
    if (cls) failCounts = addFail(failCounts, cls);
    return cls;
  };
  if (out.kind === "retry") countFailure(out.reason, out.detail);
  else if (out.kind === "verdict" && out.status === "needs_review" && ["size_us_map", "size_grid", "slug"].includes(out.reason)) {
    countFailure(out.reason, out.detail);
  }
  const hit = out.kind === "retry" || out.kind === "verdict" ? capHit(failCounts) : null;
  const common = { ...base, at: now, tries, ...(failCounts && out.kind !== "bought" && out.kind !== "done" ? { failCounts } : {}) };
  if (hit && (out.kind === "retry" || out.kind === "verdict")) {
    return {
      ...common,
      status: "needs_review",
      reason: maxAttemptsReason(hit.cls),
      detail: out.kind === "retry" ? out.detail : out.detail,
    };
  }
  switch (out.kind) {
    case "bought":
      return {
        ...common,
        status: "bought",
        reason: "bought",
        stockxOrderNumber: out.stockxOrderNumber,
        totalChf: out.totalChf,
        lane: out.lane,
      };
    case "done":
      return { ...common, status: "done", reason: out.detail };
    case "verdict":
      return { ...common, status: out.status, reason: out.reason, detail: out.detail };
    case "paid_no_number":
      // Money may have left. Never retry blind: reconcile first.
      return { ...common, status: "needs_review", reason: "paid_no_number", totalChf: out.totalChf, lane: out.lane };
    case "halt":
      return { ...common, status: "needs_review", reason: out.reason };
    case "retry": {
      if (tries >= MAX_TRIES) {
        return { ...common, status: "parked", reason: `retry_exhausted:${out.reason}`, detail: out.detail };
      }
      return {
        ...common,
        status: "retry",
        reason: out.reason,
        detail: out.detail,
        nextAttemptAt: now + backoffMs(tries),
      };
    }
  }
}

/**
 * Cancelled StockX order → rebuy? Only if the order is cancelled AND the product is still
 * buyable. A sold-out pair is never rebought (it would just fail or overpay).
 */
export function shouldRebuyCancelled(input: {
  stockxStatus: string | null | undefined;
  shopifyCancelled: boolean;
  precheckStatus: string | null | undefined;
  alreadyRebought: boolean;
}): { rebuy: boolean; reason: string } {
  const st = String(input.stockxStatus ?? "").toUpperCase();
  if (!(st.includes("CANCEL") || st.includes("REFUND"))) return { rebuy: false, reason: "not_cancelled" };
  if (input.shopifyCancelled) return { rebuy: false, reason: "shopify_order_cancelled" };
  if (input.alreadyRebought) return { rebuy: false, reason: "already_rebought" };
  const p = String(input.precheckStatus ?? "");
  if (p === "oos_no_ask") return { rebuy: false, reason: "sold_out" };
  if (p === "excluded_brand") return { rebuy: false, reason: p };
  // `no_variant_match` = our price table lacks the pair, not a verdict on StockX (#7890, blocked for weeks): the
  // buyer goes to the page, whose own margin and size checks decide, exactly as for a first buy.
  if (p === "too_expensive") return { rebuy: false, reason: "too_expensive" };
  return { rebuy: true, reason: p === "buyable" ? "buyable" : `precheck_${p || "unknown"}` };
}

/**
 * Place Order click that never left the review page. The button is still there,
 * so nothing was charged. Must not be treated as a paid order with a missing number.
 */
export function reviewPageStillOpen(url: string | null | undefined, body: string | null | undefined): boolean {
  const u = String(url ?? "");
  const b = String(body ?? "");
  if (!/\/buy\//i.test(u)) return false;
  if (/commande confirm[ée]e?|order confirmed|merci pour votre commande|thanks for your order/i.test(b)) return false;
  return /passer commande|place order/i.test(b);
}

/** Stable idempotency key per buy job. */
export function jobKey(src: BuySource, parts: { lineItemId?: string | null; orderRef: string; lineId?: string; unitIndex?: number }): string {
  if (src === "shopify") {
    const id = String(parts.lineItemId ?? "").replace(/\D/g, "");
    return id ? `shopify:${id}` : `shopify:${parts.orderRef}`;
  }
  return `galaxus:${parts.lineId ?? parts.orderRef}:${parts.unitIndex ?? 0}`;
}

export type QueueEntry = {
  key: string;
  source: BuySource;
  createdAt: number;
  /** Customer chose Express (Shopify). */
  express: boolean;
};

/**
 * Pure ordering. Shopify before Galaxus (customer speed), Express before Standard,
 * then oldest first. Stable on ties.
 */
export function orderQueue<T extends QueueEntry>(entries: T[]): T[] {
  const rank = (e: QueueEntry) => (e.source === "shopify" ? (e.express ? 0 : 1) : 2);
  return entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => rank(a.e) - rank(b.e) || a.e.createdAt - b.e.createdAt || a.i - b.i)
    .map((x) => x.e);
}
