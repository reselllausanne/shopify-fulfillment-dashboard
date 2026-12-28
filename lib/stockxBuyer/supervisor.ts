/**
 * Unified StockX buyer: one process, one lock, one Chrome at a time.
 *
 * Cycle: Shopify (Express first, then oldest) → cancelled-pair rebuys → Galaxus.
 * Every pair: dedupe (ledger + OrderMatch + prebuy Gmail/StockX check inside the checkout)
 * → GOAT price watch (alert + short pause, never buys on GOAT) → buy → ledger + learning.
 * Failures are classified; transient ones back off, verdicts wait for a re-check window,
 * and anything that may have cost money halts the whole worker.
 */
import path from "node:path";
import fs from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { galaxusDelayCutoff } from "@/lib/stockxBuyer/delayCutoff";
import {
  HALT_FILE as NIGHT_HALT_FILE,
  acquireSingleInstanceLock,
  autoHealHalt,
  buildNightQueue,
  closeSession as closeGalaxusSession,
  galaxusHasSession,
  loadState as loadNightState,
  pairKey,
  processPair,
  reconcileInflight,
  releaseRefundedNightBuys,
  resolvePair,
  saveState as saveNightState,
  stateBlocks as nightStateBlocks,
  type NightPair,
  type PairState,
  type SurplusPass,
  releaseLock,
} from "@/lib/stockxAutoCheckout/galaxusNightBuyer";
import { runShopifyBatchBuy, type ShopifyBatchBuyItem } from "@/lib/stockxAutoCheckout/shopifyBatchBuy";
import { shopifyPlaceOrderClicks } from "@/lib/stockxCheckout";
import { checkDuplicateOrphans, knownNumbersFromStates, SENTINEL_EVERY_MS } from "@/lib/stockxBuyer/duplicateSentinel";
import { isClearlyNotStockxBuyable } from "@/lib/stockxAutoCheckout/nonStockxBuyable";
import { findUnlinkedStockxMatches } from "@/lib/stockxAutoCheckout/prebuyDedupe";
import { precheckStockxBuyability, resolveSupplierVariantForLine } from "@/lib/stockxAutoCheckout/precheckAvailability";
import {
  evaluateLiveQuote,
  liveQuoteForSupplierVariant,
  toLiveQuoteHint,
  type LiveGateVerdict,
  type LiveQuoteHint,
} from "@/lib/stockxAutoCheckout/liveQuote";
import { SHOPIFY_MAX_ALL_IN_CHF } from "@/lib/stockxAutoCheckout/types";
import { killChromeForUserDataDir } from "@/lib/stockxBrowserProcess";
import { postSlack } from "@/lib/stockxAuthAlert";
import { raiseCardDeclined, readCardAlert } from "@/lib/stockxBuyer/cardAlert";
import { isMaxAttemptsReason } from "@/lib/stockxBuyer/attemptCap";
import { noteStuckLine } from "@/lib/stockxBuyer/stuckAlert";
import { priceMovedReads, stablePageTotal, trustStablePage } from "@/lib/stockxBuyer/stablePagePrice";
import { maybeDailyShopifySla, noteShopifySla, reviewPush, slaCause, type SlaLine } from "@/lib/stockxBuyer/slaAlert";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { listStockxAccountTokens } from "@/lib/stockxToken";
import { refreshStockxToken } from "@/lib/stockxSessionRefresh";
import { recoverShopifyPaidNoNumber } from "@/lib/stockxBuyer/recoverShopifyBuy";
import { maybeMorningReport } from "@/lib/stockxBuyer/morningReport";
import { CARD_DECLINED_HALT_REASON } from "@/lib/stockxPaymentDiag";
import { redactSecrets } from "@/lib/stockxBuyer/redact";
import { checkGoat, goatAlertText, goatPlan } from "@/lib/stockxBuyer/goatWatch";
import { takenByGoat } from "@/lib/goat/claims";
import { netMargin, purchaseCost } from "@/lib/profitability";
import { goatUsesFor } from "@/pckt/goatPrices";
import { galaxusChannel, recordVerdict, type VerdictChannel, type VerdictSource } from "@/lib/stockxBuyer/verdictStore";
import type { LiveLaneTotals } from "@/lib/stockxAutoCheckout/liveQuote";
import { retailReferenceChf, suspectCheapVerdict, SUSPECT_CHEAP_REASON } from "@/lib/stockxBuyer/suspectCheap";
import {
  BUYER_DIR,
  HEARTBEAT_FILE,
  ON_FILE,
  REPORT_FILE,
  STATUS_FILE,
  appendEvent,
  applyManualReleases,
  clearHalt,
  haltBuyer,
  isHalted,
  isOn,
  loadReduced,
  readEvents,
  readHalt,
  readPause,
  readJson,
  type LedgerEvent,
  renderReport,
  writeJsonAtomic,
} from "@/lib/stockxBuyer/ledger";
import {
  makeLearning,
  readLearnings,
  recordLearning,
  summarizeLearnings,
  unknownSignatureEscalations,
} from "@/lib/stockxBuyer/learnings";
import {
  applyOutcome,
  classifyResult,
  isManualHold,
  jobKey,
  mergeFreshHolds,
  orderQueue,
  outcomeAfterPlaceOrderClick,
  stateBlocks,
  type JobOutcome,
  type JobState,
  type RawCheckoutResult,
} from "@/lib/stockxBuyer/policy";
import {
  addPurchaseSpend,
  parseSpendCapChf,
  resumeSessionSpend,
  sessionSpendReached,
  spendCapHaltReason,
} from "@/lib/stockxBuyer/spendCap";
import { sumExternalSpendSince } from "@/lib/stockxBuyer/externalSpend";
import { watchRefunds } from "@/lib/stockxBuyer/refundWatch";
import {
  galaxusNeedsCheckoutGap,
  galaxusPairsBefore,
  galaxusStateStreakOutcome,
  nextFailStreak,
  oldestPairMs,
  pairsHoldingShopify,
  orderForcedPairs,
  orderReleasedFirst,
  shopifyResultStreakOutcome,
  shouldYieldQueue,
  splitShopifyByAge,
} from "@/lib/stockxBuyer/queueFairness";
import { forgetReleased, readReleasedPriority, rememberReleased } from "@/lib/stockxBuyer/refundPriority";
import { lineCapBypassesBlock, readLineCaps } from "@/lib/stockxBuyer/lineCap";
import { overrideBypassesBlock, overrideForLine, readLineOverrides } from "@/lib/stockxBuyer/lineOverride";
import { readUntilInclude } from "@/lib/stockxBuyer/untilInclude";
import { shopifyStockxAccount } from "@/lib/stockxBuyer/shopifyStockxAccount";
import {
  buildCancelRebuyJobs,
  buildShopifyJobs,
  type ShopifyJob,
} from "@/lib/stockxBuyer/shopifyQueue";
import { aubonneWaitCheck } from "@/lib/aubonne/buyerWait";
import { syncShelfChecks } from "@/lib/aubonne/shelfSync";

export type SupervisorConfig = {
  dryRun: boolean;
  /** Run one cycle and return (CLI dry-run / tests). */
  once: boolean;
  shopify: boolean;
  galaxus: boolean;
  rebuy: boolean;
  shopifySince: Date;
  galaxusSince: Date;
  galaxusUntil: Date | null;
  skipGalaxusOrders: Set<string>;
  onlyOrders: Set<string> | null;
  /** Shopify pairs per browser session. */
  batchSize: number;
  galaxusPerCycle: number;
  maxAllInChf: number;
  idleMs: number;
  rebuyEveryMs: number;
  /** Mail + both-account StockX history. */
  refundWatchMs: number;
  goatWatch: boolean;
  goatHoldMs: number;
  /** Ask pckt for the live CH/CHF checkout totals before opening Chrome (1 credit per product). */
  liveGate: boolean;
  /** Session all-in ceiling (both accounts). Null = no cap. */
  spendCapChf: number | null;
  /** Galaxus `warehouse_delivery` orders in the general night queue (else only via line-overrides). */
  galaxusWarehouse: boolean;
};

/**
 * Rolling start of the Shopify scan. A fixed calendar date silently dropped every order
 * sold before it (#7022, #7073 sat unseen for 44-83 days). Fulfilled lines read empty, so a
 * wide window only ever picks up lines that are still open.
 */
export function shopifyLookbackStart(days: number, nowMs: number = Date.now()): Date {
  return new Date(nowMs - Math.max(1, days) * 86_400_000);
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): SupervisorConfig {
  const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const bool = (v: string | undefined, d: boolean) => (v == null || v === "" ? d : /^(1|true|yes|on)$/i.test(v));
  const day = (v: string | undefined, d: string) => new Date(`${(v || d).trim()}T00:00:00+02:00`);
  const until = (env.STOCKX_BUYER_GALAXUS_UNTIL || "").trim();
  return {
    dryRun: bool(env.STOCKX_BUYER_DRY, false),
    once: false,
    shopify: bool(env.STOCKX_BUYER_SHOPIFY, true),
    galaxus: bool(env.STOCKX_BUYER_GALAXUS, true),
    // Théo, 2026-12-21: a cancelled pair is always bought again when StockX allows it. No switch: STOCKX_BUYER_REBUY=0
    // kept every cancel waiting from 2026-12-07 to 2026-12-21.
    rebuy: true,
    shopifySince: env.STOCKX_BUYER_SHOPIFY_SINCE?.trim()
      ? day(env.STOCKX_BUYER_SHOPIFY_SINCE, "")
      : shopifyLookbackStart(num(env.STOCKX_BUYER_SHOPIFY_LOOKBACK_DAYS, 45)),
    galaxusSince: day(env.STOCKX_BUYER_GALAXUS_SINCE, "2026-10-22"),
    galaxusUntil: until ? new Date(day(until, until).getTime() + 24 * 3600_000) : null,
    skipGalaxusOrders: new Set(
      (env.STOCKX_BUYER_GALAXUS_SKIP_ORDERS || "208510767")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),
    onlyOrders: null,
    batchSize: Math.floor(num(env.STOCKX_BUYER_BATCH, 5)),
    galaxusPerCycle: Math.floor(num(env.STOCKX_BUYER_GALAXUS_PER_CYCLE, 40)),
    maxAllInChf: num(env.STOCKX_BUYER_MAX_ALL_IN_CHF, 1_000_000),
    idleMs: num(env.STOCKX_BUYER_IDLE_MS, 60_000),
    rebuyEveryMs: num(env.STOCKX_BUYER_REBUY_EVERY_MS, 15 * 60_000),
    refundWatchMs: num(env.STOCKX_BUYER_REFUND_WATCH_MS, 30 * 60_000),
    goatWatch: bool(env.STOCKX_BUYER_GOAT_WATCH, true),
    liveGate: bool(env.STOCKX_BUYER_LIVE_GATE, true),
    goatHoldMs: num(env.GOAT_HOLD_MINUTES, 30) * 60_000,
    spendCapChf: parseSpendCapChf(env.STOCKX_BUYER_SPEND_CAP_CHF),
    // Warehouse orders queue with direct delivery, oldest first. "0" takes them out.
    galaxusWarehouse: bool(env.STOCKX_BUYER_GALAXUS_WAREHOUSE, true),
  };
}

