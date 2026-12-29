/**
 * Galaxus night buyer: every open Galaxus line (Direct Delivery + Warehouse), oldest first,
 * one pair at a time, StockX deep-link checkout, no human.
 *
 * Lane: Express if on page and margin >= 0, else Standard (then Express) if loss <= MAX_LOSS_PCT
 * (default 10 %), else report. See chooseLaneByGalaxusNoLoss.
 * Verdicts that end a pair: bought, too_expensive, no_sellers, not_stockx, needs_review.
 * Cloudflare / blank / timeout / price moved / lane not verified are NEVER verdicts:
 * same pair, retry. After MAX_TRIES the pair is parked and re-run on the next pass
 * (queue stays oldest first, never starves the rest).
 * One sticky proxy IP per browser session (about 50 min). IP changes only when the
 * session expires or two retryable failures happen in a row.
 * Paid without number: recover from the StockX buying API, link, then continue.
 * Anything ambiguous after a payment: HALT file, no further click.
 */
import { isGalaxusLineExpress } from "@/galaxus/orders/expressDelivery";
import type { LiveQuoteHint } from "@/lib/stockxAutoCheckout/liveQuote";
import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { fetchRecentStockxBuyingOrders } from "@/galaxus/stx/stockxClient";
import { readGalaxusStockxToken } from "@/lib/stockxGalaxusAuth";
import { nextStockxPlaywrightProxy, stockxBrowserProxyMode } from "@/lib/stockxPlaywrightProxy";
import {
  launchStockxContext,
  runStockxAutoCheckoutForGalaxusLine,
  type GalaxusAutoCheckoutResult,
} from "@/lib/stockxCheckout";
import {
  resolveGalaxusStxBuyCandidate,
  type GalaxusBuyCandidate,
} from "@/lib/stockxAutoCheckout/galaxusBuyCandidates";
import { linkStockxBuyToGalaxus } from "@/lib/stockxAutoCheckout/linkAfterBuyGalaxus";
import { isNeverBuyStockx } from "@/lib/stockxAutoCheckout/neverBuyStockx";
import {
  GALAXUS_PREBUY_REASON,
  GALAXUS_PREBUY_UNAVAILABLE_REASON,
  galaxusPrebuyEnabled,
  runGalaxusPrebuyCheck,
} from "@/lib/stockxAutoCheckout/galaxusPrebuyDedupe";
import { isClearlyNotStockxBuyable } from "@/lib/stockxAutoCheckout/nonStockxBuyable";
import { loadOwnedStockIndex, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";
import { aubonneWaitCheck } from "@/lib/aubonne/buyerWait";
import { raiseCardDeclined } from "@/lib/stockxBuyer/cardAlert";
import { addFail, capHit, failureClass, maxAttemptsBlocks, maxAttemptsReason } from "@/lib/stockxBuyer/attemptCap";
import { noteStuckLine } from "@/lib/stockxBuyer/stuckAlert";
import {
  CARD_DECLINED_HALT_REASON,
  CARD_DECLINED_REASON,
  isCardDeclined,
  isPaymentNotCompletedDetail,
  nextPaymentStreak,
  paymentBreakerTripped,
  PAYMENT_BREAKER_LIMIT,
  PAYMENT_BREAKER_MESSAGE,
} from "@/lib/stockxPaymentDiag";
import { postSlack } from "@/lib/stockxAuthAlert";
import { keysReleasedByRefund, linkedBuyBlocksNewPurchase } from "@/lib/stockxBuyer/refundRelease";
import { gtinKey, overrideForLine, readLineOverrides, type LineOverride } from "@/lib/stockxBuyer/lineOverride";
import { REFUSAL_RECHECK_MS } from "@/lib/stockxBuyer/queueFairness";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { waitForStockxConfirmationMail } from "@/lib/stockxBuyer/gmailConfirmation";

export const DATA_DIR = process.env.NIGHT_BUYER_DATA_DIR || path.join(process.cwd(), ".data");
export const ON_FILE = path.join(DATA_DIR, "night-buyer.on");
export const HALT_FILE = path.join(DATA_DIR, "night-buyer.halt");
const STATE_FILE = path.join(DATA_DIR, "night-buyer-state.json");
/** Orders never bought, even when a line-override forces them (comma list, user-managed). */
const HARD_SKIP_ORDERS = new Set(
  (process.env.STOCKX_BUYER_GALAXUS_HARD_SKIP_ORDERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);
const INFLIGHT_FILE = path.join(DATA_DIR, "night-buyer-inflight.json");
const REPORT_FILE = path.join(DATA_DIR, "night-buyer-report.md");

export type PairStatus =
  | "bought"
  | "done"
  | "too_expensive"
  | "no_sellers"
  | "not_stockx"
  | "needs_review"
  | "parked";

export type NightPair = {
  galaxusOrderId: string;
  lineId: string;
  lineNumber: number;
  gtin: string | null;
  productName: string;
  orderDate: Date;
  unitIndex: number;
  qty: number;
  /** direct_delivery | warehouse_delivery (null on legacy state entries). */
  deliveryType?: string | null;
};

export type PairState = {
  status: PairStatus;
  reason: string;
  detail?: string | null;
  at: number;
  tries?: number;
  stockxOrderNumber?: string | null;
  totalChf?: number | null;
  lane?: string | null;
  title?: string;
  orderId?: string;
  /** Durable failure counters per error class (attemptCap.ts). */
  failCounts?: Record<string, number>;
};

/** How long a non-bought verdict stays before the pair is re-checked (prices move). */
export const RECHECK_MS: Record<PairStatus, number> = {
  bought: Number.POSITIVE_INFINITY,
  done: Number.POSITIVE_INFINITY,
  too_expensive: REFUSAL_RECHECK_MS,
  no_sellers: REFUSAL_RECHECK_MS,
  not_stockx: REFUSAL_RECHECK_MS,
  needs_review: 3 * 3600_000,
  parked: 15 * 60_000,
};

export type Outcome =
  | { kind: "bought"; stockxOrderNumber: string; totalChf: number | null; lane: string | null }
  | { kind: "done"; detail: string }
  | {
      kind: "verdict";
      status: Exclude<PairStatus, "bought" | "done" | "parked">;
      reason: string;
      detail: string | null;
    }
  | { kind: "paid_no_number"; totalChf: number | null; lane: string | null }
  | { kind: "surplus"; stockxOrderNumber: string | null; totalChf: number | null; lane: string | null; detail: string | null }
  | { kind: "halt"; reason: string }
  | { kind: "retry"; reason: string; detail: string | null };

/**
 * Surplus pairs seen in ONE pass (one supervisor cycle / one night-buyer sweep).
 * The first is tolerated (the buy is refused as a link, the line is skipped, the buyer goes on): a late buy
 * that arrives after its re-buy is normal. A second one in the same pass means something systemic (a link
 * loop, a bad queue) and money keeps leaving: HALT.
 */
export type SurplusPass = { count: number };
export const SURPLUS_TOLERATED_PER_PASS = 1;

/** Pure-ish: count this surplus on the pass. No pass given = fail closed (halt). */
export function surplusDecision(pass: SurplusPass | undefined): "skip" | "halt" {
  if (!pass) return "halt";
  pass.count += 1;
  return pass.count > SURPLUS_TOLERATED_PER_PASS ? "halt" : "skip";
}

/** Pure: map a checkout result to what the worker does next. */
export function classifyCheckoutResult(r: GalaxusAutoCheckoutResult): Outcome {
  const lane = r.lane ? String(r.lane) : null;
  if (r.kind === "easy_buy") {
    if (r.stockxOrderNumber) {
      return {
        kind: "bought",
        stockxOrderNumber: r.stockxOrderNumber,
        totalChf: r.totalChf ?? null,
        lane,
      };
    }
    if (/dry_run/i.test(r.detail ?? "")) {
      return { kind: "done", detail: `dry_run lane=${lane} total=${r.totalChf ?? "?"} ${r.pickReason ?? ""}`.trim() };
    }
    return { kind: "paid_no_number", totalChf: r.totalChf ?? null, lane };
  }
  if (r.kind === "skipped") {
    return { kind: "done", detail: `${r.reason ?? "skipped"} ${r.detail ?? ""}`.trim() };
  }
  const reason = String(r.reason ?? "unknown");
  const detail = r.detail ?? null;
  if (reason === CARD_DECLINED_REASON || (reason === "bot_fail" && isCardDeclined(detail ?? ""))) {
    return { kind: "halt", reason: `${CARD_DECLINED_HALT_REASON}: ${String(detail ?? "").slice(0, 200)}` };
  }
  if (reason === "surplus") {
    return { kind: "surplus", stockxOrderNumber: r.stockxOrderNumber ?? null, totalChf: r.totalChf ?? null, lane, detail };
  }
  if (reason === "link_fail") return { kind: "halt", reason: `link_fail: ${detail ?? ""}` };
  if (reason === "bot_fail" && /paid but no stockx order number/i.test(detail ?? "")) {
    return { kind: "paid_no_number", totalChf: r.totalChf ?? null, lane };
  }
  if (reason === "margin" || reason === "margin_abort" || reason === "cap") {
    return { kind: "verdict", status: "too_expensive", reason, detail };
  }
  if (reason === "oos_no_ask") {
    return { kind: "verdict", status: "no_sellers", reason, detail };
  }
  if (reason === "non_stockx") {
    return { kind: "verdict", status: "not_stockx", reason, detail };
  }
  if (reason === "size_us_map" || reason === "slug" || reason === "size_grid") {
    return { kind: "verdict", status: "needs_review", reason, detail };
  }
  // proxy_blank, oos (unparsed), express_unparsed, price_moved, multi_price, bot_fail...
  // = Cloudflare / hydrate / click did not stick. Never a verdict.
  return { kind: "retry", reason, detail };
}

/** Pure: which units of a line still need a purchase. */
export function missingUnitIndexes(
  qty: number,
  taken: Array<{ unitIndex: number | null | undefined }>
): number[] {
  const have = new Set(taken.map((t) => Math.max(0, Number(t.unitIndex ?? 0) || 0)));
  const out: number[] = [];
  for (let i = 0; i < Math.max(0, qty); i += 1) if (!have.has(i)) out.push(i);
  return out;
}

export function pairKey(p: Pick<NightPair, "lineId" | "unitIndex">): string {
  return `${p.lineId}:${p.unitIndex}`;
}

/** Pure: is a stored state still blocking a re-run? */
export function stateBlocks(s: PairState | undefined, now: number): boolean {
  if (!s) return false;
  if (maxAttemptsBlocks(s)) return true; // capped line: only a release / higher limit frees it
  return now - s.at < RECHECK_MS[s.status];
}

/** Pure: StockX order number prefix tells the real lane. */
export function laneFromOrderNumber(n: string | null | undefined): "EXPRESS" | "STANDARD" | null {
  const t = String(n ?? "");
  if (t.startsWith("01-")) return "EXPRESS";
  if (t.startsWith("03-")) return "STANDARD";
  return null;
}

/** Pure: keep the same IP until it ages out or N (default 3) retryable failures in a row. */
export const SESSION_MAX_MS = Number(process.env.NIGHT_BUYER_SESSION_MIN || 50) * 60_000;
export function shouldRotateSession(s: { startedAt: number; consecutiveFails: number }, now: number): boolean {
  return now - s.startedAt > SESSION_MAX_MS || s.consecutiveFails >= Number(process.env.NIGHT_BUYER_ROTATE_FAILS || 3);
}

/** `__DELIVERY_TYPES__` is replaced per run: DD only (default) or DD + warehouse (flag). */
const QUEUE_SQL = `
SELECT o."galaxusOrderId" AS "galaxusOrderId", o."orderDate" AS "orderDate", o."deliveryType" AS "deliveryType",
       o."expressDelivery" AS express, l."arrivalDateEnd" AS deadline,
       l.id AS "lineId", l."lineNumber" AS "lineNumber", l.gtin AS gtin,
       l."productName" AS "productName", COALESCE(l.quantity, 0) AS qty
FROM "GalaxusOrder" o
JOIN "GalaxusOrderLine" l ON l."orderId" = o.id
WHERE o."deliveryType" IN (__DELIVERY_TYPES__)
  AND o."archivedAt" IS NULL
  AND o."cancelledAt" IS NULL
  AND o."orderDate" >= $1
  AND o."orderDate" < $2
  AND COALESCE(l.quantity, 0) > 0
  AND l."warehouseMarkedShippedAt" IS NULL
  AND l."closedAt" IS NULL
  AND COALESCE(l.quantity, 0) > COALESCE((
    SELECT SUM(si.quantity)
    FROM "ShipmentItem" si
    INNER JOIN "Shipment" s ON s.id = si."shipmentId"
    WHERE si."orderId" = o.id
      AND (s."delrSentAt" IS NOT NULL OR s."delrStatus"::text = 'UPLOADED')
      AND length(regexp_replace(COALESCE(l.gtin, ''), '[^0-9]', '', 'g')) > 0
      AND right(lpad(regexp_replace(COALESCE(si.gtin14, ''), '[^0-9]', '', 'g'), 14, '0'), 14)
        = right(lpad(regexp_replace(COALESCE(l.gtin, ''), '[^0-9]', '', 'g'), 14, '0'), 14)
  ), 0)
ORDER BY o."orderDate" ASC, o.id ASC, l."lineNumber" ASC
`;

const FORCE_LINE_SQL = `
SELECT o."galaxusOrderId" AS "galaxusOrderId", o."orderDate" AS "orderDate", o."deliveryType" AS "deliveryType",
       l.id AS "lineId", l."lineNumber" AS "lineNumber", l.gtin AS gtin,
       l."productName" AS "productName", COALESCE(l.quantity, 0) AS qty
FROM "GalaxusOrder" o
JOIN "GalaxusOrderLine" l ON l."orderId" = o.id
WHERE o."archivedAt" IS NULL
  AND o."cancelledAt" IS NULL
  AND COALESCE(l.quantity, 0) > 0
  AND l."warehouseMarkedShippedAt" IS NULL
  AND l."closedAt" IS NULL
  AND (
    l.id = ANY($1::text[])
    OR (o."galaxusOrderId" || '|' || ltrim(regexp_replace(COALESCE(l.gtin, ''), '[^0-9]', '', 'g'), '0')) = ANY($2::text[])
  )
`;

/** Pure: the general-queue SQL for the chosen delivery types. Exported for tests. */
export function queueSqlFor(opts: { includeWarehouse: boolean }): string {
  const types = opts.includeWarehouse ? `'direct_delivery', 'warehouse_delivery'` : `'direct_delivery'`;
  return QUEUE_SQL.replace("__DELIVERY_TYPES__", types);
}

async function loadForceLineRows(forces: LineOverride[]): Promise<
  Array<{
    galaxusOrderId: string;
    orderDate: Date;
    lineId: string;
    lineNumber: number;
    gtin: string | null;
    productName: string;
    qty: number | bigint;
    deliveryType?: string | null;
  }>
> {
  const lineIds = forces.map((f) => f.lineId).filter((id): id is string => Boolean(id));
  const pairs = forces.filter((f) => f.orderId && f.gtin).map((f) => `${f.orderId}|${gtinKey(f.gtin)}`);
  if (!lineIds.length && !pairs.length) return [];
  return prisma.$queryRawUnsafe(FORCE_LINE_SQL, lineIds, pairs);
}

export async function buildNightQueue(opts: {
  since: Date;
  /** Exclusive upper bound (Zurich day end = next day 00:00). Omit = no ceiling. */
  until?: Date | null;
  skipOrders: Set<string>;
  /** Order ids that stay eligible even when orderDate is past `until`. */
  includeOrders?: string[];
  /**
   * Explicit lines to buy even when the order is warehouse delivery and the general
   * queue does not include it (`includeWarehouse` false).
   */
  forceLines?: LineOverride[];
  /**
   * Put `warehouse_delivery` orders in the general queue (same guards, same order: oldest
   * first). Default false = direct delivery only; warehouse then needs `forceLines`.
   */
  includeWarehouse?: boolean;
  log?: (msg: string) => void;
}): Promise<NightPair[]> {
  const log = opts.log ?? (() => undefined);
  const until = opts.until ?? new Date("2099-01-01T00:00:00+02:00");
  const include = (opts.includeOrders ?? []).map((s) => s.trim()).filter((s) => /^\d{6,}$/.test(s));
  const baseSql = queueSqlFor({ includeWarehouse: Boolean(opts.includeWarehouse) });
  const sql = include.length
    ? baseSql.replace(
        'AND o."orderDate" < $2',
        'AND (o."orderDate" < $2 OR o."galaxusOrderId" = ANY(string_to_array($3, \',\')))'
      )
    : baseSql;
  type QueueRow = {
    galaxusOrderId: string;
    orderDate: Date;
    lineId: string;
    lineNumber: number;
    gtin: string | null;
    productName: string;
    qty: number | bigint;
    deliveryType?: string | null;
    express?: boolean | null;
    deadline?: Date | null;
  };
  const rows = include.length
    ? await prisma.$queryRawUnsafe<QueueRow[]>(sql, opts.since, until, include.join(","))
    : await prisma.$queryRawUnsafe<QueueRow[]>(sql, opts.since, until);
  const forceRows = await loadForceLineRows(opts.forceLines ?? []);
  const seen = new Set(rows.map((r) => r.lineId));
  for (const row of forceRows) {
    if (seen.has(row.lineId)) continue;
    seen.add(row.lineId);
    rows.push(row);
  }
  const lineIds = rows.map((r) => r.lineId);
  if (!lineIds.length) return [];
  const [matches, externals] = await Promise.all([
    (prisma as any).galaxusStockxMatch.findMany({
      where: { galaxusOrderLineId: { in: lineIds }, stockxOrderNumber: { not: "" } },
      select: { galaxusOrderLineId: true, unitIndex: true, stockxOrderNumber: true, stockxStatus: true },
    }),
    (prisma as any).galaxusExternalBuy.findMany({
      where: { galaxusOrderLineId: { in: lineIds }, cancelledAt: null },
      select: { galaxusOrderLineId: true, unitIndex: true },
    }),
  ]);
  const taken = new Map<string, Array<{ unitIndex: number }>>();
  // A refunded/cancelled StockX buy does not occupy the unit. A live one does.
  const liveMatches = matches.filter((m: { stockxOrderNumber?: string | null; stockxStatus?: string | null }) =>
    linkedBuyBlocksNewPurchase(m)
  );
  for (const m of [...liveMatches, ...externals]) {
    const arr = taken.get(m.galaxusOrderLineId) ?? [];
    arr.push({ unitIndex: m.unitIndex });
    taken.set(m.galaxusOrderLineId, arr);
  }
  const out: NightPair[] = [];
  const owned = await loadOwnedStockIndex().catch((e: Error) => {
    log(`galaxus owned-stock lookup failed: ${e.message}`);
    return null;
  });
  const forces = opts.forceLines ?? [];
  const waitEntry = (r: QueueRow) => ({ gtin: r.gtin, orderedAt: r.orderDate, express: isGalaxusLineExpress(r.express, r.orderDate, r.deadline), deadline: r.deadline, lineId: r.lineId });
  const aubonneWait = await aubonneWaitCheck(rows.map(waitEntry), log);
  for (const r of rows) {
    const orderId = String(r.galaxusOrderId);
    const forced = overrideForLine(forces, {
      lineId: r.lineId,
      galaxusOrderId: orderId,
      gtin: r.gtin,
    });
    if (HARD_SKIP_ORDERS.has(orderId)) {
      log(`galaxus skip ${orderId} hard_skip`);
      continue;
    }
    if (!forced && opts.skipOrders.has(orderId)) {
      log(`galaxus skip ${orderId} user_skip`);
      continue;
    }
    if (!forced && /zippo|briquet|lighter|feuerzeug/i.test(r.productName)) {
      log(`galaxus skip ${orderId} zippo`);
      continue;
    }
    const directDelivery = r.deliveryType === "direct_delivery";
    if (!forced && isNeverBuyStockx({ title: r.productName, gtin: r.gtin }, { directDelivery }).blocked) {
      log(`galaxus skip ${orderId} never_buy`);
      continue;
    }
    if (!forced && owned && ownedStockBlocks(owned, { gtin: r.gtin })) {
      log(`galaxus skip ${orderId} local_stock`);
      continue;
    }
    const waitUntil = !forced && !include.includes(orderId) ? aubonneWait(waitEntry(r)) : null;
    if (waitUntil) {
      log(`galaxus skip ${orderId} aubonne_wait until ${waitUntil.toISOString().slice(0, 16)}`);
      continue;
    }
    const qty = Number(r.qty) || 0;
    let units = missingUnitIndexes(qty, taken.get(r.lineId) ?? []);
    if (forced?.maxUnits != null) units = units.slice(0, forced.maxUnits);
    for (const unitIndex of units) {
      out.push({
        galaxusOrderId: String(r.galaxusOrderId),
        lineId: r.lineId,
        lineNumber: r.lineNumber,
        gtin: r.gtin,
        productName: r.productName,
        orderDate: new Date(r.orderDate),
        unitIndex,
        qty,
        deliveryType: r.deliveryType ?? null,
      });
    }
  }
  return out;
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 1), "utf8");
  await fs.rename(tmp, file);
}

