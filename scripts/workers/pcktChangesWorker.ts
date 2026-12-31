#!/usr/bin/env npx tsx
/**
 * pckt.sh change-feed worker — the single StockX market-data entry point.
 *
 * Every PCKT_POLL_SEC:
 *   1. price changes (market PCKT_MARKET) since the last tick → known products → lanes
 *      refreshed 20 products per call (ingestPcktPricesForProducts);
 *   2. every PCKT_PRODUCT_POLL_SEC: product changes (new sizes, barcodes, images) →
 *      full refetch of known products;
 *   3. continuous sweep: every product we sell whose last fetch is older than
 *      PCKT_SWEEP_MAX_AGE_HOURS, oldest first → lanes refreshed, PCKT_SWEEP_PER_TICK
 *      products per tick so the price feed keeps being polled meanwhile. A product whose
 *      asks did not move is only stamped (no full write), which is what lets the whole
 *      catalog (~215k products) be re-read inside the max age. This is the existence check: the
 *      feed never announces a delisting, so a product no wave names is re-read here and a
 *      404 zeroes its stock on every channel.
 *
 * Shopify prices follow through shopify-price-publish-cron.sh; Galaxus through the
 * feed push scheduled by the ingest. Checkpoint: .data/pckt-changes.json (read by the
 * price watchdog). Idles when STX_DATA_SOURCE != pckt.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { prisma } from "../../app/lib/prisma";
import { pcktClient, PcktCreditsExhaustedError } from "../../pckt/client";
import { PCKT_MARKET, stxDataSource } from "../../pckt/config";
import { readChangesSince } from "../../pckt/changes";
import { flushStxRefreshMarketplaceFeedPush } from "../../galaxus/ops/stxRefreshFeedPush";
import { planPriceRefresh, sweepShare } from "../../pckt/backlog";
import { notifyNtfy } from "../../lib/notify/ntfy";
import {
  filterKnownKickdbProductIds,
  ingestPcktPricesForProducts,
  ingestPcktProduct,
  mapPool,
  pcktIngestConcurrency,
} from "../../pckt/ingest";

const POLL_SEC = Math.max(30, Number(process.env.PCKT_POLL_SEC ?? 120));
const PRODUCT_POLL_SEC = Math.max(300, Number(process.env.PCKT_PRODUCT_POLL_SEC ?? 3600));
const PRODUCT_MAX_PER_TICK = Math.max(1, Number(process.env.PCKT_PRODUCT_MAX_PER_TICK ?? 500));
const UNKNOWN_MAX_PER_TICK = Math.max(0, Number(process.env.PCKT_INGEST_UNKNOWN_MAX ?? 0));
/**
 * Price wave cap per tick. Without it a wave of 10k products over a slow DB (2026-12-07:
 * 3-4 s per product) ran one tick for hours with no checkpoint, so every restart began
 * again. What does not fit is kept in the checkpoint backlog (newest first) and taken on
 * the next ticks — until 2026-12-10 it was dropped, so most of every 6k-28k wave waited
 * hours for the sweep while Galaxus and Shopify kept selling at the old ask.
 */
const PRICE_MAX_PER_TICK = Math.max(100, Number(process.env.PCKT_PRICE_MAX_PER_TICK ?? 1_000));
/** Upper bound of the carried-over price backlog (oldest ids beyond it go to the sweep). */
const PRICE_BACKLOG_MAX = Math.max(0, Number(process.env.PCKT_PRICE_BACKLOG_MAX ?? 100_000));
/**
 * Pause between two sweep passes. Was 6 h after a pass of at most 60k products, so with
 * ~215k sellable products 61% were older than 24 h on 2026-12-10. The candidate query
 * already selects only products older than the max age, so passes can follow each other.
 */