const DATA_DIR = process.env.NIGHT_BUYER_DATA_DIR || path.join(process.cwd(), ".data");
const PROFILE_DIRS = [path.join(DATA_DIR, "stockx-profile"), path.join(DATA_DIR, "stockx-profile-galaxus")];
const SESSION_SPEND_FILE = path.join(BUYER_DIR, "session-spend.json");

const log = (msg: string) => console.warn(`[STOCKX-BUYER] ${redactSecrets(msg)}`);

type Counters = {
  bought: number;
  verdicts: number;
  retries: number;
  halts: number;
  goatAlerts: number;
  /** Live pckt quote before the browser: passed / refused without Chrome / quote unavailable. */
  liveGatePass: number;
  liveGateRefused: number;
  liveGateUnavailable: number;
};

export type Runtime = {
  cfg: SupervisorConfig;
  states: Map<string, JobState>;
  alerted: Map<string, number>;
  counters: Counters;
  phase: string;
  startedAt: number;
  lastRebuyAt: number;
  lastRefundWatchAt: number;
  /** Consecutive hard failures on the current Shopify pass. */
  shopifyFailStreak: number;
  galaxusFailStreak: number;
  rebuyJobs: ShopifyJob[];
  escalated: Map<string, number>;
  lastError: string | null;
  /** All-in CHF bought in this relaunch (Shopify + Galaxus). */
  spentChf: number;
  /** All-in CHF bought outside the supervisor (admin route, crons) since `sessionSince`. */
  externalChf: number;
  /** First start of this session (survives an entrypoint restart with the same buyer.on). */
  sessionSince: number;
  /** buyer.on contents: same text across an entrypoint restart keeps the spend. */
  sessionId: string;
};

async function persistState(rt: Runtime, state: JobState): Promise<void> {
  rt.states.set(state.key, state);
  if (!rt.cfg.dryRun) await appendEvent({ t: Date.now(), ev: "state", state });
}

async function halt(rt: Runtime, rawReason: string): Promise<void> {
  const reason = redactSecrets(rawReason);
  rt.counters.halts += 1;
  log(`HALT ${reason}`);
  if (!rt.cfg.dryRun) await haltBuyer(reason);
  if (!rt.cfg.dryRun) await postSlack(`:octagonal_sign: StockX buyer HALT: ${reason}`).catch(() => false);
  const cap = /\bcap\b/i.test(reason);
  if (!rt.cfg.dryRun) {
    await notifyNtfy({
      title: cap ? "Plafond atteint" : "Buyer en halt",
      message: reason.slice(0, 500),
      priority: "urgent",
      tags: ["octagonal_sign"],
      dedupeKey: `halt:${reason.slice(0, 120)}`,
    });
  }
}

async function saveSessionSpend(rt: Runtime): Promise<void> {
  if (rt.cfg.dryRun || rt.cfg.spendCapChf == null) return;
  await writeJsonAtomic(SESSION_SPEND_FILE, {
    session: rt.sessionId,
    since: new Date(rt.sessionSince).toISOString(),
    spentChf: rt.spentChf,
    externalChf: rt.externalChf,
    capChf: rt.cfg.spendCapChf,
  }).catch(() => undefined);
}

/** Card budget = this session's own purchases + admin/cron purchases since the session began. */
function effectiveSpent(rt: Runtime): number {
  return rt.spentChf + rt.externalChf;
}

async function refreshExternalSpend(rt: Runtime): Promise<void> {
  if (rt.cfg.spendCapChf == null) return;
  const ext = await sumExternalSpendSince(rt.sessionSince).catch(() => null);
  if (ext && ext.totalChf !== rt.externalChf) {
    log(`external spend since session start: ${ext.totalChf} CHF (${ext.count} purchase(s) outside the supervisor)`);
    rt.externalChf = ext.totalChf;
  }
}

/** Add one real purchase. Halt "cap 6k" once the run total reaches the ceiling. Not a card decline. */
async function noteSpend(rt: Runtime, totalChf: number | null): Promise<"stop" | "continue"> {
  if (rt.cfg.dryRun || rt.cfg.spendCapChf == null) return "continue";
  rt.spentChf = addPurchaseSpend(rt.spentChf, totalChf);
  await refreshExternalSpend(rt);
  await saveSessionSpend(rt);
  if (!sessionSpendReached(effectiveSpent(rt), rt.cfg.spendCapChf)) return "continue";
  if (!(await isHalted())) await halt(rt, spendCapHaltReason(rt.cfg.spendCapChf));
  return "stop";
}

async function capAlreadyHit(rt: Runtime): Promise<boolean> {
  if (rt.cfg.spendCapChf == null) return false;
  await refreshExternalSpend(rt);
  if (!sessionSpendReached(effectiveSpent(rt), rt.cfg.spendCapChf)) return false;
  if (!(await isHalted())) await halt(rt, spendCapHaltReason(rt.cfg.spendCapChf!));
  return true;
}

/** Learn from a failure and apply the playbook remedy. Never throws. */
async function learn(rt: Runtime, key: string, out: JobOutcome): Promise<void> {
  try {
    let reason = "";
    let detail: string | null = null;
    if (out.kind === "retry") {
      reason = out.reason;
      detail = out.detail;
    } else if (out.kind === "verdict") {
      reason = out.reason;
      detail = out.detail;
    } else if (out.kind === "halt") reason = out.reason;
    else if (out.kind === "paid_no_number") reason = "paid_no_number";
    else return;
    const l = makeLearning({ key, reason, detail });
    if (!rt.cfg.dryRun) await recordLearning(l);
    const lineOnly = out.kind === "paid_no_number" && out.checked === true;
    if (l.remedy === "halt_all" && !lineOnly) await halt(rt, `${l.playbookId}: ${reason} ${detail ?? ""}`.trim());

    const esc = unknownSignatureEscalations(summarizeLearnings(await readLearnings()), 3);
    for (const e of esc) {
      const last = rt.escalated.get(e.signature) ?? 0;
      if (Date.now() - last > 3600_000) {
        rt.escalated.set(e.signature, Date.now());
        if (!rt.cfg.dryRun) await postSlack(`:mag: StockX buyer: unknown failure x${e.count}: ${e.signature}\nsample: ${e.sampleDetail ?? ""}`).catch(
          () => false
        );
      }
    }
  } catch (e: any) {
    log(`learn error ${e?.message || e}`);
  }
}

/** Price context carried into the DB verdict row (what the console shows next to the reason). */
type VerdictCtx = {
  channel?: VerdictChannel;
  unitIndex?: number;
  sellChf?: number | null;
  liveLanes?: LiveLaneTotals | null;
  chosenLane?: string | null;
  pageTotalChf?: number | null;
  source?: VerdictSource;
};

async function handleOutcome(
  rt: Runtime,
  base: Pick<JobState, "key" | "source" | "orderRef" | "title"> & { express?: boolean; createdAt?: number; ctx?: VerdictCtx },
  out: JobOutcome
): Promise<void> {
  const prevStatus = rt.states.get(base.key)?.status;
  const next = applyOutcome(rt.states.get(base.key), base, out, Date.now());
  if (base.source === "shopify" && out.kind === "retry" && out.reason === "bot_fail") {
    next.status = "parked";
    next.reason = "bot_fail";
    next.nextAttemptAt = null;
  }
  await persistState(rt, next);
  await recordVerdict(
    {
      channel: base.ctx?.channel ?? (base.source === "galaxus" ? "galaxus_dd" : "shopify"),
      orderRef: base.orderRef ?? "?",
      lineKey: base.key,
      unitIndex: base.ctx?.unitIndex,
      status: next.status,
      reason: next.reason,
      detail: next.detail ?? null,
      express: Boolean(base.express),
      title: base.title ?? null,
      sellChf: base.ctx?.sellChf,
      liveLanes: base.ctx?.liveLanes,
      chosenLane: base.ctx?.chosenLane ?? (out.kind === "bought" || out.kind === "paid_no_number" ? out.lane : null),
      pageTotalChf: base.ctx?.pageTotalChf ?? (out.kind === "bought" || out.kind === "paid_no_number" ? out.totalChf : null),
      stockxOrderNumber: next.stockxOrderNumber ?? null,
      source: base.ctx?.source ?? "checkout",
    },
    { dryRun: rt.cfg.dryRun }
  );
  if (out.kind === "bought") rt.counters.bought += 1;
  else if (out.kind === "verdict") rt.counters.verdicts += 1;
  else if (out.kind === "retry") rt.counters.retries += 1;
  log(
    `${base.source} ${base.orderRef} ${(base.title || "").slice(0, 40)} → ${next.status} ${next.reason}` +
      (next.stockxOrderNumber ? ` ${next.stockxOrderNumber}` : "")
  );
  if (base.source === "shopify" && !rt.cfg.dryRun && base.createdAt) {
    const cause = slaCause(next.status, next.reason);
    if (cause) {
      await noteShopifySla({
        key: base.key,
        orderRef: base.orderRef ?? "?",
        title: base.title ?? "",
        express: Boolean(base.express),
        createdAt: base.createdAt,
        cause,
        detail: next.detail ?? null,
      }).catch(() => undefined);
    }
  }
  // A line entering review is never retried on its own: say it now, not after the SLA.
  // paid_no_number has its own push (recoverShopify), max_attempts its own (stuckAlert).
  if (
    next.status === "needs_review" &&
    prevStatus !== "needs_review" &&
    base.source !== "galaxus" &&
    !rt.cfg.dryRun &&
    next.reason !== "paid_no_number" &&
    !isMaxAttemptsReason(next.reason)
  ) {
    await notifyNtfy({
      ...reviewPush({ orderRef: base.orderRef ?? "?", title: base.title ?? "", express: Boolean(base.express), reason: next.reason, detail: next.detail ?? null }),
      priority: base.express ? "high" : "default",
      tags: ["mag"],
      dedupeKey: `review:${base.key}:${next.reason}`,
    });
  }
  if (isMaxAttemptsReason(next.reason) && base.source !== "galaxus" && !rt.cfg.dryRun) {
    const cls = String(next.reason).slice("max_attempts:".length);
    await noteStuckLine({
      key: base.key,
      source: base.source ?? "shopify",
      orderRef: base.orderRef ?? "?",
      title: base.title ?? "",
      cls,
      count: next.failCounts?.[cls] ?? 0,
      detail: next.detail ?? null,
    });
  }
  if (out.kind === "halt" && out.reason.startsWith(CARD_DECLINED_HALT_REASON) && !rt.cfg.dryRun) {
    // Card declined: global halt (both halt files), alert once, no retry of this line.
    rt.counters.halts += 1;
    await raiseCardDeclined({ source: base.source ?? "shopify", orderRef: base.orderRef ?? "?", title: base.title ?? "", detail: out.reason });
    return;
  }
  await learn(rt, base.key, out);
}