/**
 * Drop night-buyer "bought" rows whose linked StockX order is CANCELLED/REFUNDED.
 * An active order number on the same unit is left alone (no second purchase).
 */
export async function releaseRefundedNightBuys(state: Record<string, PairState>): Promise<string[]> {
  const bought = Object.entries(state).filter(([, s]) => s.status === "bought");
  if (!bought.length) return [];
  const lineIds = [...new Set(bought.map(([k]) => k.split(":")[0]).filter(Boolean))];
  const rows = await (prisma as any).galaxusStockxMatch.findMany({
    where: { galaxusOrderLineId: { in: lineIds } },
    select: { galaxusOrderLineId: true, unitIndex: true, stockxOrderNumber: true, stockxStatus: true },
  });
  const links = rows.map(
    (r: { galaxusOrderLineId: string; unitIndex?: number | null; stockxOrderNumber?: string | null; stockxStatus?: string | null }) => ({
      key: `${r.galaxusOrderLineId}:${Math.max(0, Number(r.unitIndex ?? 0) || 0)}`,
      stockxOrderNumber: r.stockxOrderNumber,
      stockxStatus: r.stockxStatus,
    })
  );
  const released = keysReleasedByRefund(state, links);
  for (const key of released) delete state[key];
  return released;
}

export async function loadState(): Promise<Record<string, PairState>> {
  return readJson<Record<string, PairState>>(STATE_FILE, {});
}