const SWEEP_EVERY_HOURS = Math.max(0, Number(process.env.PCKT_SWEEP_EVERY_HOURS ?? 0.25));
/**
 * 24 h, was 6 h: the change feed names every product whose asks moved and nothing of a wave
 * is dropped any more, so the sweep is only a safety net. On 2026-12-28, 1 product out of
 * 6,000 swept had changed, while the sweep had spent about half of the credits since 12-06.
 */
const SWEEP_MAX_AGE_HOURS = Math.max(1, Number(process.env.PCKT_SWEEP_MAX_AGE_HOURS ?? 24));
const SWEEP_MAX_PRODUCTS = Math.max(0, Number(process.env.PCKT_SWEEP_MAX_PRODUCTS ?? 400_000));
const SWEEP_PER_TICK = Math.max(20, Number(process.env.PCKT_SWEEP_PER_TICK ?? 2_000));
/** Phone alert (at most once a day) under this balance: with no credits left every StockX price freezes. */
const CREDITS_ALERT_BELOW = Math.max(0, Number(process.env.PCKT_CREDITS_ALERT_BELOW ?? 60_000));
const CREDITS_PAUSE_MIN = Math.max(5, Number(process.env.PCKT_CREDITS_PAUSE_MIN ?? 30));
/** Galaxus patch+push at least this often during a long ingest (debounce never fires while writing). */
const FEED_FLUSH_SEC = Math.max(60, Number(process.env.PCKT_FEED_FLUSH_SEC ?? 600));
const CHECKPOINT_PATH = resolve(process.cwd(), process.env.PCKT_CHECKPOINT_PATH ?? ".data/pckt-changes.json");
/**
 * Liveness stamp, separate from the checkpoint: the checkpoint is only written when a tick
 * ends, and a tick over a slow DB can run for hours (2026-12-07: 4 h without a checkpoint
 * while prices were being ingested). The watchdog reads both to tell "slow" from "dead".
 */
const HEARTBEAT_PATH = resolve(process.cwd(), process.env.PCKT_HEARTBEAT_PATH ?? ".data/pckt-heartbeat.json");
const HEARTBEAT_EVERY_MS = 60_000;

type Checkpoint = {
  priceCursor: string | null;
  productCursor: string | null;
  lastTickAt: string | null;
  lastOkAt: string | null;
  lastProductPollAt: string | null;
  /** Legacy daily marker, unused since the sweep became periodic. */
  lastSweepDate: string | null;
  lastSweepAt: string | null;
  /** Sweep in progress: date and products done so far (resumes across restarts). */
  sweep: { date: string; done: number } | null;
  /** Known products named by a price wave but not refreshed yet, longest wait first. */
  priceBacklog: string[];
  creditsRemaining: number | null;
  lastError: string | null;
  stats: { ticks: number; priceProducts: number; fullProducts: number; sweepProducts: number; stockZeroed: number; errors: number };
};

function loadCheckpoint(): Checkpoint {
  const base: Checkpoint = {
    priceCursor: null,
    productCursor: null,
    lastTickAt: null,
    lastOkAt: null,
    lastProductPollAt: null,
    lastSweepDate: null,
    lastSweepAt: null,
    sweep: null,
    priceBacklog: [],
    creditsRemaining: null,
    lastError: null,
    stats: { ticks: 0, priceProducts: 0, fullProducts: 0, sweepProducts: 0, stockZeroed: 0, errors: 0 },
  };
  try {
    const parsed = JSON.parse(readFileSync(CHECKPOINT_PATH, "utf8")) as Partial<Checkpoint>;
    return {
      ...base,
      ...parsed,
      priceBacklog: Array.isArray(parsed.priceBacklog) ? parsed.priceBacklog.filter((x) => typeof x === "string") : [],
      stats: { ...base.stats, ...(parsed.stats ?? {}) },
    };
  } catch {
    return base;
  }
}