/**
 * Live gate: the real StockX checkout totals (pckt `/v1/stockx/subtotal`, CH/CHF) for this
 * exact size, read before any browser work. A pair nobody sells, or whose cheapest lane is
 * clearly beyond the accepted loss, gets its verdict here (no Chrome, no proxy, no CF).
 * Anything else goes to the page with the quote as a sanity reference.
 */
type LiveGate =
  | { kind: "pass"; hint: LiveQuoteHint | null; detail: string }
  | { kind: "refuse"; verdict: Exclude<LiveGateVerdict, { status: "buyable" | "wrong_lane_only" }>; hint: LiveQuoteHint }
  | { kind: "suspect"; detail: string; hint: LiveQuoteHint };

async function liveGateFor(
  rt: Runtime,
  supplierVariantId: string | null | undefined,
  input: { sellChf: number | null; policy: Parameters<typeof evaluateLiveQuote>[0]["policy"] }
): Promise<LiveGate> {
  if (!rt.cfg.liveGate) return { kind: "pass", hint: null, detail: "live gate off" };
  const q = await liveQuoteForSupplierVariant(supplierVariantId);
  if (!q.ok) {
    rt.counters.liveGateUnavailable += 1;
    return { kind: "pass", hint: null, detail: `live quote unavailable (${q.reason}: ${q.detail})` };
  }
  const hint = toLiveQuoteHint(q.quote, q.product.fetchedAt);
  const verdict = evaluateLiveQuote({ lanes: q.quote.lanes, sellChf: input.sellChf, policy: input.policy });
  if (verdict.status === "buyable" || verdict.status === "wrong_lane_only") {
    const cheapest = Math.min(...Object.values(q.quote.lanes).filter((v): v is number => typeof v === "number" && v > 0));
    const retail = await retailReferenceChf(supplierVariantId).catch(() => null);
    const sus = suspectCheapVerdict({ stockxChf: Number.isFinite(cheapest) ? cheapest : null, retailChf: retail });
    if (sus.suspect) {
      rt.counters.liveGateRefused += 1;
      return { kind: "suspect", detail: sus.detail, hint };
    }
    // wrong_lane_only: the page path mails ops with the Standard offer; keep that behaviour.
    rt.counters.liveGatePass += 1;
    return { kind: "pass", hint, detail: verdict.detail };
  }
  rt.counters.liveGateRefused += 1;
  return { kind: "refuse", verdict, hint };
}

/**
 * A line refused on price_moved whose page kept showing one total: that total replaces the quote.
 * The reads come from the ledger, so a manual release in between does not reset them.
 */
async function withStablePage(rt: Runtime, key: string, hint: LiveQuoteHint | null, ledger: { events?: LedgerEvent[] }): Promise<LiveQuoteHint | null> {
  if (!hint) return hint;
  ledger.events ??= await readEvents();
  const stable = stablePageTotal(priceMovedReads(ledger.events, key));
  if (!stable) return hint;
  log(`stable page ${key} ${stable.lane} ${stable.pageChf.toFixed(2)} — page trusted over live quote`);
  return trustStablePage(hint, stable);
}

/** Live gate verdict → the same outcome the browser would have produced, without the browser. */
function liveGateRawResult(verdict: Exclude<LiveGateVerdict, { status: "buyable" | "wrong_lane_only" }>): RawCheckoutResult {
  const reason = verdict.status === "oos_no_ask" ? "oos_no_ask" : verdict.status === "cap" ? "cap" : "margin";
  return { kind: "needs_human", reason, detail: verdict.detail };
}

/** An order older than this is bought on StockX without waiting for a person to buy it on GOAT. */
const GOAT_WAIT_ORDER_AGE_MS = 72 * 3_600_000;

type GoatStep = { kind: "go" } | { kind: "pause" } | { kind: "by_hand"; detail: string };

/**
 * GOAT before StockX is paid. `pause`: GOAT is clearly cheaper, a person is told and has 30 minutes. `by_hand`: the pair
 * was sold at a GOAT price and StockX would leave no margin (goatPlan), a person buys it on GOAT.
 */
async function goatStep(
  rt: Runtime,
  p: {
    key: string;
    orderRef: string;
    title: string;
    sku: string | null;
    sizeEU: string;
    slug: string | null;
    saleChf: number | null;
    channel: "SHOPIFY" | "GALAXUS";
    lane: "STANDARD" | "EXPRESS";
    /** Our StockX row: says whether this size is on sale at a GOAT price. */
    supplierVariantId: string | null;
    /** Express, a rebuy after a cancellation or an order already old does not wait for GOAT. */
    mayWait: boolean;
    /** What StockX asks right now, all in (live quote); else our stored StockX price. */
    stockxChf: number | null;
  }
): Promise<GoatStep> {
  if (!rt.cfg.goatWatch) return { kind: "go" };
  const now = Date.now();
  const at = rt.alerted.get(p.key) ?? null;
  if (at != null && now - at < rt.cfg.goatHoldMs) return { kind: "pause" };
  let ref = p.stockxChf;
  if (ref == null && p.sku) {
    const pre = await precheckStockxBuyability({
      line: { sku: p.sku, sizeEU: p.sizeEU, title: p.title, saleChf: p.saleChf },
      desiredLane: p.lane,
    }).catch(() => null);
    ref = pre?.expectedBuyChf ?? null;
  }
  const v = await checkGoat({ sku: p.sku, sizeEU: p.sizeEU, title: p.title, slug: p.slug, stockxAllInChf: ref });
  const purchase = ref != null ? purchaseCost({ supplierKey: "stx", priceChf: ref }) : null;
  const margin = purchase && p.saleChf ? netMargin({ channel: p.channel, saleChf: p.saleChf, purchase }) : null;
  const id = p.supplierVariantId;
  const soldAtGoat = id && p.mayWait && v.kind !== "no_goat" ? await goatUsesFor([id]).then((m) => m.has(id), () => false) : false;
  const plan = goatPlan({ verdict: v, stockxChf: ref, stockxMarginPct: margin?.marginPct ?? null, soldAtGoat, mayWait: p.mayWait, firstSeenAt: at, now });
  if (plan === "none") return { kind: "go" };
  if (at == null) {
    rt.alerted.set(p.key, now);
    rt.counters.goatAlerts += 1;
    if (!rt.cfg.dryRun) await appendEvent({ t: now, ev: "note", msg: `goat_alert:${p.key}:${now}` });
  }
  if (plan === "by_hand" && v.kind !== "no_goat") {
    return { kind: "by_hand", detail: `GOAT ≈ ${Math.round(v.goatChf)} CHF tout compris, StockX ${Math.round(ref ?? 0)} CHF, vente ${Math.round(p.saleChf ?? 0)} CHF${v.url ? ` · ${v.url}` : ""}` };
  }
  if (v.kind === "goat_cheaper") {
    const text = goatAlertText({ orderRef: p.orderRef, title: p.title, sizeEU: p.sizeEU, verdict: v, sizeUs: v.sizeUs, holdMinutes: Math.round(rt.cfg.goatHoldMs / 60_000) });
    log(text.replace(/\n/g, " | "));
    if (!rt.cfg.dryRun) await postSlack(`:moneybag: ${text}`).catch(() => false);
  }
  return { kind: "pause" };
}

/** The cheapest live StockX total among the lanes this sale may use, or null. */
function cheapestLane(lanes: LiveLaneTotals | null | undefined, expressOnly: boolean): number | null {
  const totals = Object.entries(lanes ?? {}).flatMap(([lane, chf]) => (typeof chf === "number" && chf > 0 && !(expressOnly && lane === "STANDARD") ? [chf] : []));
  return totals.length ? Math.min(...totals) : null;
}

async function killLeftoverChrome(): Promise<void> {
  for (const dir of PROFILE_DIRS) {
    const n = await killChromeForUserDataDir(dir).catch(() => 0);
    if (n > 0) log(`chrome hygiene: killed ${n} leftover process(es) for ${path.basename(dir)}`);
  }
}