export async function saveState(state: Record<string, PairState>): Promise<void> {
  await writeJson(STATE_FILE, state);
}

export async function writeReport(state: Record<string, PairState>): Promise<void> {
  const rows = Object.entries(state).sort((a, b) => a[1].at - b[1].at);
  const bought = rows.filter(([, s]) => s.status === "bought");
  const not = rows.filter(([, s]) => s.status !== "bought" && s.status !== "done");
  const fmt = (t: number) => new Date(t).toISOString().replace("T", " ").slice(0, 16);
  const lines = [
    `# Night buyer ${fmt(Date.now())} UTC`,
    "",
    `## Bought (${bought.length})`,
    "| order | title | CHF | lane | StockX | at |",
    "|---|---|---|---|---|---|",
    ...bought.map(
      ([, s]) =>
        `| ${s.orderId ?? ""} | ${s.title ?? ""} | ${s.totalChf ?? ""} | ${s.lane ?? ""} | ${s.stockxOrderNumber ?? ""} | ${fmt(s.at)} |`
    ),
    "",
    `## Not bought (${not.length})`,
    "| order | title | verdict | reason / detail | at |",
    "|---|---|---|---|---|",
    ...not.map(
      ([, s]) =>
        `| ${s.orderId ?? ""} | ${s.title ?? ""} | ${s.status} | ${s.reason} ${String(s.detail ?? "").replace(/\|/g, "/").slice(0, 160)} | ${fmt(s.at)} |`
    ),
    "",
  ];
  await fs.writeFile(REPORT_FILE, lines.join("\n"), "utf8");
}