function saveCheckpoint(cp: Checkpoint): void {
  mkdirSync(dirname(CHECKPOINT_PATH), { recursive: true });
  const tmp = `${CHECKPOINT_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cp, null, 2));
  renameSync(tmp, CHECKPOINT_PATH);
}

let lastHeartbeatAt = 0;
let tickStartedAt: string | null = null;
let tickProgress = 0;
/** Best effort, at most once a minute unless forced; never throws. */
function heartbeat(phase: string, force = false): void {
  const now = Date.now();
  if (!force && now - lastHeartbeatAt < HEARTBEAT_EVERY_MS) return;
  lastHeartbeatAt = now;
  try {
    mkdirSync(dirname(HEARTBEAT_PATH), { recursive: true });
    const tmp = `${HEARTBEAT_PATH}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ at: new Date(now).toISOString(), phase, tickStartedAt, progress: tickProgress, pid: process.pid }));
    renameSync(tmp, HEARTBEAT_PATH);
  } catch {
    /* liveness only */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
/**
 * What the running tick still has to read, written down as it goes. It was only saved at the end of a tick of 8 min: a
 * deploy threw the tick away and the same products were read again (six deploys on the morning of 2026-12-30).
 */
const PENDING_SAVE_MS = 15_000;
let pending: { cp: Checkpoint; ids: Set<string>; savedAt: number } | null = null;
function savePending(force = false): void {
  if (!pending || (!force && Date.now() - pending.savedAt < PENDING_SAVE_MS)) return;
  pending.savedAt = Date.now();
  pending.cp.priceBacklog = [...pending.ids];
  saveCheckpoint(pending.cp);
}
const stop = () => {
  stopping = true;
  savePending(true);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

const SWEEP_CANDIDATES_TIMEOUT_MS = Math.max(60_000, Math.round(Number(process.env.PCKT_SWEEP_CANDIDATES_TIMEOUT_MS ?? 900_000)) || 900_000);

async function sweepCandidates(limit: number): Promise<string[]> {
  if (limit <= 0) return [];
  // ~96 s on a quiet DB, more under load: above the role's default statement timeout, which
  // cancelled it and failed the whole tick (2026-12-10). SET LOCAL stays inside the
  // transaction, so it is safe through the transaction pooler.
  const rows = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${SWEEP_CANDIDATES_TIMEOUT_MS}ms'`);
      return tx.$queryRawUnsafe<Array<{ id: string }>>(
    `
    SELECT p."kickdbProductId" AS id
    FROM "KickDBProduct" p
    WHERE COALESCE(p."notFound", false) = false
      AND (p."lastFetchedAt" IS NULL OR p."lastFetchedAt" < NOW() - ($1::int * INTERVAL '1 hour'))
      AND (
        EXISTS (SELECT 1 FROM "ShopifySyncState" s WHERE s."kickdbProductId" = p."kickdbProductId" AND s."syncStatus" = 'synced')
        OR EXISTS (
          SELECT 1 FROM "KickDBVariant" kv
          JOIN "VariantMapping" m ON m."kickdbVariantId" = kv.id
          JOIN "SupplierVariant" sv ON sv."supplierVariantId" = m."supplierVariantId"
          WHERE kv."productId" = p.id AND sv."supplierVariantId" LIKE 'stx_%' AND sv.stock > 0
        )
      )
    ORDER BY p."lastFetchedAt" ASC NULLS FIRST
    LIMIT $2::int`,
    Math.round(SWEEP_MAX_AGE_HOURS),
    limit
      );
    },
    { timeout: SWEEP_CANDIDATES_TIMEOUT_MS + 30_000, maxWait: 30_000 }
  );
  return rows.map((r) => r.id);
}

/**
 * Ids of the running sweep pass, oldest fetch first. The candidate query costs ~96 s and
 * 330k block reads on prod (2026-12-10: seq scan of KickDBProduct with a 3-table EXISTS
 * per row), so it runs once per pass, not once per tick; each tick then takes its share
 * from memory and only re-checks those ids by primary key. Lost on restart: the pass
 * simply reloads.
 */
