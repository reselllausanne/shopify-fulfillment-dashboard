#!/usr/bin/env npx tsx
/**
 * GOAT asks next to StockX (pckt/goatPrices.ts, pckt/goatLane.ts). Every GOAT_POLL_SEC:
 *
 *   1. links: the GOAT product of the models we sold lately, then of the whole catalogue, page by page
 *      (GOAT_LINK_PER_HOUR, so the prices they change reach the database little by little);
 *   2. asks: new links, then every size on sale from GOAT once a day when the lists are complete, the rest every
 *      third day;
 *   3. live: once a day, GOAT itself for the models we really sell (GOAT_LIVE_PER_DAY);
 *   4. a product whose GOAT asks moved is repriced at the next tick. StockX moves are applied by
 *      worker-pckt-changes, which knows the GOAT offers too.
 *
 * Stops itself under GOAT_MIN_CREDITS: StockX comes first. An ask not read for 36 h is no offer any more.
 * GOAT_OFFERS=0 takes GOAT out of every price. Checkpoint: .data/goat-prices.json.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { prisma } from "../../app/lib/prisma";
import { flushStxRefreshMarketplaceFeedPush } from "../../galaxus/ops/stxRefreshFeedPush";
import { pcktClient, PcktCreditsExhaustedError } from "../../pckt/client";
import { stxDataSource } from "../../pckt/config";
import { goatOffersOn } from "../../pckt/goatLane";
import type { StyleProduct } from "../../pckt/goatLink";
import { isMissingTable, linkGoatProducts, refreshGoatAsks, refreshGoatLive, type LinkedProduct } from "../../pckt/goatPrices";
import { lastListsReady, readAgainBefore } from "../../pckt/goatSchedule";
import { ingestPcktPricesForProducts, mapPool } from "../../pckt/ingest";

const num = (v: string | undefined, d: number, min = 0) => (Number.isFinite(Number(v ?? NaN)) ? Math.max(min, Number(v)) : d);
const POLL_SEC = num(process.env.GOAT_POLL_SEC, 180, 30);
const LINK_PER_HOUR = num(process.env.GOAT_LINK_PER_HOUR, 10_000, 100);
const ASKS_PER_TICK = num(process.env.GOAT_ASKS_PER_TICK, 2_000, 20);
const LIVE_PER_DAY = num(process.env.GOAT_LIVE_PER_DAY, 600);
const MIN_CREDITS = num(process.env.GOAT_MIN_CREDITS, 40_000);
const RELINK_DAYS = num(process.env.GOAT_RELINK_DAYS, 21, 1);
const CHECKPOINT_PATH = resolve(process.cwd(), process.env.GOAT_CHECKPOINT_PATH ?? ".data/goat-prices.json");

type Checkpoint = {
  /** Last KickDBProduct.id looked at in the running pass over the catalogue; null: next pass starts at `nextPassAt`. */
  linkCursor: string | null;
  nextPassAt: string | null;
  soldLinkedDay: string | null;
  /** The list day (06:00 UTC) whose reads are finished. */
  dailyDone: string | null;
  idleDone: string | null;
  liveDone: string | null;
  /**
   * Products whose asks have moved, repriced at the next tick and not at once: a StockX read that started before the new
   * asks were stored knows nothing of them, and would write over the GOAT price (15 sizes of 2,736 on 2026-12-28).
   */
  moved: string[];
  lastOkAt: string | null;
  lastError: string | null;
  creditsRemaining: number | null;
  stats: { linked: number; notFound: number; other: number; asksRead: number; live: number; repriced: number };
};