const LOCK_FILE = path.join(DATA_DIR, "night-buyer.lock");
const LOCK_STALE_MS = 45_000;
let lockTimer: NodeJS.Timeout | null = null;

/** Pure: is another worker alive? Lock file touched within the last 45 s. */
export function lockIsLive(mtimeMs: number | null, now: number): boolean {
  return mtimeMs != null && now - mtimeMs < LOCK_STALE_MS;
}

/** One worker only. Two workers = double buys. Returns false if another is alive. */
export async function acquireSingleInstanceLock(): Promise<boolean> {
  const st = await fs.stat(LOCK_FILE).catch(() => null);
  if (lockIsLive(st ? st.mtimeMs : null, Date.now())) return false;
  await fs.mkdir(DATA_DIR, { recursive: true });
  const token = `${process.pid}:${Date.now()}`;
  await fs.writeFile(LOCK_FILE, token, "utf8");
  // Re-read: if two start at once, only the last writer keeps the lock.
  await new Promise((r) => setTimeout(r, 400));
  if ((await fs.readFile(LOCK_FILE, "utf8").catch(() => "")) !== token) return false;
  lockTimer = setInterval(() => {
    fs.writeFile(LOCK_FILE, token, "utf8").catch(() => undefined);
  }, 10_000);
  return true;
}

export async function releaseLock(): Promise<void> {
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = null;
  await fs.rm(LOCK_FILE, { force: true });
}

export async function halt(reason: string): Promise<void> {
  console.error(`[NIGHT-BUYER] HALT ${reason}`);
  await fs.writeFile(HALT_FILE, `${new Date().toISOString()} ${reason}\n`, "utf8");
}