let sweepQueue: string[] = [];

/** Among `ids`, those still older than the max age (a price wave may have refreshed some since the pass began). */
async function stillStale(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT p."kickdbProductId" AS id FROM "KickDBProduct" p
     WHERE p."kickdbProductId" = ANY($1::text[])
       AND COALESCE(p."notFound", false) = false
       AND (p."lastFetchedAt" IS NULL OR p."lastFetchedAt" < NOW() - ($2::int * INTERVAL '1 hour'))`,
    ids,
    Math.round(SWEEP_MAX_AGE_HOURS)
  );
  const stale = new Set(rows.map((r) => r.id));
  return ids.filter((id) => stale.has(id));
}

let lastFeedFlushAt = Date.now();
function flushFeedIfDue(force = false): void {
  if (!force && Date.now() - lastFeedFlushAt < FEED_FLUSH_SEC * 1000) return;
  const { flushed } = flushStxRefreshMarketplaceFeedPush();
  lastFeedFlushAt = Date.now();
  if (flushed > 0) console.info("[WORKER][PCKT] galaxus feed flush", { supplierVariants: flushed, forced: force });
}
const onIngestProgress = () => {
  tickProgress += 1;
  heartbeat("ingest");
  flushFeedIfDue();
};

async function tick(cp: Checkpoint): Promise<Checkpoint> {
  const client = pcktClient();
  const next: Checkpoint = { ...cp, stats: { ...cp.stats, ticks: cp.stats.ticks + 1 }, lastTickAt: new Date().toISOString(), lastError: null };
  tickStartedAt = next.lastTickAt;
  tickProgress = 0;
  heartbeat("tick", true);

  // 1. prices
  const prices = await readChangesSince("DATA_FEED_SOURCE_STOCKX_PRICE", cp.priceCursor, { market: PCKT_MARKET });
  const { known: knownWave, unknown } = await filterKnownKickdbProductIds(prices.ids);
  // The stream gives the newest change first; the longest wait is read first.
  const { take: known, backlog, dropped: skippedNewest } = planPriceRefresh([...knownWave].reverse(), cp.priceBacklog, PRICE_MAX_PER_TICK, PRICE_BACKLOG_MAX);
  next.priceBacklog = backlog;
  const knownAll = knownWave;
  if (backlog.length > 0 || skippedNewest > 0) {
    console.warn("[WORKER][PCKT] price wave backlog", { wave: knownWave.length, taken: known.length, backlog: backlog.length, dropped: skippedNewest });
  }
  // From here a restart goes on where this tick stops.
  cp.priceCursor = prices.newestCursor ?? cp.priceCursor;
  pending = { cp, ids: new Set([...known, ...backlog]), savedAt: 0 };
  savePending(true);
  let priceRes = null as Awaited<ReturnType<typeof ingestPcktPricesForProducts>> | null;
  if (known.length > 0) {
    priceRes = await ingestPcktPricesForProducts(known, {
      onProgress: onIngestProgress,
      onBatchDone: (ids) => {
        for (const id of ids) pending?.ids.delete(id);
        savePending();
      },
    });
    next.stats.priceProducts += priceRes.updated + priceRes.unchanged + priceRes.fullFetched;
    // Failed ids go back to the head of the backlog for the next tick.
    const failed = priceRes.errors.map((e) => e.productId);
    for (const id of failed) pending.ids.add(id);
    if (failed.length > 0) next.priceBacklog = Array.from(new Set([...failed, ...next.priceBacklog])).slice(0, PRICE_BACKLOG_MAX);
    next.stats.stockZeroed += priceRes.stockZeroed;
    next.stats.errors += priceRes.errors.length;
  }
  let unknownIngested = 0;
  for (const id of unknown.slice(0, UNKNOWN_MAX_PER_TICK)) {
    const r = await ingestPcktProduct(id);
    if (r.ok) unknownIngested += 1;
  }
  next.priceCursor = cp.priceCursor;
  savePending(true);

  // 2. products (hourly)
  const productDue =
    !cp.lastProductPollAt || Date.now() - new Date(cp.lastProductPollAt).getTime() >= PRODUCT_POLL_SEC * 1000;
  let productLog: Record<string, unknown> | null = null;
  if (productDue) {
    const products = await readChangesSince("DATA_FEED_SOURCE_STOCKX_PRODUCT", cp.productCursor, { maxPages: 5 });
    const knownProducts = (await filterKnownKickdbProductIds(products.ids)).known.slice(0, PRODUCT_MAX_PER_TICK);
    let ok = 0;
    let failed = 0;
    await mapPool(knownProducts, pcktIngestConcurrency(), async (id) => {
      if (stopping) return;
      const r = await ingestPcktProduct(id);
      if (r.ok) ok += 1;
      else failed += 1;
      flushFeedIfDue();
    });
    next.stats.fullProducts += ok;
    next.stats.errors += failed;
    next.productCursor = products.newestCursor ?? cp.productCursor;
    next.lastProductPollAt = new Date().toISOString();
    productLog = { changed: products.ids.length, known: knownProducts.length, ok, failed, pages: products.pages };
  }

  // 3. periodic sweep (existence check), spread over ticks
  const today = new Date().toISOString().slice(0, 10);
  let sweepLog: Record<string, unknown> | null = null;
  const sweepDue = !cp.lastSweepAt || Date.now() - new Date(cp.lastSweepAt).getTime() >= SWEEP_EVERY_HOURS * 3_600_000;
  if (!cp.sweep && sweepDue && SWEEP_MAX_PRODUCTS > 0) {
    next.sweep = { date: today, done: 0 };
  }
  let sweepListFailed = false;
  if (next.sweep && sweepQueue.length === 0) {
    heartbeat("sweep-candidates", true);
    try {
      sweepQueue = await sweepCandidates(Math.max(0, SWEEP_MAX_PRODUCTS - next.sweep.done));
    } catch (error: any) {
      // Never fail the tick here: the price wave above is already ingested and its cursor
      // and backlog must be saved, otherwise the same wave is replayed forever.
      sweepListFailed = true;
      next.stats.errors += 1;
      sweepLog = { listFailed: String(error?.message ?? error).slice(0, 200) };
      console.warn("[WORKER][PCKT] sweep candidate list failed, retry next tick", sweepLog);
    }
  }
  if (next.sweep && !sweepListFailed) {
    const room = Math.min(sweepShare(next.priceBacklog.length, SWEEP_PER_TICK), SWEEP_MAX_PRODUCTS - next.sweep.done);
    const taken = room > 0 ? sweepQueue.splice(0, room) : [];
    const ids = await stillStale(taken);
    const res = ids.length > 0 ? await ingestPcktPricesForProducts(ids, { onProgress: onIngestProgress }) : null;
    if (res) {
      next.stats.sweepProducts += res.updated + res.unchanged + res.fullFetched;
      next.stats.stockZeroed += res.stockZeroed;
      next.stats.errors += res.errors.length;
    }
    const done = next.sweep.done + taken.length;
    // Finished when the pass list is empty, the cap is reached, or nothing could be
    // refreshed (every candidate failed) — otherwise the same ids would be retried forever.
    const allFailed = res != null && res.updated + res.unchanged + res.fullFetched === 0;
    const finished = sweepQueue.length === 0 || done >= SWEEP_MAX_PRODUCTS || allFailed;
    if (finished) sweepQueue = [];
    sweepLog = { candidates: ids.length, alreadyFresh: taken.length - ids.length, left: sweepQueue.length, done, updated: res?.updated ?? 0, unchanged: res?.unchanged ?? 0, fullFetched: res?.fullFetched ?? 0, absent: res?.absent.length ?? 0, errors: res?.errors.length ?? 0, finished };
    if (finished) {
      next.sweep = null;
      next.lastSweepDate = today;
      next.lastSweepAt = new Date().toISOString();
    } else {
      next.sweep = { ...next.sweep, done };
    }
  }

  flushFeedIfDue(true);
  next.creditsRemaining = client.getMetrics().creditsRemaining;
  next.lastOkAt = new Date().toISOString();
  heartbeat("idle", true);
  pending = null;
  console.info("[WORKER][PCKT] tick", {
    priceChanged: prices.ids.length,
    known: knownAll.length,
    ingested: known.length,
    skippedNewest,
    unknown: unknown.length,
    unknownIngested,
    pages: prices.pages,
    truncated: prices.truncated,
    updated: priceRes?.updated ?? 0,
    unchanged: priceRes?.unchanged ?? 0,
    backlog: next.priceBacklog.length,
    fullFetched: priceRes?.fullFetched ?? 0,
    absent: priceRes?.absent.length ?? 0,
    stockZeroed: priceRes?.stockZeroed ?? 0,
    errors: priceRes?.errors.length ?? 0,
    priceCursor: next.priceCursor,
    products: productLog,
    sweep: sweepLog,
    credits: next.creditsRemaining,
    requests: client.getMetrics().requests,
  });
  if (priceRes?.errors.length) console.warn("[WORKER][PCKT] errors sample", priceRes.errors.slice(0, 3));
  return next;
}

/** Once a day at most (dedupe key); notifyNtfy never throws, so it cannot stop the price updates. */
async function warnLowCredits(credits: number | null): Promise<void> {
  if (credits == null || credits >= CREDITS_ALERT_BELOW) return;
  await notifyNtfy({
    title: "Resell · crédits pckt bas",
    message: `Il reste ${Math.round(credits)} crédits pckt. À zéro, les prix StockX ne se mettent plus à jour : recharger.`,
    priority: "high",
    tags: ["warning"],
    dedupeKey: "pckt-credits-low",
  });
}

async function main(): Promise<void> {
  console.info("[WORKER][PCKT] starting", {
    source: stxDataSource(),
    market: PCKT_MARKET,
    pollSec: POLL_SEC,
    productPollSec: PRODUCT_POLL_SEC,
    sweepEveryHours: SWEEP_EVERY_HOURS,
    sweepMaxAgeHours: SWEEP_MAX_AGE_HOURS,
    sweepMaxProducts: SWEEP_MAX_PRODUCTS,
    checkpoint: CHECKPOINT_PATH,
  });
  if (stxDataSource() !== "pckt") {
    console.info("[WORKER][PCKT] STX_DATA_SOURCE != pckt — idle");
    while (!stopping) await sleep(60_000);
    return;
  }
  let cp = loadCheckpoint();
  while (!stopping) {
    const startedAt = Date.now();
    try {
      cp = await tick(cp);
      await warnLowCredits(cp.creditsRemaining);
    } catch (err) {
      cp.lastError = err instanceof Error ? err.message : String(err);
      cp.stats.errors += 1;
      console.error("[WORKER][PCKT] tick failed", cp.lastError);
      if (err instanceof PcktCreditsExhaustedError) {
        console.error(`[WORKER][PCKT] credits exhausted — pausing ${CREDITS_PAUSE_MIN} min`);
        saveCheckpoint(cp);
        await warnLowCredits(0);
        await sleep(CREDITS_PAUSE_MIN * 60_000);
        continue;
      }
    }
    saveCheckpoint(cp);
    const elapsed = Date.now() - startedAt;
    await sleep(Math.max(1_000, POLL_SEC * 1000 - elapsed));
  }
  saveCheckpoint(cp);
}

main().catch((err) => {
  console.error("[WORKER][PCKT] fatal", err);
  process.exitCode = 1;
});