function matchResult(
  jobs: ShopifyJob[],
  used: Set<number>,
  row: { orderName: string; slug: string; sizeEU: string }
): number {
  return jobs.findIndex(
    (j, i) =>
      !used.has(i) &&
      j.orderName === (row.orderName.startsWith("#") ? row.orderName : `#${row.orderName}`) &&
      j.slug === row.slug &&
      j.sizeEU === row.sizeEU
  );
}

/** Paid without a number on the page: StockX history, then Gmail. Found = bought; else only this line is blocked. */
async function recoverShopify(
  rt: Runtime,
  j: ShopifyJob,
  out: Extract<JobOutcome, { kind: "paid_no_number" }>,
  sinceMs: number,
  claimed: Set<string>
): Promise<JobOutcome> {
  if (rt.cfg.dryRun) return out;
  log(`${j.orderRef} paid without number — StockX history, then Gmail`);
  const rec = await recoverShopifyPaidNoNumber(j, { sinceMs, totalChf: out.totalChf, claimed });
  if (rec.kind === "linked") {
    claimed.add(rec.orderNumber);
    log(`${j.orderRef} recovered ${rec.orderNumber} via ${rec.via}${rec.linkError ? ` (link failed: ${rec.linkError})` : ""}`);
    if (rec.linkError) {
      await notifyNtfy({
        title: `Achat à relier ${j.orderRef}`,
        message: `${j.title}\nAchat StockX ${rec.orderNumber} retrouvé, liaison refusée : ${rec.linkError}`,
        priority: "high",
        tags: ["link"],
        dedupeKey: `recover-link:${j.key}`,
      });
    }
    await noteSpend(rt, out.totalChf);
    return { kind: "bought", stockxOrderNumber: rec.orderNumber, totalChf: out.totalChf, lane: rec.lane };
  }
  log(`${j.orderRef} not recovered: ${rec.detail}`);
  await notifyNtfy({
    title: `Achat à vérifier ${j.orderRef}`,
    message: `${j.title}\n« Passer commande » cliqué sans numéro : ${rec.detail}.\n${rec.readable ? "Ligne bloquée, le buyer continue les autres." : "Buyer arrêté : liste StockX illisible."}`,
    priority: "high",
    tags: ["warning"],
    dedupeKey: `recover:${j.key}`,
  });
  return { ...out, checked: rec.readable };
}

async function shopifyPhase(rt: Runtime, ordered: ShopifyJob[]): Promise<number> {
  const batch: ShopifyJob[] = [];
  const hints = new Map<string, LiveQuoteHint>();
  const ledger: { events?: LedgerEvent[] } = {};
  for (const j of ordered) {
    if (batch.length >= rt.cfg.batchSize) break;
    if (!(await isOn()) && !rt.cfg.once) break;
    if (takenByGoat(j.key)) continue;
    let supplierVariantId: string | null = null;
    if (rt.cfg.liveGate) {
      const sv = await resolveSupplierVariantForLine({
        sku: j.sku,
        gtin: j.gtin ?? null,
        sizeEU: j.sizeEU,
        title: j.title,
        saleChf: j.saleChf,
      }).catch(() => null);
      supplierVariantId = sv?.supplierVariantId ?? null;
      const gate = await liveGateFor(rt, sv?.supplierVariantId, {
        sellChf: j.saleChf,
        policy: { kind: "desired", desired: j.express ? "EXPRESS" : "STANDARD", maxAllInChf: Math.min(SHOPIFY_MAX_ALL_IN_CHF, rt.cfg.maxAllInChf) },
      });
      if (gate.kind === "suspect") {
        log(`live gate ${j.orderRef} ${SUSPECT_CHEAP_REASON} — ${gate.detail}`);
        if (!rt.cfg.dryRun) {
          await appendEvent({ t: Date.now(), ev: "attempt", key: j.key, source: "shopify", orderRef: j.orderRef, title: j.title, sizeEU: j.sizeEU, slug: j.slug });
        }
        await handleOutcome(
          rt,
          {
            key: j.key,
            source: "shopify",
            orderRef: j.orderRef,
            title: j.title,
            express: j.express,
            createdAt: j.createdAt,
            ctx: { sellChf: j.saleChf, liveLanes: gate.hint.lanes, source: "live_gate" },
          },
          classifyResult({ kind: "needs_human", reason: SUSPECT_CHEAP_REASON, detail: gate.detail })
        );
        continue;
      }
      if (gate.kind === "refuse") {
        log(`live gate ${j.orderRef} ${gate.verdict.status} — ${gate.verdict.detail}`);
        if (!rt.cfg.dryRun) {
          await appendEvent({ t: Date.now(), ev: "attempt", key: j.key, source: "shopify", orderRef: j.orderRef, title: j.title, sizeEU: j.sizeEU, slug: j.slug });
        }
        await handleOutcome(
          rt,
          {
            key: j.key,
            source: "shopify",
            orderRef: j.orderRef,
            title: j.title,
            express: j.express,
            createdAt: j.createdAt,
            ctx: { sellChf: j.saleChf, liveLanes: gate.hint.lanes, source: "live_gate" },
          },
          classifyResult(liveGateRawResult(gate.verdict))
        );
        continue;
      }
      const hint = await withStablePage(rt, j.key, gate.hint, ledger);
      if (hint) hints.set(j.key, hint);
      log(`live gate ${j.orderRef} ok — ${gate.detail}`);
    }
    const liveLanes = hints.get(j.key)?.lanes ?? null;
    const goat = await goatStep(rt, {
      key: j.key,
      orderRef: j.orderRef,
      title: j.title,
      sku: j.sku,
      sizeEU: j.sizeEU,
      slug: j.slug,
      saleChf: j.saleChf,
      channel: "SHOPIFY",
      lane: j.express ? "EXPRESS" : "STANDARD",
      supplierVariantId,
      mayWait: !j.express && !j.rebuyOfCancelled && Date.now() - j.createdAt < GOAT_WAIT_ORDER_AGE_MS,
      stockxChf: cheapestLane(liveLanes, j.express),
    });
    if (goat.kind === "pause") {
      log(`goat hold ${j.orderRef} (${j.title.slice(0, 40)})`);
      continue;
    }
    if (goat.kind === "by_hand") {
      log(`goat by hand ${j.orderRef} — ${goat.detail}`);
      if (!rt.cfg.dryRun) {
        await appendEvent({ t: Date.now(), ev: "attempt", key: j.key, source: "shopify", orderRef: j.orderRef, title: j.title, sizeEU: j.sizeEU, slug: j.slug });
      }
      await handleOutcome(
        rt,
        { key: j.key, source: "shopify", orderRef: j.orderRef, title: j.title, express: j.express, createdAt: j.createdAt, ctx: { sellChf: j.saleChf, liveLanes: liveLanes ?? undefined, source: "live_gate" } },
        { kind: "verdict", status: "too_expensive", reason: "goat_cheaper", detail: goat.detail }
      );
      continue;
    }
    batch.push(j);
  }
  if (!batch.length) return 0;
  rt.phase = `shopify:${batch.map((b) => b.orderRef).join(",")}`;
  if (!rt.cfg.dryRun) {
    for (const j of batch) {
      await appendEvent({
        t: Date.now(),
        ev: "attempt",
        key: j.key,
        source: "shopify",
        orderRef: j.orderRef,
        title: j.title,
        sizeEU: j.sizeEU,
        slug: j.slug,
      });
    }
    // Attempt written first, claim read after; the GOAT buyer does the reverse (lib/goat/claims.ts).
    for (const j of batch.filter((b) => takenByGoat(b.key))) {
      batch.splice(batch.indexOf(j), 1);
      await appendEvent({ t: Date.now(), ev: "release", key: j.key, by: "goat_buyer" });
      log(`${j.orderRef} left to the GOAT buyer`);
    }
    if (!batch.length) return 0;
  }
  const pageBatch: ShopifyJob[] = [];
  const used = new Set<number>();
  for (let i = 0; i < batch.length; i += 1) {
    const j = batch[i]!;
    const nb = isClearlyNotStockxBuyable({ title: j.title, sku: j.sku });
    if (!nb.notBuyable) {
      pageBatch.push(j);
      continue;
    }
    used.add(i);
    await handleOutcome(
      rt,
      { key: j.key, source: "shopify", orderRef: j.orderRef, title: j.title, express: j.express, createdAt: j.createdAt },
      classifyResult({ kind: "skipped", reason: "non_stockx", detail: nb.label ?? null })
    );
  }
  if (!pageBatch.length) return batch.length;
  const items: ShopifyBatchBuyItem[] = pageBatch.map((j) => ({
    orderName: j.orderName,
    slug: j.slug,
    sizeEU: j.sizeEU,
    lineItemId: j.lineItemId,
    allowRebuyOfCancelled: j.rebuyOfCancelled,
    liveQuote: hints.get(j.key) ?? null,
  }));
  let batchFailed = false;
  for (const j of pageBatch) shopifyPlaceOrderClicks.delete(j.orderName);
  const clicked = (j: ShopifyJob) => shopifyPlaceOrderClicks.has(j.orderName);
  const settle = (j: ShopifyJob, o: JobOutcome): JobOutcome => {
    if (!clicked(j)) return o;
    const out = outcomeAfterPlaceOrderClick(o);
    if (out !== o) log(`${j.orderRef}: Place Order was clicked, ${o.kind} read as possible buy (no retry)`);
    return out;
  };
  const batchStartedAt = Date.now();
  try {
    const summary = await runShopifyBatchBuy({
      items,
      dryRun: rt.cfg.dryRun,
      confirmLive: !rt.cfg.dryRun,
      maxAllInChf: rt.cfg.maxAllInChf,
      shouldStop: () => sessionSpendReached(effectiveSpent(rt), rt.cfg.spendCapChf) || shouldYieldQueue(rt.shopifyFailStreak),
      onBought: async (total) => ((await noteSpend(rt, total)) === "stop" ? "stop" : undefined),
      onResult: (result) => {
        rt.shopifyFailStreak = nextFailStreak(rt.shopifyFailStreak, shopifyResultStreakOutcome(result));
        return shouldYieldQueue(rt.shopifyFailStreak);
      },
    });
    const claimed = new Set(
      summary.items.map((row) => String((row.result as RawCheckoutResult)?.stockxOrderNumber ?? "")).filter(Boolean)
    );
    for (const row of summary.items) {
      const idx = matchResult(batch, used, row);
      if (idx < 0) continue;
      used.add(idx);
      const j = batch[idx]!;
      const r = row.result as RawCheckoutResult;
      await handleOutcome(
        rt,
        {
          key: j.key,
          source: "shopify",
          orderRef: j.orderRef,
          title: j.title,
          express: j.express,
          createdAt: j.createdAt,
          ctx: {
            sellChf: j.saleChf,
            liveLanes: hints.get(j.key)?.lanes ?? null,
            chosenLane: r.lane ?? null,
            pageTotalChf: r.totalChf ?? null,
          },
        },
        await (async () => {
          const out = settle(j, classifyResult(r));
          return out.kind === "paid_no_number" ? recoverShopify(rt, j, out, batchStartedAt, claimed) : out;
        })()
      );
    }
    if (summary.stoppedOn402) await halt(rt, "proxy_402: LemonPrime out of credit");
  } catch (e: any) {
    batchFailed = true;
    rt.lastError = String(e?.message || e).slice(0, 300);
    log(`batch exception ${rt.lastError}`);
    for (let i = 0; i < batch.length; i += 1) {
      if (used.has(i)) continue;
      used.add(i);
      const j = batch[i]!;
      await handleOutcome(
        rt,
        { key: j.key, source: "shopify", orderRef: j.orderRef, title: j.title },
        settle(j, classifyResult({ kind: "aborted", reason: "bot_fail", detail: `batch_exception: ${rt.lastError}` }))
      );
    }
  } finally {
    if (batchFailed) await killLeftoverChrome();
  }
  // Jobs the batch never reached (it stops early on CF / 402): no try consumed, retry next cycle.
  for (let i = 0; i < batch.length; i += 1) {
    if (used.has(i)) continue;
    const j = batch[i]!;
    if (clicked(j)) {
      await handleOutcome(rt, { key: j.key, source: "shopify", orderRef: j.orderRef, title: j.title }, settle(j, { kind: "retry", reason: "not_reached", detail: null, rotateSession: false }));
      continue;
    }
    const prev = rt.states.get(j.key);
    if (prev) await persistState(rt, { ...prev, at: Date.now(), status: "retry", nextAttemptAt: Date.now() + 30_000 });
    else if (!rt.cfg.dryRun) await appendEvent({ t: Date.now(), ev: "release", key: j.key, by: "not_reached" });
  }
  return batch.length;
}