function normStyle(v: unknown): string {
  return String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

type StockxBuyingNodeLike = {
  orderNumber?: string | null;
  purchaseDate?: string | null;
  creationDate?: string | null;
  amount?: number | null;
  productVariant?: any;
};

function sameProduct(n: StockxBuyingNodeLike, c: Pick<GalaxusBuyCandidate, "styleId" | "slug">): boolean {
  const product = n.productVariant?.product ?? {};
  return Boolean(
    (c.styleId && normStyle(product.styleId) === normStyle(c.styleId)) ||
      (product.urlKey && String(product.urlKey) === c.slug)
  );
}

async function isLinkedAnywhere(orderNumber: string): Promise<boolean> {
  const gx = await (prisma as any).galaxusStockxMatch.findFirst({
    where: { stockxOrderNumber: orderNumber },
    select: { id: true },
  });
  if (gx) return true;
  const shop = await (prisma as any).orderMatch
    .findFirst({ where: { stockxOrderNumber: orderNumber }, select: { id: true } })
    .catch(() => null);
  return Boolean(shop);
}

async function freshUnlinkedBuys(
  c: Pick<GalaxusBuyCandidate, "styleId" | "slug">,
  sinceMs: number
): Promise<Array<{ orderNumber: string; amount: number | null }>> {
  const token = await readGalaxusStockxToken();
  if (!token) throw new Error("no_stockx_token");
  const nodes = (await fetchRecentStockxBuyingOrders(token, {
    first: 30,
    maxPages: 1,
    state: "PENDING",
  })) as StockxBuyingNodeLike[];
  const hits: Array<{ orderNumber: string; amount: number | null }> = [];
  for (const n of nodes) {
    const num = String(n.orderNumber ?? "").trim();
    if (!num) continue;
    const when = Date.parse(String(n.purchaseDate ?? n.creationDate ?? ""));
    if (Number.isFinite(when) && when < sinceMs - 120_000) continue;
    if (!sameProduct(n, c)) continue;
    if (await isLinkedAnywhere(num)) continue;
    hits.push({ orderNumber: num, amount: typeof n.amount === "number" ? n.amount : null });
  }
  return hits;
}

/**
 * Paid, no number. Find the fresh unlinked StockX buy for this product and link it.
 * Exactly one unlinked candidate in the window = link. Else null (caller halts).
 */
export async function recoverUnlinkedBuyDetailed(
  candidate: GalaxusBuyCandidate,
  opts: { sinceMs: number; totalChf: number | null; unitIndex: number }
): Promise<{ num: string | null; hitCount: number; surplus?: string }> {
  const hits = await freshUnlinkedBuys(candidate, opts.sinceMs);
  if (hits.length !== 1) {
    console.error(
      `[NIGHT-BUYER] recover: ${hits.length} unlinked candidates (${hits.map((h) => h.orderNumber).join(",")})`
    );
    return { num: null, hitCount: hits.length };
  }
  const num = hits[0]!.orderNumber;
  const lane = num.startsWith("01-") ? "EXPRESS" : "STANDARD";
  const linked = await linkStockxBuyToGalaxus({
    galaxusOrderDbId: candidate.galaxusOrderDbId,
    galaxusOrderId: candidate.galaxusOrderId,
    lineId: candidate.lineId,
    unitIndex: opts.unitIndex,
    productName: candidate.productName,
    gtin: candidate.gtin,
    sizeEU: candidate.sizeEU,
    styleId: candidate.styleId,
    sellChf: candidate.sellChf,
    stockxOrderNumber: num,
    supplierCost: opts.totalChf ?? hits[0]!.amount ?? 0,
    desiredLane: lane as any,
    stockxCheckoutType: lane,
  });
  // Surplus: the line already holds a live buy, this fresh buy is an extra pair (not "unrecoverable").
  return { num: linked.ok ? num : null, hitCount: 1, ...(linked.surplus ? { surplus: num } : {}) };
}

export async function recoverUnlinkedBuy(
  candidate: GalaxusBuyCandidate,
  opts: { sinceMs: number; totalChf: number | null; unitIndex: number }
): Promise<string | null> {
  return (await recoverUnlinkedBuyDetailed(candidate, opts)).num;
}

/**
 * Token may be mid-renewal and the buying list may lag: retry for a few minutes.
 * `readable` = the StockX buying list was read at least once (so "0 candidates" is real
 * evidence of no order, not a dead token).
 */
export async function recoverWithPollingDetailed(
  candidate: GalaxusBuyCandidate,
  opts: { sinceMs: number; totalChf: number | null; unitIndex: number },
  poll: { tries: number; everyMs: number } = { tries: 12, everyMs: 30_000 }
): Promise<{ num: string | null; readable: boolean; sawOrder: boolean; surplus?: string }> {
  let readable = false;
  let sawOrder = false;
  for (let i = 0; i < poll.tries; i += 1) {
    try {
      const r = await recoverUnlinkedBuyDetailed(candidate, opts);
      readable = true;
      if (r.hitCount > 0) sawOrder = true;
      if (r.num) return { num: r.num, readable, sawOrder };
      if (r.surplus) return { num: null, readable, sawOrder, surplus: r.surplus };
    } catch (e: any) {
      console.warn(`[NIGHT-BUYER] recover try ${i + 1}/${poll.tries}: ${e?.message || e}`);
    }
    if (i < poll.tries - 1) await new Promise((r) => setTimeout(r, poll.everyMs));
  }
  return { num: null, readable, sawOrder };
}

export async function recoverWithPolling(
  candidate: GalaxusBuyCandidate,
  opts: { sinceMs: number; totalChf: number | null; unitIndex: number },
  poll: { tries: number; everyMs: number } = { tries: 12, everyMs: 30_000 }
): Promise<string | null> {
  return (await recoverWithPollingDetailed(candidate, opts, poll)).num;
}

/** Consecutive Place Order clicks without an order number and without any order in the API. */
let noOrderStreak = 0;
export function getNoOrderStreak(): number {
  return noOrderStreak;
}
export function resetNoOrderStreak(): void {
  noOrderStreak = 0;
}

async function tripPaymentBreaker(pair: NightPair): Promise<void> {
  const msg = `${PAYMENT_BREAKER_MESSAGE} (${PAYMENT_BREAKER_LIMIT} Place Order clicks, no order; last ${pair.galaxusOrderId} ${pair.productName})`;
  await fs.rm(INFLIGHT_FILE, { force: true });
  await halt(msg);
  await postSlack(`:octagonal_sign: StockX buyer HALT: ${msg}`).catch(() => false);
  await raiseCardDeclined({ source: "galaxus", orderRef: pair.galaxusOrderId, title: pair.productName, detail: msg });
}

/**
 * Halt text starts with an ISO timestamp. Inflight marker already gone (cleared after the
 * 6 min recovery polling) → the halt would stay forever. After 10 min, if the StockX buying
 * list shows no unlinked buy since the halt (-15 min), nothing was paid: clear. Any unlinked
 * buy in the window keeps the halt (needs a human to link it).
 */
async function healHaltWithoutInflight(halted: string): Promise<boolean> {
  const ts = Date.parse(halted.trim().slice(0, 24));
  if (!Number.isFinite(ts) || Date.now() - ts < 10 * 60_000) return false;
  let token: string | null = null;
  try {
    token = await readGalaxusStockxToken();
  } catch {
    return false;
  }
  if (!token) return false;
  let nodes: StockxBuyingNodeLike[];
  try {
    nodes = (await fetchRecentStockxBuyingOrders(token, { first: 30, maxPages: 1, state: "PENDING" })) as StockxBuyingNodeLike[];
  } catch {
    return false;
  }
  if (!nodes.length) return false; // unreadable list ≠ proof of no buy
  for (const n of nodes) {
    const num = String(n.orderNumber ?? "").trim();
    if (!num) continue;
    const when = Date.parse(String(n.purchaseDate ?? n.creationDate ?? ""));
    if (Number.isFinite(when) && when < ts - 15 * 60_000) continue;
    if (!(await isLinkedAnywhere(num))) return false;
  }
  console.warn("[NIGHT-BUYER] auto-heal: no inflight, no unlinked StockX buy since halt — clearing");
  await fs.rm(HALT_FILE, { force: true });
  return true;
}

/**
 * While halted for "paid without number" / inflight: try to link the fresh buy by itself.
 * 1 unlinked candidate = link, clear halt. 0 candidates after 30 min with a readable
 * StockX list = never paid, clear halt. Anything else stays halted.
 */
export async function autoHealHalt(): Promise<boolean> {
  const halted = await fs.readFile(HALT_FILE, "utf8").catch(() => "");
  if (!/paid without number|inflight/i.test(halted)) return false;
  const inflight = await readJson<null | { key: string; startedAt: number; candidate: GalaxusBuyCandidate }>(INFLIGHT_FILE, null);
  if (!inflight) return healHaltWithoutInflight(halted);
  const unitIndex = Number(String(inflight.key).split(":")[1] ?? 0) || 0;
  let hits: Array<{ orderNumber: string; amount: number | null }>;
  try {
    hits = await freshUnlinkedBuys(inflight.candidate, inflight.startedAt);
  } catch {
    return false;
  }
  if (hits.length === 1) {
    const num = await recoverUnlinkedBuy(inflight.candidate, { sinceMs: inflight.startedAt, totalChf: null, unitIndex }).catch(() => null);
    if (!num) return false;
    console.warn(`[NIGHT-BUYER] auto-heal linked ${num}`);
  } else if (hits.length === 0) {
    if (Date.now() - inflight.startedAt < 30 * 60_000) return false;
    console.warn(`[NIGHT-BUYER] auto-heal: no StockX buy for ${inflight.key} after 30 min — never paid`);
  } else {
    return false;
  }
  await fs.rm(INFLIGHT_FILE, { force: true });
  await fs.rm(HALT_FILE, { force: true });
  return true;
}

export async function resolvePair(
  pair: NightPair
): Promise<
  | { ok: true; candidate: GalaxusBuyCandidate }
  | { ok: false; status: "not_stockx" | "needs_review"; reason: string }
> {
  const order = await prisma.galaxusOrder.findFirst({
    where: { galaxusOrderId: pair.galaxusOrderId },
    include: { lines: true },
  });
  const line = order?.lines.find((l) => l.id === pair.lineId);
  if (!order || !line) return { ok: false, status: "needs_review", reason: "order_or_line_missing" };
  const forced = overrideForLine(await readLineOverrides(), {
    lineId: line.id,
    galaxusOrderId: order.galaxusOrderId,
    gtin: line.gtin,
  });
  const nb = isClearlyNotStockxBuyable(
    {
      title: line.productName,
      sku: line.supplierSku,
      gtin: line.gtin,
      supplierPid: line.supplierPid,
    },
    { directDelivery: order.deliveryType === "direct_delivery" }
  );
  if (!forced && nb.notBuyable) return { ok: false, status: "not_stockx", reason: nb.label ?? "not_stockx" };
  if (!forced && line.gtin && ownedStockBlocks(await loadOwnedStockIndex(), { gtin: line.gtin })) {
    return { ok: false, status: "not_stockx", reason: "local_stock" };
  }
  const r = await resolveGalaxusStxBuyCandidate({
    order,
    line,
    slug: forced?.slug,
    oneSize: forced?.oneSize,
    forced: Boolean(forced),
  });
  if (r.ok) return r;
  const notStockx = ["not_stx_line", "warehouse_stock_hint", "never_buy_stockx", "local_stock"].includes(
    r.reason
  );
  return { ok: false, status: notStockx ? "not_stockx" : "needs_review", reason: r.reason };
}

/** One browser, one sticky IP, reused across pairs. */
type Session = {
  launched: Awaited<ReturnType<typeof launchStockxContext>>;
  startedAt: number;
  consecutiveFails: number;
};
let session: Session | null = null;

export function galaxusHasSession(): boolean {
  return session != null;
}

export async function closeSession(): Promise<void> {
  const s = session;
  session = null;
  await s?.launched.ctx.close().catch(() => undefined);
}

/**
 * A fresh proxy IP gets "Please login to continue / verify you are not a bot" on the first
 * 1-2 navigations, then passes (measured 5/5 IPs: GATE, GATE, OK). Burn those loads here so
 * the first real pair does not exhaust its tries and rotate to another cold IP.
 */
async function warmThroughGate(page: import("playwright").Page): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await page
      .goto("https://stockx.com/fr-fr/buy/asics-superblast-3-cobalt-burst-light-orange?size=7.5", { waitUntil: "domcontentloaded", timeout: 40_000 })
      .catch(() => undefined);
    await page.waitForTimeout(7_000);
    const body = await page
      .evaluate(() => (document.body?.innerText || "").slice(0, 400))
      .catch(() => "");
    const gated = /Please login to continue|verify you are not a bot|Vérification de sécurité/i.test(body);
    const dead = page.url().startsWith("chrome-error:");
    if (!gated && !dead) return;
    if (dead) return;
  }
  await notifyNtfy({
    title: "Session StockX morte",
    message: "Login ou verification encore bloque apres 5 essais.",
    priority: "default",
    tags: ["lock"],
    dedupeKey: "stockx-login",
  });
}