function load(): Checkpoint {
  const base: Checkpoint = {
    linkCursor: "", nextPassAt: null, soldLinkedDay: null, dailyDone: null, idleDone: null, liveDone: null, moved: [], lastOkAt: null, lastError: null, creditsRemaining: null,
    stats: { linked: 0, notFound: 0, other: 0, asksRead: 0, live: 0, repriced: 0 },
  };
  try {
    const saved = JSON.parse(readFileSync(CHECKPOINT_PATH, "utf8")) as Partial<Checkpoint>;
    return { ...base, ...saved, stats: { ...base.stats, ...(saved.stats ?? {}) } };
  } catch {
    return base;
  }
}
function save(cp: Checkpoint): void {
  mkdirSync(dirname(CHECKPOINT_PATH), { recursive: true });
  const tmp = `${CHECKPOINT_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cp, null, 2));
  renameSync(tmp, CHECKPOINT_PATH);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });

/** A UTC moment as the naive timestamp our columns hold. */
const naive = (d: Date) => d.toISOString().replace("Z", "");
/** Never linked, not found long ago, or its style id has changed since. */
const TO_LINK = `(l."kickdbProductId" IS NULL OR l."styleId" IS DISTINCT FROM p."styleId" OR (l."status" <> 'LINKED' AND l."checkedAt" < (NOW() AT TIME ZONE 'UTC') - (${Math.round(RELINK_DAYS)} * INTERVAL '1 day')))`;
const PRODUCT = `p."kickdbProductId", p."styleId", p."name", p."brand", p."gender"`;

/** The models sold in the last 90 days that have no link yet. */
async function soldToLink(): Promise<StyleProduct[]> {
  return prisma.$queryRawUnsafe<StyleProduct[]>(
    `SELECT DISTINCT ${PRODUCT} FROM (SELECT DISTINCT "gtin" FROM "OrderBookUnit" WHERE "orderedAt" > (NOW() AT TIME ZONE 'UTC') - INTERVAL '90 days' AND "gtin" IS NOT NULL) g
     JOIN "KickDBVariant" kv ON kv."gtin" = g."gtin" JOIN "KickDBProduct" p ON p."id" = kv."productId" LEFT JOIN "GoatProductLink" l ON l."kickdbProductId" = p."kickdbProductId"
     WHERE p."notFound" = false AND p."styleId" IS NOT NULL AND ${TO_LINK}`
  );
}

/** One page of the catalogue, by primary key. `last` null: the end is reached. */
async function catalogueToLink(cursor: string, limit: number): Promise<{ products: StyleProduct[]; last: string | null }> {
  const rows = await prisma.$queryRawUnsafe<Array<StyleProduct & { id: string; wanted: boolean }>>(
    `SELECT p."id", ${PRODUCT}, (p."notFound" = false AND p."styleId" IS NOT NULL AND ${TO_LINK}) AS wanted
     FROM (SELECT * FROM (SELECT "id", "kickdbProductId", "styleId", "name", "brand", "gender", "notFound" FROM "KickDBProduct" WHERE "id" > $1 ORDER BY "id" LIMIT $2::int) q) p
     LEFT JOIN "GoatProductLink" l ON l."kickdbProductId" = p."kickdbProductId" ORDER BY p."id"`,
    cursor,
    limit
  );
  return { products: rows.filter((r) => r.wanted), last: rows.length < limit ? null : rows[rows.length - 1]!.id };
}

const LINKED = `SELECT "kickdbProductId" AS id, "goatId", "asks", "inUse" FROM "GoatProductLink"`;
const neverRead = (limit: number) => prisma.$queryRawUnsafe<LinkedProduct[]>(`${LINKED} WHERE "status" = 'LINKED' AND "asksAt" IS NULL LIMIT $1::int`, limit);
const readBefore = (before: Date, inUse: boolean, limit: number) =>
  prisma.$queryRawUnsafe<LinkedProduct[]>(`${LINKED} WHERE "status" = 'LINKED' AND "asksAt" < $1::timestamp ${inUse ? `AND "inUse" IS NOT NULL` : ""} ORDER BY "asksAt" LIMIT $2::int`, naive(before), limit);

/** The linked models sold in the last 60 days, those on sale from GOAT first. */
const soldLinked = (limit: number) =>
  prisma.$queryRawUnsafe<LinkedProduct[]>(
    `SELECT l."kickdbProductId" AS id, l."goatId", l."asks", l."inUse" FROM "GoatProductLink" l WHERE l."status" = 'LINKED' AND l."asks" IS NOT NULL AND l."kickdbProductId" IN (
       SELECT p."kickdbProductId" FROM (SELECT DISTINCT "gtin" FROM "OrderBookUnit" WHERE "orderedAt" > (NOW() AT TIME ZONE 'UTC') - INTERVAL '60 days' AND "gtin" IS NOT NULL) g
       JOIN "KickDBVariant" kv ON kv."gtin" = g."gtin" JOIN "KickDBProduct" p ON p."id" = kv."productId")
     ORDER BY (l."inUse" IS NULL) LIMIT $1::int`,
    limit
  );

/** The products noted by earlier ticks. What a stop leaves over is kept for the next start. */
async function repriceMoved(cp: Checkpoint): Promise<number> {
  const before = cp.stats.repriced;
  while (cp.moved.length && !stopping) {
    const ids = cp.moved.slice(0, 200);
    const r = await ingestPcktPricesForProducts(ids);
    cp.stats.repriced += r.updated + r.fullFetched;
    if (r.errors.length) console.warn("[WORKER][GOAT] repricing errors", r.errors.length, r.errors[0]);
    // After each part: a restart in the middle of the first tick (2026-12-28) left 800 sizes out of the Galaxus file.
    flushStxRefreshMarketplaceFeedPush();
    cp.moved = cp.moved.slice(ids.length);
    save(cp);
  }
  return cp.stats.repriced - before;
}

function noteMoved(ids: string[], cp: Checkpoint): void {
  if (!ids.length) return;
  cp.moved = [...new Set([...cp.moved, ...ids])];
  save(cp);
}

async function readAsks(products: LinkedProduct[], cp: Checkpoint): Promise<{ read: number; failed: number; moved: number }> {
  const parts: LinkedProduct[][] = [];
  for (let i = 0; i < products.length; i += 20) parts.push(products.slice(i, i + 20));
  let read = 0;
  let failed = 0;
  let moved = 0;
  await mapPool(parts, 3, async (part) => {
    if (stopping) return;
    try {
      const r = await refreshGoatAsks(part);
      read += r.read;
      failed += r.failed.length;
      moved += r.reprice.length;
      noteMoved(r.reprice, cp);
    } catch (err) {
      if (err instanceof PcktCreditsExhaustedError) throw err;
      failed += part.length;
      console.warn("[WORKER][GOAT] list read failed", err instanceof Error ? err.message.slice(0, 200) : err);
    }
  });
  cp.stats.asksRead += read;
  return { read, failed, moved };
}

async function link(products: StyleProduct[], cp: Checkpoint): Promise<void> {
  for (let i = 0; i < products.length && !stopping; i += 500) {
    const r = await linkGoatProducts(products.slice(i, i + 500));
    cp.stats.linked += r.linked;
    cp.stats.notFound += r.notFound;
    cp.stats.other += r.other;
  }
}

async function tick(cp: Checkpoint): Promise<void> {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const ready = lastListsReady(now).toISOString();
  const log: Record<string, unknown> = {};

  // 0. what the last tick saw move
  if (cp.moved.length) log.repriced = await repriceMoved(cp);

  // 1. links
  if (cp.soldLinkedDay !== today) {
    const sold = await soldToLink();
    await link(sold, cp);
    log.soldLinked = sold.length;
    if (!stopping) cp.soldLinkedDay = today;
  }
  if (cp.linkCursor === null && cp.nextPassAt && now.toISOString() >= cp.nextPassAt) cp.linkCursor = "";
  if (cp.linkCursor !== null && !stopping) {
    const page = await catalogueToLink(cp.linkCursor, Math.ceil((LINK_PER_HOUR * POLL_SEC) / 3600));
    await link(page.products, cp);
    log.catalogue = page.products.length;
    if (!stopping) {
      cp.linkCursor = page.last;
      if (page.last === null) cp.nextPassAt = new Date(now.getTime() + 86_400_000).toISOString();
    }
  }

  // 2. asks
  log.newLinks = await readAsks(await neverRead(ASKS_PER_TICK), cp);
  if (cp.dailyDone !== ready && !stopping) {
    const due = await readBefore(readAgainBefore(now, true), true, ASKS_PER_TICK);
    const r = await readAsks(due, cp);
    log.daily = r;
    // Everything failed: the list is down, try again at the next tick; else the few left wait for tomorrow.
    if (due.length < ASKS_PER_TICK && r.failed < Math.max(1, due.length) && !stopping) cp.dailyDone = ready;
  } else if (cp.idleDone !== ready && !stopping) {
    const due = await readBefore(readAgainBefore(now, false), false, ASKS_PER_TICK);
    const r = await readAsks(due, cp);
    log.idle = r;
    if (due.length < ASKS_PER_TICK && r.failed < Math.max(1, due.length) && !stopping) cp.idleDone = ready;
  }

  // 3. live, once the lists of the day are in
  if (cp.dailyDone === ready && cp.liveDone !== ready && LIVE_PER_DAY > 0 && !stopping) {
    const products = await soldLinked(LIVE_PER_DAY);
    const moved: string[] = [];
    let ok = 0;
    await mapPool(products, 3, async (p) => {
      if (stopping) return;
      try {
        if ((await refreshGoatLive(p)).reprice) moved.push(p.id);
        ok += 1;
      } catch (err) {
        if (err instanceof PcktCreditsExhaustedError) throw err;
      }
    });
    cp.stats.live += ok;
    log.live = { asked: products.length, ok, moved: moved.length };
    noteMoved(moved, cp);
    if (!stopping) cp.liveDone = ready;
  }

  cp.creditsRemaining = pcktClient().getMetrics().creditsRemaining ?? cp.creditsRemaining;
  console.info("[WORKER][GOAT] tick", { ...log, stats: cp.stats, credits: cp.creditsRemaining, cursor: cp.linkCursor });
}

async function main(): Promise<void> {
  console.info("[WORKER][GOAT] starting", { pollSec: POLL_SEC, linkPerHour: LINK_PER_HOUR, livePerDay: LIVE_PER_DAY, minCredits: MIN_CREDITS, on: goatOffersOn() });
  if (stxDataSource() !== "pckt" || !goatOffersOn()) {
    console.info("[WORKER][GOAT] off (STX_DATA_SOURCE != pckt or GOAT_OFFERS=0): idle");
    while (!stopping) await sleep(5_000);
    return;
  }
  const cp = load();
  while (!stopping) {
    const startedAt = Date.now();
    let pauseMs = POLL_SEC * 1000;
    try {
      const credits = pcktClient().getMetrics().creditsRemaining;
      if (credits !== null && credits < MIN_CREDITS) {
        console.warn("[WORKER][GOAT] low credits, GOAT waits so StockX goes on", { credits, min: MIN_CREDITS });
        cp.lastError = `low credits (${credits})`;
        pauseMs = 3_600_000;
        // One cheap call: the only way to see that the month's credits are back.
        await pcktClient().get("/v1/catalog/goat/prices", { ids: "1", market: "HK" }).catch(() => undefined);
      } else {
        await tick(cp);
        cp.lastOkAt = new Date().toISOString();
        cp.lastError = null;
      }
    } catch (err) {
      cp.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      console.error("[WORKER][GOAT] tick failed", isMissingTable(err) ? "table GoatProductLink absent: run the migration" : cp.lastError);
      pauseMs = err instanceof PcktCreditsExhaustedError ? 1_800_000 : 300_000;
    }
    save(cp);
    // One minute at least: the StockX reads that started before the asks were stored are written by then (see `moved`).
    for (const until = Math.max(startedAt + pauseMs, Date.now() + 60_000); !stopping && Date.now() < until; ) await sleep(Math.min(2_000, Math.max(50, until - Date.now())));
  }
  save(cp);
}

main()
  .catch((err) => {
    console.error("[WORKER][GOAT] fatal", err);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