/** Static --until and the rolling N-day delay: the earlier bound wins. */
function effectiveGalaxusUntil(staticUntil: Date | null): Date | null {
  const delayDays = Number(process.env.STOCKX_BUYER_GALAXUS_DELAY_DAYS ?? "2");
  const startsOn = new Date(`${(process.env.STOCKX_BUYER_GALAXUS_DELAY_START || "2026-11-12").trim()}T00:00:00+01:00`);
  const delay = galaxusDelayCutoff(new Date(), delayDays, Number.isFinite(startsOn.getTime()) ? startsOn : null);
  if (!delay) return staticUntil;
  return staticUntil && staticUntil.getTime() < delay.getTime() ? staticUntil : delay;
}

/** Galaxus pairs the buyer may try now (blocked and held pairs removed), forced and released first. */
async function galaxusTodo(rt: Runtime, night: Record<string, PairState>) {
  const untilInclude = await readUntilInclude();
  const overrides = await readLineOverrides();
  const queue = await buildNightQueue({
    since: rt.cfg.galaxusSince,
    until: effectiveGalaxusUntil(rt.cfg.galaxusUntil),
    skipOrders: rt.cfg.skipGalaxusOrders,
    includeOrders: untilInclude,
    forceLines: overrides,
    includeWarehouse: rt.cfg.galaxusWarehouse,
    log,
  });
  const caps = await readLineCaps();
  const priority = new Set(await readReleasedPriority());
  const includeSet = new Set(untilInclude);
  // Forced lines first, oldest order first (warehouse backlog priority), then unit index.
  const forceKeys = orderForcedPairs(queue.filter((p) => overrideForLine(overrides, p))).map(pairKey);
  const capKeys = queue.filter((p) => caps.has(String(p.galaxusOrderId)) && !forceKeys.includes(pairKey(p))).map(pairKey);
  const includeKeys = queue
    .filter((p) => includeSet.has(String(p.galaxusOrderId)) && !caps.has(String(p.galaxusOrderId)) && !forceKeys.includes(pairKey(p)))
    .map(pairKey);
  if (forceKeys.length) log(`line-override ${forceKeys.length}`);
  if (includeKeys.length) log(`until-include ${untilInclude.join(",")}`);
  const pinnedKeys = [...forceKeys, ...capKeys, ...includeKeys, ...[...priority].filter((k) => !forceKeys.includes(k))];
  const todo = orderReleasedFirst(
    queue.filter((p) => {
      // A manual hold blocks a Galaxus pair as it blocks a Shopify line; only a person's line override passes.
      const jk = jobKey("galaxus", { orderRef: p.galaxusOrderId, lineId: p.lineId, unitIndex: p.unitIndex });
      if (isManualHold(rt.states.get(jk)) && !overrideForLine(overrides, p)) return false;
      const st = night[pairKey(p)];
      if (!nightStateBlocks(st, Date.now())) return true;
      const forced = overrideForLine(overrides, p);
      if (forced && overrideBypassesBlock(st?.status, st?.reason, Boolean(forced.slug))) return true;
      return lineCapBypassesBlock(st?.status, st?.reason, caps.has(String(p.galaxusOrderId)));
    }),
    pinnedKeys,
    pairKey
  );
  return { todo, overrides, caps, priority, pinned: new Set(pinnedKeys) };
}

/** Order date of the oldest Galaxus pair waiting for a buy, or null (none / Galaxus off). */
async function oldestGalaxusTodoMs(rt: Runtime): Promise<number | null> {
  const cfg = rt.cfg;
  if (!cfg.galaxus || cfg.onlyOrders) return null;
  try {
    const night = await loadNightState();
    const { todo } = await galaxusTodo(rt, night);
    return oldestPairMs(pairsHoldingShopify(todo, (p) => night[pairKey(p)], Date.now()));
  } catch (e: any) {
    log(`galaxus oldest unreadable: ${e?.message || e}`);
    return null;
  }
}