async function getSession(): Promise<Session> {
  if (session && shouldRotateSession(session, Date.now())) {
    console.warn(
      `[NIGHT-BUYER] rotate IP (age ${Math.round((Date.now() - session.startedAt) / 60000)}min, fails ${session.consecutiveFails})`
    );
    await closeSession();
  }
  if (!session) {
    // Direct VPS IP unless STOCKX_BROWSER_PROXY_MODE=always. Burned pool IPs got the
    // "Please login to continue / verify you are not a bot" gate (proxy_blank loop).
    const sticky = stockxBrowserProxyMode() === "always" ? nextStockxPlaywrightProxy() : null;
    const launched = await launchStockxContext({
      account: "galaxus",
      proxy: sticky,
      useStickyProxy: Boolean(sticky),
      forceCold: true,
    });
    if (sticky) await warmThroughGate(launched.page);
    session = { launched, startedAt: Date.now(), consecutiveFails: 0 };
    console.warn(`[NIGHT-BUYER] new session (sticky=${Boolean(sticky)})`);
  }
  return session;
}

async function runOnce(
  candidate: GalaxusBuyCandidate,
  unitIndex: number,
  lineCapChf?: number,
  liveQuote?: LiveQuoteHint | null,
  dryRun?: boolean
): Promise<GalaxusAutoCheckoutResult> {
  const s = await getSession();
  return runStockxAutoCheckoutForGalaxusLine({
    candidate,
    unitIndex,
    noLoss: true,
    lineCapChf,
    liveQuote: liveQuote ?? null,
    // The supervisor passes its own --dry / STOCKX_BUYER_DRY; NIGHT_BUYER_DRY stays for the legacy script.
    dryRun: dryRun ?? process.env.NIGHT_BUYER_DRY === "1",
    reuse: { ctx: s.launched.ctx, page: s.launched.page },
    skipGoto: false,
  });
}

export const MAX_TRIES = Number(process.env.NIGHT_BUYER_MAX_TRIES || 6);