/** `beforeMs`: only pairs ordered up to that date (oldest waiting standard Shopify line). */
async function galaxusPhase(rt: Runtime, beforeMs: number | null = null): Promise<number> {
  const night = await loadNightState();
  const manual = applyManualReleases(night, await readEvents());
  if (manual.length) {
    if (!rt.cfg.dryRun) await saveNightState(night);
    log(`manual release applied ${manual.length}: ${manual.slice(0, 8).join(" ")}`);
  }
  if (!rt.cfg.dryRun) {
    const released = await releaseRefundedNightBuys(night);
    if (released.length) {
      await saveNightState(night);
      log(`stockx refund release ${released.length}: ${released.slice(0, 8).join(" ")}`);
      await notifyNtfy({
        title: "Remboursement StockX",
        message: released.slice(0, 8).join(" "),
        priority: "default",
        tags: ["money_with_wings"],
        dedupeKey: `refund:${released.slice(0, 6).join(",")}`,
      });
      for (const key of released) {
        await appendEvent({ t: Date.now(), ev: "release", key: `galaxus:${key}`, by: "stockx_refund" });
        rt.states.delete(`galaxus:${key}`);
      }
      await rememberReleased(released);
    }
  }
  const { todo: all, overrides, caps, priority, pinned } = await galaxusTodo(rt, night);
  const todo = galaxusPairsBefore(all, beforeMs, (p) => pinned.has(pairKey(p)));
  if (all.length && !todo.length) log(`galaxus wait: oldest todo is newer than Shopify ${new Date(beforeMs ?? 0).toISOString().slice(0, 10)}`);
  if (!todo.length) return 0;
  log(`galaxus todo=${all.length} now=${todo.length}${beforeMs != null ? ` (≤ ${new Date(beforeMs).toISOString().slice(0, 10)})` : ""}`);
  let done = 0;
  const ledger: { events?: LedgerEvent[] } = {};
  // Browser attempts are the scarce resource. Non-StockX lines are an instant verdict:
  // they must not eat the per-cycle slots (278 todo were 90 % non-StockX = 20+ cycles).
  let browserTried = 0;
  let handled = 0;
  // One pass = this call: the first surplus pair is skipped, the second halts the buyer.
  const surplusPass: SurplusPass = { count: 0 };
  // A halt (manual or card/cap) must also stop the retry loop of the pair in flight.
  const isOnSup = async () => (rt.cfg.once || (await isOn())) && !(await isHalted()) && !(await exists(NIGHT_HALT_FILE));
  for (const pair of todo) {
    if (browserTried >= rt.cfg.galaxusPerCycle || handled >= 400) break;
    if (!(await isOnSup()) || (await isHalted()) || (await exists(NIGHT_HALT_FILE))) break;
    if (await capAlreadyHit(rt)) break;
    const key = jobKey("galaxus", { orderRef: pair.galaxusOrderId, lineId: pair.lineId, unitIndex: pair.unitIndex });
    if (takenByGoat(key)) continue;
    rt.phase = `galaxus:${pair.galaxusOrderId}:${pair.unitIndex}`;
    const forced = overrideForLine(overrides, pair);
    let liveQuote: LiveQuoteHint | null = null;
    if (!forced && !caps.has(String(pair.galaxusOrderId)) && rt.cfg.liveGate) {
      const gated = await galaxusLiveGate(rt, pair);
      if (gated.kind === "suspect") {
        const k = pairKey(pair);
        night[k] = {
          status: "needs_review",
          reason: SUSPECT_CHEAP_REASON,
          detail: gated.detail.slice(0, 300),
          at: Date.now(),
          title: pair.productName,
          orderId: pair.galaxusOrderId,
          failCounts: night[k]?.failCounts,
        };
        await saveNightState(night);
        log(`live gate galaxus ${pair.galaxusOrderId} u${pair.unitIndex} ${SUSPECT_CHEAP_REASON} — ${gated.detail}`);
        await mirrorGalaxus(rt, pair, key, night[k]!, { liveLanes: gated.hint.lanes, source: "live_gate" });
        handled += 1;
        continue;
      }
      if (gated.kind === "refuse") {
        const k = pairKey(pair);
        night[k] = {
          status: gated.verdict.status === "oos_no_ask" ? "no_sellers" : "too_expensive",
          reason: gated.verdict.status === "oos_no_ask" ? "oos_no_ask" : gated.verdict.status === "cap" ? "cap" : "margin_abort",
          detail: gated.verdict.detail.slice(0, 300),
          at: Date.now(),
          title: pair.productName,
          orderId: pair.galaxusOrderId,
          failCounts: night[k]?.failCounts,
        };
        await saveNightState(night);
        log(`live gate galaxus ${pair.galaxusOrderId} u${pair.unitIndex} ${gated.verdict.status} — ${gated.verdict.detail}`);
        await mirrorGalaxus(rt, pair, key, night[k]!, { liveLanes: gated.hint.lanes, source: "live_gate" });
        handled += 1;
        continue;
      }
      liveQuote = await withStablePage(rt, key, gated.hint, ledger);
      if (gated.detail) log(`live gate galaxus ${pair.galaxusOrderId} u${pair.unitIndex} ok — ${gated.detail}`);
    } else if (forced && rt.cfg.liveGate) {
      // An override buys past the gate, but its live quote still has to vouch for the page total.
      liveQuote = (await galaxusLiveGate(rt, pair)).hint;
      if (liveQuote) log(`live quote galaxus ${pair.galaxusOrderId} u${pair.unitIndex} (override) lanes=${JSON.stringify(liveQuote.lanes)}`);
    }
    if (!forced && !caps.has(String(pair.galaxusOrderId))) {
      const goat = await galaxusGoatStep(rt, pair, key, liveQuote);
      if (goat.kind === "pause") continue;
      if (goat.kind === "by_hand") {
        const k = pairKey(pair);
        night[k] = { status: "too_expensive", reason: "goat_cheaper", detail: goat.detail.slice(0, 300), at: Date.now(), title: pair.productName, orderId: pair.galaxusOrderId, failCounts: night[k]?.failCounts };
        await saveNightState(night);
        log(`goat by hand galaxus ${pair.galaxusOrderId} u${pair.unitIndex} — ${goat.detail}`);
        await mirrorGalaxus(rt, pair, key, night[k]!, { liveLanes: liveQuote?.lanes, source: "live_gate" });
        handled += 1;
        continue;
      }
    }
    const before = night[pairKey(pair)];
    if (!rt.cfg.dryRun) {
      await appendEvent({
        t: Date.now(),
        ev: "attempt",
        key,
        source: "galaxus",
        orderRef: pair.galaxusOrderId,
        title: pair.productName,
      });
      // Attempt written first, claim read after; the GOAT buyer does the reverse (lib/goat/claims.ts).
      if (takenByGoat(key)) {
        await appendEvent({ t: Date.now(), ev: "release", key, by: "goat_buyer" });
        log(`galaxus ${pair.galaxusOrderId} u${pair.unitIndex} left to the GOAT buyer`);
        continue;
      }
    }
    const lineCapChf = forced?.capChf ?? caps.get(String(pair.galaxusOrderId));
    if (forced) log(`line-override ${pair.galaxusOrderId} ${pair.lineId} max=${lineCapChf}`);
    else if (lineCapChf != null) log(`line-cap ${pair.galaxusOrderId} max=${lineCapChf}`);
    await processPair(pair, night, { isOn: isOnSup, lineCapChf, liveQuote, dryRun: rt.cfg.dryRun, surplusPass });
    await saveNightState(night);
    done += 1;
    handled += 1;
    const after = night[pairKey(pair)];
    if (after && after !== before) await mirrorGalaxus(rt, pair, key, after);
    if (priority.has(pairKey(pair))) await forgetReleased(pairKey(pair)).catch(() => undefined);
    if (after?.status === "bought") {
      const stop = await noteSpend(rt, after.totalChf ?? null);
      if (stop === "stop") break;
    }
    rt.galaxusFailStreak = nextFailStreak(rt.galaxusFailStreak, galaxusStateStreakOutcome(after?.status));
    if (shouldYieldQueue(rt.galaxusFailStreak)) {
      log(`galaxus yield after ${rt.galaxusFailStreak} failures`);
      break;
    }
    if (galaxusNeedsCheckoutGap(after?.status)) {
      browserTried += 1;
      await sleep(2_500);
    }
  }
  const usedBrowser = galaxusHasSession();
  await closeGalaxusSession().catch(() => undefined);
  if (usedBrowser) await killLeftoverChrome();
  return done;
}

async function galaxusLiveGate(rt: Runtime, pair: NightPair): Promise<LiveGate> {
  try {
    const r = await resolvePair(pair);
    if (!r.ok) return { kind: "pass", hint: null, detail: "" };
    return await liveGateFor(rt, r.candidate.supplierVariantId, {
      sellChf: r.candidate.sellChf,
      policy: { kind: "galaxus_noloss" },
    });
  } catch (e) {
    return { kind: "pass", hint: null, detail: `live gate error ${String((e as Error)?.message || e).slice(0, 120)}` };
  }
}

async function galaxusGoatStep(rt: Runtime, pair: NightPair, key: string, live: LiveQuoteHint | null): Promise<GoatStep> {
  if (!rt.cfg.goatWatch) return { kind: "go" };
  try {
    const r = await resolvePair(pair);
    if (!r.ok) return { kind: "go" };
    const c = r.candidate;
    return await goatStep(rt, {
      key,
      orderRef: pair.galaxusOrderId,
      title: pair.productName,
      sku: c.styleId,
      sizeEU: c.sizeEU,
      slug: c.slug,
      saleChf: c.sellChf,
      channel: "GALAXUS",
      lane: c.desiredLaneHint,
      supplierVariantId: c.supplierVariantId,
      mayWait: Date.now() - pair.orderDate.getTime() < GOAT_WAIT_ORDER_AGE_MS,
      stockxChf: cheapestLane(live?.lanes, false) ?? c.standardBuyChf ?? c.expressBuyChf ?? null,
    });
  } catch {
    return { kind: "go" };
  }
}

/** Night-buyer state → unified ledger + learnings. */
async function mirrorGalaxus(
  rt: Runtime,
  pair: NightPair,
  key: string,
  s: PairState,
  ctx?: Pick<VerdictCtx, "sellChf" | "liveLanes" | "source">
): Promise<void> {
  const base = {
    key,
    source: "galaxus" as const,
    orderRef: pair.galaxusOrderId,
    title: pair.productName,
    ctx: {
      channel: galaxusChannel(pair.deliveryType),
      unitIndex: pair.unitIndex,
      chosenLane: s.lane ?? null,
      pageTotalChf: s.totalChf ?? null,
      ...ctx,
    } satisfies VerdictCtx,
  };
  let out: JobOutcome;
  if (s.status === "bought") {
    out = {
      kind: "bought",
      stockxOrderNumber: s.stockxOrderNumber || "?",
      totalChf: s.totalChf ?? null,
      lane: s.lane ?? null,
    };
  } else if (s.status === "done") out = { kind: "done", detail: s.reason };
  else if (s.status === "parked") out = { kind: "retry", reason: s.reason, detail: s.detail ?? null, rotateSession: false };
  else {
    out = {
      kind: "verdict",
      status: s.status === "too_expensive" || s.status === "no_sellers" || s.status === "not_stockx" ? s.status : "needs_review",
      reason: s.reason,
      detail: s.detail ?? null,
    };
  }
  await handleOutcome(rt, base, out);
}

async function exists(f: string): Promise<boolean> {
  return fs.stat(f).then(() => true).catch(() => false);
}

/** Crash recovery: an `attempt` with no result may have paid. Never rebuy blind. */
async function reconcileShopifyInflight(rt: Runtime, inflight: Awaited<ReturnType<typeof loadReduced>>["inflight"]): Promise<void> {
  for (const [key, a] of inflight) {
    if (a.source !== "shopify") continue;
    try {
      const hits = await findUnlinkedStockxMatches(
        {
          shopifyOrderName: a.orderRef,
          shopifyOrderId: "",
          shopifyLineItemId: key.replace(/\D/g, ""),
          shopifyCreatedAt: new Date(a.t - 3600_000).toISOString(),
          title: a.title,
          sku: null,
          sizeEU: a.sizeEU ?? null,
          urlKeyHint: a.slug ?? null,
        },
        { forceRefresh: true }
      );
      if (hits.length) {
        await persistState(rt, {
          key,
          status: "needs_review",
          reason: "inflight_possible_buy",
          detail: hits.map((h) => h.orderNumber).join(","),
          at: Date.now(),
          tries: 1,
          source: "shopify",
          orderRef: a.orderRef,
          title: a.title,
        });
        log(`inflight ${a.orderRef}: possible buy ${hits.map((h) => h.orderNumber).join(",")} → needs_review`);
      } else {
        await appendEvent({ t: Date.now(), ev: "release", key, by: "inflight_no_buy_found" });
      }
    } catch (e: any) {
      await persistState(rt, {
        key,
        status: "needs_review",
        reason: "inflight_unverifiable",
        detail: String(e?.message || e).slice(0, 200),
        at: Date.now(),
        tries: 1,
        source: "shopify",
        orderRef: a.orderRef,
        title: a.title,
      });
    }
  }
}

const HEAL_AFTER_MS = 20 * 60_000;

/**
 * One Shopify line parked on paid_no_number, at least 20 min after the click:
 * - StockX list readable + 0 unlinked buys of the product (any size) = never paid → release.
 * - Exactly one unlinked buy of the product and size since the click = this line → link, bought.
 * - Anything else (more buys, list unreadable, too early) stays parked.
 */