export async function processPair(
  pair: NightPair,
  state: Record<string, PairState>,
  opts?: {
    isOn?: () => Promise<boolean>;
    lineCapChf?: number;
    liveQuote?: LiveQuoteHint | null;
    dryRun?: boolean;
    /** Shared by every pair of one pass: first surplus = skip the line, second = HALT (see SurplusPass). */
    surplusPass?: SurplusPass;
  }
): Promise<void> {
  const isOn =
    opts?.isOn ?? (() => fs.stat(ON_FILE).then(() => true).catch(() => false));
  const key = pairKey(pair);
  // Durable counters survive passes: carried in `base`, so every state written below keeps them.
  let failCounts: Record<string, number> = { ...(state[key]?.failCounts ?? {}) };
  const base = { title: pair.productName, orderId: pair.galaxusOrderId, at: Date.now(), failCounts };
  const countAndCap = async (reason: string, detail: string | null | undefined): Promise<boolean> => {
    const cls = failureClass(reason, detail);
    if (!cls) return false;
    failCounts = addFail(failCounts, cls);
    base.failCounts = failCounts;
    const hit = capHit(failCounts);
    if (!hit) return false;
    state[key] = { ...base, status: "needs_review", reason: maxAttemptsReason(hit.cls), detail: String(detail ?? "").slice(0, 200), tries: hit.count };
    await fs.rm(INFLIGHT_FILE, { force: true });
    console.warn(`[NIGHT-BUYER] ${pair.galaxusOrderId} ${pair.productName} → needs_review ${maxAttemptsReason(hit.cls)} (x${hit.count}, no more retries)`);
    await noteStuckLine({ key: `galaxus:${key}`, source: "galaxus", orderRef: pair.galaxusOrderId, title: pair.productName, cls: hit.cls, count: hit.count, detail: detail ?? null });
    return true;
  };
  /**
   * A paid buy that cannot link because the line already holds a LIVE other buy: an extra pair.
   * First of the pass: the line is skipped, the pair is written down (state + log + ntfy; no warehouse "expected
   * surplus" table exists for StockX buys, the buy stays visible in the unlinked StockX list) and the buyer goes on.
   * Second of the pass: HALT.
   */
  const settleSurplus = async (num: string | null, totalChf: number | null, lane: string | null, detail: string | null) => {
    noOrderStreak = nextPaymentStreak(noOrderStreak, "order"); // an order exists: not a "paid, no order" click
    await fs.rm(INFLIGHT_FILE, { force: true });
    const decision = surplusDecision(opts?.surplusPass);
    state[key] = {
      ...base,
      status: "parked", // re-checked in 15 min; the queue itself skips a unit that holds a live link
      reason: `surplus ${num ?? "?"}`,
      detail: String(detail ?? "").slice(0, 300) || null,
      stockxOrderNumber: num,
      totalChf,
      lane: laneFromOrderNumber(num) ?? lane,
    };
    console.warn(
      `[STOCKX][SURPLUS] night-buyer ${pair.galaxusOrderId} u${pair.unitIndex} ${pair.productName}: bought ${num ?? "?"} but the unit already holds a live buy -> not linked (${decision})`
    );
    await notifyNtfy({
      title: decision === "halt" ? "StockX: 2e surplus, acheteur arrete" : "StockX: paire en surplus",
      message: `${pair.galaxusOrderId} ${pair.productName}: achat ${num ?? "?"} en plus, la ligne a deja un achat vivant. A mettre en stock entrepot ou relier a une autre vente.`,
      priority: decision === "halt" ? "high" : "default",
      tags: ["package"],
      dedupeKey: `surplus:${num ?? pair.galaxusOrderId}`,
    }).catch(() => undefined);
    if (decision === "halt") {
      await halt(`second surplus in one pass (${pair.galaxusOrderId} ${pair.productName}, ${num ?? "?"}): systemic link problem, money at risk`);
    }
  };
  const resolved = await resolvePair(pair);
  if (!resolved.ok) {
    state[key] = { ...base, status: resolved.status, reason: resolved.reason };
    console.warn(
      `[NIGHT-BUYER] ${pair.galaxusOrderId} ${pair.productName} → ${resolved.status} ${resolved.reason}`
    );
    return;
  }
  const candidate = resolved.candidate;
  // Pre-buy dedupe (same as Shopify): an unlinked StockX buy of this product + size on either
  // account means this pair may already be bought. Never buy through it.
  if (galaxusPrebuyEnabled()) {
    const prebuy = await runGalaxusPrebuyCheck(candidate, pair.unitIndex);
    if (prebuy.kind === "block") {
      const firstTime = state[key]?.reason !== GALAXUS_PREBUY_REASON;
      state[key] = { ...base, status: "needs_review", reason: GALAXUS_PREBUY_REASON, detail: prebuy.detail.slice(0, 300) };
      console.warn(`[NIGHT-BUYER] ${pair.galaxusOrderId} u${pair.unitIndex} ${pair.productName} → needs_review ${GALAXUS_PREBUY_REASON} | ${prebuy.detail}`);
      if (firstTime) {
        await postSlack(
          `:warning: Galaxus ${pair.galaxusOrderId} ${pair.productName} EU ${candidate.sizeEU}: pas d'achat, ${prebuy.detail}. Lier l'achat ou release la ligne.`
        ).catch(() => false);
      }
      return;
    }
    if (prebuy.kind === "unavailable") {
      // Cannot prove the pair was not bought already: no buy this pass (fail closed).
      if (await countAndCap(GALAXUS_PREBUY_UNAVAILABLE_REASON, prebuy.detail)) return;
      state[key] = { ...base, status: "parked", reason: GALAXUS_PREBUY_UNAVAILABLE_REASON, detail: prebuy.detail };
      console.warn(`[NIGHT-BUYER] ${pair.galaxusOrderId} ${pair.productName} → parked ${GALAXUS_PREBUY_UNAVAILABLE_REASON} | ${prebuy.detail}`);
      return;
    }
  }
  let lastReason = "";
  let lastDetail: string | null = null;
  let firstNoNumberAt: number | null = null;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt += 1) {
    if (!(await isOn())) return;
    const startedAt = Date.now();
    await writeJson(INFLIGHT_FILE, { key, startedAt, candidate });
    let result: GalaxusAutoCheckoutResult;
    try {
      result = await runOnce(candidate, pair.unitIndex, opts?.lineCapChf, opts?.liveQuote);
    } catch (e: any) {
      result = { kind: "needs_human", reason: "bot_fail", detail: e?.message || String(e) };
    }
    const out = classifyCheckoutResult(result);
    console.warn(
      `[NIGHT-BUYER] try ${attempt}/${MAX_TRIES} ${pair.galaxusOrderId} u${pair.unitIndex} ${pair.productName} → ${out.kind}` +
        ("reason" in out ? ` ${out.reason}` : "") +
        ("detail" in out && out.detail ? ` | ${String(out.detail).slice(0, 160)}` : "")
    );
    if (session) session.consecutiveFails = out.kind === "retry" ? session.consecutiveFails + 1 : 0;
    if (out.kind === "retry" && (await countAndCap(out.reason, out.detail))) return;

    if (out.kind === "bought") {
      noOrderStreak = nextPaymentStreak(noOrderStreak, "order");
      state[key] = {
        ...base,
        status: "bought",
        reason: "bought",
        stockxOrderNumber: out.stockxOrderNumber,
        totalChf: out.totalChf,
        // Truth = StockX number prefix: 01- Express, 03- Standard.
        lane: laneFromOrderNumber(out.stockxOrderNumber) ?? out.lane,
      };
      await fs.rm(INFLIGHT_FILE, { force: true });
      return;
    }
    if (out.kind === "done") {
      state[key] = { ...base, status: "done", reason: out.detail };
      await fs.rm(INFLIGHT_FILE, { force: true });
      return;
    }
    if (out.kind === "verdict") {
      if (out.status === "needs_review" && ["size_us_map", "size_grid", "slug"].includes(out.reason) && (await countAndCap(out.reason, out.detail))) return;
      state[key] = { ...base, status: out.status, reason: out.reason, detail: out.detail };
      await fs.rm(INFLIGHT_FILE, { force: true });
      return;
    }
    if (out.kind === "surplus") {
      await settleSurplus(out.stockxOrderNumber, out.totalChf, out.lane, out.detail);
      return;
    }
    if (out.kind === "halt") {
      if (out.reason.startsWith(CARD_DECLINED_HALT_REASON)) {
        await fs.rm(INFLIGHT_FILE, { force: true });
        state[key] = { ...base, status: "needs_review", reason: CARD_DECLINED_REASON, detail: out.reason.slice(0, 200) };
        await raiseCardDeclined({ source: "galaxus", orderRef: pair.galaxusOrderId, title: pair.productName, detail: out.reason });
        return;
      }
      await halt(`${pair.galaxusOrderId} ${pair.productName}: ${out.reason}`);
      return;
    }
    if (out.kind === "paid_no_number") {
      // Evidence window starts at the FIRST unconfirmed click of this pair: a late-appearing
      // earlier buy must still be found (never re-buy a pair that was paid).
      firstNoNumberAt ??= startedAt;
      const { num, readable, sawOrder, surplus } = await recoverWithPollingDetailed(candidate, {
        sinceMs: firstNoNumberAt,
        totalChf: out.totalChf,
        unitIndex: pair.unitIndex,
      });
      if (surplus) {
        await settleSurplus(surplus, out.totalChf, out.lane, "recovered unlinked buy, unit already has a live buy");
        return;
      }
      if (num) {
        noOrderStreak = nextPaymentStreak(noOrderStreak, "order");
        state[key] = {
          ...base,
          status: "bought",
          reason: "bought_recovered",
          stockxOrderNumber: num,
          totalChf: out.totalChf,
          lane: num.startsWith("01-") ? "EXPRESS" : "STANDARD",
        };
        await fs.rm(INFLIGHT_FILE, { force: true });
        return;
      }
      if (!readable || sawOrder) {
        // Cannot read the buying list (dead token) or an unlinked order exists: cannot prove nothing was paid. Halt.
        await halt(`paid without number, not recoverable: ${pair.galaxusOrderId} ${pair.productName}`);
        return;
      }
      // Readable API list, no order. The API can lag: never re-click without Gmail proof.
      // Rule (user): if not sure the buy happened, only check, never retry.
      const claimed = new Set(
        Object.values(state)
          .map((s) => s?.stockxOrderNumber)
          .filter((n): n is string => typeof n === "string" && n.length > 0)
      );
      const proof = await waitForStockxConfirmationMail(pair.productName, firstNoNumberAt ?? startedAt, 6, 15_000, claimed);
      if (proof.kind === "found" && proof.orderNumber) {
        noOrderStreak = nextPaymentStreak(noOrderStreak, "order");
        state[key] = {
          ...base,
          status: "bought",
          reason: "bought_recovered",
          stockxOrderNumber: proof.orderNumber,
          totalChf: out.totalChf,
          lane: proof.orderNumber.startsWith("01-") ? "EXPRESS" : "STANDARD",
        };
        await fs.rm(INFLIGHT_FILE, { force: true });
        return;
      }
      state[key] = {
        ...base,
        status: "needs_review",
        reason: "paid_no_number",
        detail:
          proof.kind === "found"
            ? `gmail confirms buy, no order number parsed: ${proof.subject.slice(0, 120)}`
            : proof.kind === "none"
              ? "no order in API, no gmail confirmation; NOT retried, verify on StockX"
              : `gmail unavailable: ${proof.detail}`,
      };
      console.warn(`[NIGHT-BUYER] paid_no_number parked, no retry (gmail=${proof.kind})`);
      await fs.rm(INFLIGHT_FILE, { force: true });
      return;
    }
    if (out.kind === "retry" && isPaymentNotCompletedDetail(out.detail)) {
      // Page said payment refused. Quick API check (an order may still exist), else count it.
      const { num, sawOrder, surplus } = await recoverWithPollingDetailed(
        candidate,
        { sinceMs: firstNoNumberAt ?? startedAt, totalChf: null, unitIndex: pair.unitIndex },
        { tries: 1, everyMs: 0 }
      );
      if (surplus) {
        await settleSurplus(surplus, null, null, "recovered unlinked buy, unit already has a live buy");
        return;
      }
      if (num) {
        noOrderStreak = nextPaymentStreak(noOrderStreak, "order");
        state[key] = {
          ...base,
          status: "bought",
          reason: "bought_recovered",
          stockxOrderNumber: num,
          totalChf: null,
          lane: num.startsWith("01-") ? "EXPRESS" : "STANDARD",
        };
        await fs.rm(INFLIGHT_FILE, { force: true });
        return;
      }
      if (sawOrder) {
        await halt(`paid without number, not recoverable: ${pair.galaxusOrderId} ${pair.productName}`);
        return;
      }
      noOrderStreak = nextPaymentStreak(noOrderStreak, "no_order");
      console.warn(`[NIGHT-BUYER] payment refused on page (streak ${noOrderStreak}/${PAYMENT_BREAKER_LIMIT})`);
      if (paymentBreakerTripped(noOrderStreak)) {
        await tripPaymentBreaker(pair);
        return;
      }
    }
    lastReason = out.reason;
    lastDetail = out.detail;
    await new Promise((r) => setTimeout(r, Math.min(60_000, 6_000 * attempt)));
  }
  await fs.rm(INFLIGHT_FILE, { force: true });
  state[key] = {
    ...base,
    status: "parked",
    reason: `retry_exhausted:${lastReason}`,
    detail: lastDetail,
    tries: MAX_TRIES,
  };
}