async function healPaidNoNumberLine(rt: Runtime, s: JobState): Promise<"bought" | "released" | "wait"> {
  if (Date.now() - s.at < HEAL_AFTER_MS) return "wait";
  const att = (await readEvents()).filter((e) => e.ev === "attempt" && e.key === s.key).pop() as
    | Extract<LedgerEvent, { ev: "attempt" }>
    | undefined;
  let hits: Array<{ orderNumber: string }>;
  try {
    hits = await findUnlinkedStockxMatches(
      {
        shopifyOrderName: s.orderRef ?? "",
        shopifyOrderId: "",
        shopifyLineItemId: s.key.replace(/\D/g, ""),
        shopifyCreatedAt: new Date((att?.t ?? s.at) - 3600_000).toISOString(),
        title: s.title ?? "",
        sku: null,
        // Size-agnostic on purpose: a missed match here = release = rebuy = double buy.
        sizeEU: null,
        urlKeyHint: att?.slug ?? null,
      },
      { forceRefresh: true }
    );
  } catch {
    return "wait";
  }
  if (hits.length) {
    const rec = await recoverShopifyPaidNoNumber(
      {
        orderName: s.orderRef ?? "",
        lineItemId: s.key.replace(/\D/g, ""),
        title: s.title ?? "",
        sku: null,
        sizeEU: att?.sizeEU ?? null,
        slug: att?.slug ?? null,
        createdAt: (s as JobState & { createdAt?: number }).createdAt ?? (att?.t ?? s.at) - 3600_000,
      },
      { sinceMs: att?.t ?? s.at, totalChf: s.totalChf ?? null, claimed: new Set() },
      { tries: 1, everyMs: 0 }
    ).catch(() => null);
    if (rec?.kind !== "linked") return "wait";
    await persistState(rt, { ...s, at: Date.now(), status: "bought", reason: "bought_recovered", stockxOrderNumber: rec.orderNumber, lane: rec.lane });
    log(`paid_no_number healed: ${s.orderRef} linked to ${rec.orderNumber} (${rec.via})`);
    return "bought";
  }
  await appendEvent({ t: Date.now(), ev: "release", key: s.key, by: "paid_no_number_no_buy_found" });
  rt.states.delete(s.key);
  log(`paid_no_number healed: ${s.orderRef} never paid (0 StockX buys after 20 min) → released`);
  return "released";
}

/** Lines parked on paid_no_number without a global halt (StockX list was readable): same heal. */
async function healParkedPaidNoNumber(rt: Runtime): Promise<void> {
  for (const s of [...rt.states.values()]) {
    if (s.source === "galaxus" || s.status !== "needs_review" || s.reason !== "paid_no_number") continue;
    await healPaidNoNumberLine(rt, s).catch(() => "wait");
  }
}

/**
 * Unified-halt self heal (paid_no_number). A halt must never idle the buyer for hours.
 * Shopify lines: healPaidNoNumberLine. Galaxus job: night-buyer owns the check; once its
 * halt file is gone, clear ours. Returns true when the halt was cleared.
 */
export async function healBuyerHalt(rt: Runtime): Promise<boolean> {
  const reason = (await readHalt()) ?? "";
  if (!/paid_no_number/i.test(reason)) return false;
  const pending = [...rt.states.values()].filter((s) => s.status === "needs_review" && s.reason === "paid_no_number");
  if (!pending.length) {
    await clearHalt();
    log("halt healed: no paid_no_number job left in ledger");
    return true;
  }
  for (const s of pending) {
    if (s.source === "galaxus") {
      if (await exists(NIGHT_HALT_FILE)) return false;
      continue;
    }
    if ((await healPaidNoNumberLine(rt, s)) === "wait") return false;
  }
  await clearHalt();
  return true;
}

async function writeStatus(rt: Runtime, extra: Record<string, unknown> = {}): Promise<void> {
  await writeJsonAtomic(STATUS_FILE, {
    pid: process.pid,
    startedAt: new Date(rt.startedAt).toISOString(),
    heartbeat: new Date().toISOString(),
    phase: rt.phase,
    dryRun: rt.cfg.dryRun,
    halted: await readHalt(),
    counters: rt.counters,
    spentChf: rt.spentChf,
    externalChf: rt.externalChf,
    spendCapChf: rt.cfg.spendCapChf,
    lastError: rt.lastError,
    cardAlert: await readCardAlert(),
    ...extra,
  }).catch(() => undefined);
  await fs.writeFile(REPORT_FILE, renderReport(rt.states), "utf8").catch(() => undefined);
}

export type CycleResult = { shopifyTried: number; galaxusTried: number; shopifyQueue: number; rebuyQueue: number };

/**
 * Mail + StockX history + release of cancelled buys, and the rebuy scan.
 * No checkout. A spend-cap halt still runs this.
 */
async function runRefundAndRebuyWatch(rt: Runtime): Promise<void> {
  const cfg = rt.cfg;
  const now = Date.now();
  if (!cfg.dryRun) {
    const fresh = await loadReduced().catch(() => null);
    if (fresh) {
      for (const k of [...rt.states.keys()]) if (!fresh.states.has(k)) rt.states.delete(k);
      const held = mergeFreshHolds(rt.states, fresh.states);
      if (held) log(`manual hold picked up: ${held}`);
    }
  }
  if (!cfg.dryRun && now - rt.lastRefundWatchAt > cfg.refundWatchMs) {
    rt.lastRefundWatchAt = now;
    rt.phase = "refund-watch";
    await watchRefunds(log);
    const night = await loadNightState();
    const released = await releaseRefundedNightBuys(night);
    if (released.length) {
      await saveNightState(night);
      log(`refund release ${released.length}`);
      await notifyNtfy({
        title: "Remboursement StockX",
        message: released.slice(0, 8).join(" "),
        priority: "default",
        tags: ["money_with_wings"],
        dedupeKey: `refund:${released.slice(0, 6).join(",")}`,
      });
      for (const key of released) {
        await appendEvent({ t: Date.now(), ev: "release", key: `galaxus:${key}`, by: "stockx_refund" });
        rt.states.delete(`galaxus:${key}`);
      }
      await rememberReleased(released);
    }
  }
  if (cfg.rebuy && now - rt.lastRebuyAt > cfg.rebuyEveryMs) {
    rt.lastRebuyAt = now;
    rt.phase = "rebuy-sweep";
    rt.rebuyJobs = await buildCancelRebuyJobs({ log }).catch((e) => {
      log(`rebuy sweep failed ${e?.message || e}`);
      return [];
    });
    if (cfg.onlyOrders) rt.rebuyJobs = rt.rebuyJobs.filter((j) => cfg.onlyOrders!.has(j.orderName));
    if (rt.rebuyJobs.length) log(`rebuy sweep: ${rt.rebuyJobs.length} cancelled pair(s) to rebuy`);
  }
}

/** One pass. Exported so the CLI (--once) and tests can drive it. */
export async function runCycle(rt: Runtime): Promise<CycleResult> {
  const cfg = rt.cfg;
  let shopifyTried = 0;
  let galaxusTried = 0;
  let shopifyQueue = 0;

  await runRefundAndRebuyWatch(rt);
  // Sold pairs on the Aubonne shelf: open the check and notify the phone, even while the buyer is halted.
  await syncShelfChecks(log).catch((e) => log(`aubonne check sync failed: ${(e as Error)?.message || e}`));

  if (await capAlreadyHit(rt)) {
    rt.phase = "idle";
    await writeStatus(rt, { shopifyQueue, rebuyQueue: rt.rebuyJobs.length });
    return { shopifyTried, galaxusTried, shopifyQueue, rebuyQueue: rt.rebuyJobs.length };
  }

  // Express first, then the oldest order of either channel: a standard Shopify line waits
  // while a Galaxus pair is older, and Galaxus stops at the oldest waiting Shopify line.
  const galaxusOldestMs = cfg.shopify ? await oldestGalaxusTodoMs(rt) : null;
  let shopifyDeferredMs: number | null = null;
  if (cfg.shopify) {
    rt.shopifyFailStreak = 0;
    const rounds = cfg.once ? 1 : 4;
    for (let round = 0; round < rounds; round += 1) {
      if (shouldYieldQueue(rt.shopifyFailStreak)) {
        log(`shopify yield after ${rt.shopifyFailStreak} failures — Galaxus next`);
        break;
      }
      rt.phase = "shopify-queue";
      // No `stopAfterJobs`: that cap counted the oldest open lines before the ledger filter,
      // so ≥15 blocked old lines hid every Express order of the day. Lines are disk-cached
      // and API loads are bounded separately (maxApiLoads), so a full scan is cheap.
      const open = await buildShopifyJobs({
        since: cfg.shopifySince,
        only: cfg.onlyOrders,
        log,
      });
      // A pair on the Aubonne shelf waits a few days. Orders named with --orders do not.
      const waitEntry = (j: ShopifyJob) => ({ gtin: j.gtin, orderedAt: j.createdAt, express: j.express });
      const aubonneWait = await aubonneWaitCheck(cfg.onlyOrders ? [] : open.map(waitEntry), log);
      const ready = open.filter((j) => {
        const until = aubonneWait(waitEntry(j));
        if (until) log(`shopify skip ${j.orderRef} aubonne_wait until ${until.toISOString().slice(0, 16)}`);
        return !until;
      });
      const all = [...rt.rebuyJobs, ...ready].filter((j) => !stateBlocks(rt.states.get(j.key), Date.now()));
      shopifyQueue = all.length;
      // Rebuys rank with Express: the customer is already waiting.
      const ordered = orderQueue(
        all.map((j) => ({ ...j, express: j.express || j.rebuyOfCancelled })) as Array<ShopifyJob & { express: boolean }>
      );
      const split = splitShopifyByAge(ordered, galaxusOldestMs);
      shopifyDeferredMs = split.deferredOldestMs;
      log(
        `shopify queue=${ordered.length} now=${split.now.length} (express/rebuy first` +
          (galaxusOldestMs != null ? `, standard ≤ galaxus ${new Date(galaxusOldestMs).toISOString().slice(0, 10)})` : ")")
      );
      if (round === 0 && !cfg.dryRun) {
        const slaLines: SlaLine[] = [];
        for (const j of ordered) {
          const st = rt.states.get(j.key);
          const cause = slaCause(st?.status ?? "open", st?.reason);
          if (!cause) continue;
          slaLines.push({
            key: j.key,
            orderRef: j.orderRef,
            title: j.title,
            express: j.express,
            createdAt: j.createdAt,
            cause,
            detail: st?.detail ?? null,
          });
        }
        await maybeDailyShopifySla(slaLines).catch(() => undefined);
      }
      if (!split.now.length) break;
      const tried = await shopifyPhase(rt, split.now);
      shopifyTried += tried;
      if (!tried || (await isHalted()) || (!cfg.once && !(await isOn()))) break;
    }
  }

  // `--orders=#…` names Shopify orders: it must never start a real Galaxus phase on the side.
  if (cfg.galaxus && !cfg.onlyOrders && !(await isHalted()) && !(await exists(NIGHT_HALT_FILE)) && (cfg.once || (await isOn()))) {
    rt.galaxusFailStreak = 0;
    galaxusTried = await galaxusPhase(rt, shopifyDeferredMs);
  }
  rt.phase = "idle";
  await writeStatus(rt, { shopifyQueue, rebuyQueue: rt.rebuyJobs.length });
  return { shopifyTried, galaxusTried, shopifyQueue, rebuyQueue: rt.rebuyJobs.length };
}

export function createRuntime(cfg: SupervisorConfig, states: Map<string, JobState> = new Map()): Runtime {
  return {
    cfg,
    states,
    alerted: new Map(),
    counters: { bought: 0, verdicts: 0, retries: 0, halts: 0, goatAlerts: 0, liveGatePass: 0, liveGateRefused: 0, liveGateUnavailable: 0 },
    phase: "start",
    startedAt: Date.now(),
    lastRebuyAt: 0,
    lastRefundWatchAt: 0,
    shopifyFailStreak: 0,
    galaxusFailStreak: 0,
    rebuyJobs: [],
    escalated: new Map(),
    lastError: null,
    spentChf: 0,
    externalChf: 0,
    sessionSince: Date.now(),
    sessionId: "",
  };
}

/**
 * StockX only renews the bearer once it has expired, so the hourly cron keeps copying the old one and the
 * buyer stops dead at expiry (2026-12-17 12:00Z). With no valid token left, remint the Galaxus account
 * from its persistent profile, between cycles, after closing the buyer's own Chrome (one Chrome per profile).
 */
const TOKEN_REMINT_EVERY_MS = 20 * 60_000;
let lastTokenRemintAt = 0;

/** No valid StockX token = the duplicate check cannot run, so nothing gets bought. Remint, else say it. */
async function checkStockxTokens(): Promise<void> {
  const n = (await listStockxAccountTokens().catch(() => [])).length;
  if (n > 0) return;
  if (Date.now() - lastTokenRemintAt >= TOKEN_REMINT_EVERY_MS) {
    lastTokenRemintAt = Date.now();
    log("no valid StockX token: remint galaxus account");
    await closeGalaxusSession().catch(() => undefined);
    await killLeftoverChrome();
    const r = await refreshStockxToken({ account: "galaxus", force: true, maxWaitMs: 300_000 }).catch((e: any) => ({
      ok: false as const,
      expiresAt: null,
      error: String(e?.message || e),
    }));
    await killLeftoverChrome();
    if (r.ok) {
      log(`token reminted (galaxus) exp=${r.expiresAt?.toISOString() ?? "?"}`);
      return;
    }
    log(`token remint failed: ${String(r.error ?? "").slice(0, 200)}`);
  }
  log("no valid StockX token: duplicate check impossible, lines retry");
  await notifyNtfy({
    title: "Tokens StockX expirés",
    message: "Aucun token StockX valide : le contrôle anti double achat ne peut pas tourner, donc aucun achat. Les lignes réessaient toutes seules dès qu'un token revient.",
    priority: "high",
    tags: ["warning"],
    dedupeKey: "stockx-tokens-none",
    dedupeTtlMs: 3600_000,
  });
}

export async function runSupervisor(cfg: SupervisorConfig): Promise<void> {
  if (!(await acquireSingleInstanceLock())) {
    log("another buyer is alive (lock). exit.");
    return;
  }
  await fs.mkdir(BUYER_DIR, { recursive: true });
  const reduced = await loadReduced();
  const rt = createRuntime(cfg, reduced.states);
  rt.sessionId = (await fs.readFile(ON_FILE, "utf8").catch(() => "")).trim() || `pid:${process.pid}`;
  const savedSpend = await readJson<{ session: string; since?: string; spentChf: number; capChf: number } | null>(SESSION_SPEND_FILE, null);
  rt.spentChf = resumeSessionSpend(savedSpend, rt.sessionId, cfg.spendCapChf);
  // Same session resumed: external purchases since its first start still count.
  const savedSince = savedSpend && savedSpend.session === rt.sessionId && savedSpend.since ? Date.parse(savedSpend.since) : NaN;
  rt.sessionSince = Number.isFinite(savedSince) ? savedSince : rt.startedAt;
  await refreshExternalSpend(rt);
  // Rebuild GOAT alert memory from the ledger notes.
  for (const e of await readEvents()) {
    if (e.ev === "note" && e.msg.startsWith("goat_alert:")) {
      const i = e.msg.lastIndexOf(":");
      rt.alerted.set(e.msg.slice("goat_alert:".length, i), Number(e.msg.slice(i + 1)));
    }
  }
  log(
    `start dry=${cfg.dryRun} shopify=${cfg.shopify} galaxus=${cfg.galaxus} rebuy=${cfg.rebuy} batch=${cfg.batchSize} shopifyAccount=${shopifyStockxAccount()}` +
      (cfg.spendCapChf != null ? ` spend=${rt.spentChf}+ext${rt.externalChf}/${cfg.spendCapChf}` : "")
  );
  // 7–10.12: STOCKX_BUYER_SHOPIFY=0 left on for three days, no Shopify order bought, nobody told.
  if (!cfg.shopify && !cfg.dryRun && !cfg.once) {
    await notifyNtfy({
      title: "Achats Shopify coupés",
      message: "Le buyer tourne sans acheter les commandes Shopify (STOCKX_BUYER_SHOPIFY=0). Remettre à 1 dans buyer.env.",
      priority: "high",
      tags: ["warning"],
      dedupeKey: "shopify-off",
      dedupeTtlMs: 2 * 3600_000,
    });
  }
  let beatTimer: ReturnType<typeof setInterval> | null = null;
  let lastSentinelAt = 0;
  let lastTokenCheckAt = 0;
  try {
    await killLeftoverChrome();
    await reconcileShopifyInflight(rt, reduced.inflight);
    await reconcileInflight().catch((e) => log(`galaxus reconcile: ${e?.message || e}`));
    const beat = () => fs.writeFile(HEARTBEAT_FILE, String(Date.now()), "utf8").catch(() => undefined);
    beatTimer = setInterval(() => void beat(), 60_000);
    await beat();
    for (;;) {
      await beat();
      if (!cfg.once && !(await isOn())) {
        const pause = await readPause();
        log(`stopped: ${pause ? `paused, ${pause.reason}` : "buyer.on removed"}`);
        break;
      }
      if ((await isHalted()) || (await exists(NIGHT_HALT_FILE))) {
        const haltText = await readHalt();
        log(`halted: ${haltText ?? "night-buyer halt"}`);
        if (await autoHealHalt().catch(() => false)) continue;
        if (!(await exists(NIGHT_HALT_FILE)) && (await healBuyerHalt(rt).catch(() => false))) continue;
        // Any halt stops checkout. Cancel mail + StockX history still run.
        try {
          await runRefundAndRebuyWatch(rt);
        } catch (e: any) {
          rt.lastError = String(e?.message || e).slice(0, 300);
          log(`watch error ${rt.lastError}`);
        }
        await writeStatus(rt);
        if (cfg.once) break;
        await sleep(60_000);
        continue;
      }
      if (!cfg.dryRun && Date.now() - lastSentinelAt >= SENTINEL_EVERY_MS) {
        lastSentinelAt = Date.now();
        const since = Math.max(rt.sessionSince, Date.now() - 12 * 3600_000);
        const check = await checkDuplicateOrphans(knownNumbersFromStates(rt.states.values()), since).catch(() => null);
        if (check == null) log("sentinel: StockX list unreadable, skipped");
        else if (check.groups.length) {
          const what = check.groups
            .map((g) => `${g.orderNumbers.length}x ${g.product.slice(0, 40)} ${g.size} (${g.orderNumbers.join(",")})`)
            .join("; ");
          await halt(rt, `duplicate_stockx_orders: unlinked StockX buys of the same pair — ${what}`.slice(0, 600));
          continue;
        } else if (check.orphans) log(`sentinel: ${check.orphans} unlinked StockX order(s), no duplicate`);
      }
      if (!cfg.dryRun && Date.now() - lastTokenCheckAt >= 5 * 60_000) {
        lastTokenCheckAt = Date.now();
        await checkStockxTokens();
        if (!cfg.once) await maybeMorningReport(rt.states.values());
        await healParkedPaidNoNumber(rt);
      }
      let res: CycleResult;
      try {
        res = await runCycle(rt);
      } catch (e: any) {
        rt.lastError = String(e?.message || e).slice(0, 300);
        log(`cycle error ${rt.lastError}`);
        await killLeftoverChrome();
        await closeGalaxusSession().catch(() => undefined);
        await writeStatus(rt);
        await sleep(30_000);
        continue;
      }
      if (cfg.once) break;
      if (!res.shopifyTried && !res.galaxusTried) await sleep(cfg.idleMs);
      else await sleep(3_000);
    }
  } finally {
    if (beatTimer) clearInterval(beatTimer);
    await closeGalaxusSession().catch(() => undefined);
    await killLeftoverChrome();
    await writeStatus(rt, { stopped: true });
    await releaseLock();
  }
}