/** On start: a kill between Place Order and link must not cause a rebuy. */
export async function reconcileInflight(): Promise<void> {
  const inflight = await readJson<null | {
    key: string;
    startedAt: number;
    candidate: GalaxusBuyCandidate;
  }>(INFLIGHT_FILE, null);
  if (!inflight) return;
  const unitIndex = Number(String(inflight.key).split(":")[1] ?? 0) || 0;
  console.warn(`[NIGHT-BUYER] inflight ${inflight.key} — reconcile against StockX buying list`);
  let hits: Array<{ orderNumber: string; amount: number | null }> = [];
  try {
    hits = await freshUnlinkedBuys(inflight.candidate, inflight.startedAt);
  } catch (e: any) {
    await halt(`inflight ${inflight.key}: cannot read StockX buying list (${e?.message || e})`);
    return;
  }
  if (hits.length === 0) {
    await fs.rm(INFLIGHT_FILE, { force: true });
    return;
  }
  if (hits.length === 1) {
    const num = await recoverUnlinkedBuy(inflight.candidate, {
      sinceMs: inflight.startedAt,
      totalChf: null,
      unitIndex,
    }).catch(() => null);
    if (num) {
      console.warn(`[NIGHT-BUYER] inflight recovered + linked ${num}`);
      await fs.rm(INFLIGHT_FILE, { force: true });
      return;
    }
  }
  await halt(
    `inflight ${inflight.key}: unlinked fresh buys ${hits.map((h) => h.orderNumber).join(",")} — link by hand`
  );
}
