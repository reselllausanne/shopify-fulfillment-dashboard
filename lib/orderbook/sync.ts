import { prisma } from "@/app/lib/prisma";
import { applyObservations, repairBook, type ApplyResult, type BookDb } from "./book";
import { feedDecathlon } from "./feeders/decathlon";
import { feedGalaxus } from "./feeders/galaxus";
import { feedShopify } from "./feeders/shopify";
import type { FeederResult } from "./feeders/common";
import { invalidateShippingBoard } from "@/lib/warehouse/boardCache";
import { withCatalogImages } from "./images";
import type { UnitObservation } from "./types";

/**
 * One pass: each channel is read and written into the book. A channel that cannot be read leaves its units
 * exactly as they were and is named in the warnings; the others still land.
 */

export type ChannelOutcome = ({ ok: true } & ApplyResult) | { ok: false; error: string };
export type SyncReport = { at: string; ms: number; forced: boolean; channels: Record<string, ChannelOutcome>; repaired?: { events: number; codes: number }; warnings: string[] };

/** The shop is asked at most this often from the background (its API budget goes to prices first). */
const SHOPIFY_MIN_INTERVAL_MS = Math.max(Number(process.env.ORDERBOOK_SHOPIFY_MIN_INTERVAL_MS ?? 5 * 60_000) || 0, 60_000);

const FEEDERS: Array<{ name: string; label: string; run: (db: BookDb, now: number) => Promise<FeederResult>; paced: boolean }> = [
  { name: "shopify", label: "Shopify", run: feedShopify, paced: true },
  { name: "galaxus", label: "Galaxus", run: feedGalaxus, paced: false },
  { name: "decathlon", label: "Decathlon", run: feedDecathlon, paced: false },
];

let inFlight: Promise<SyncReport> | null = null;
let lastReport: SyncReport | null = null;
let lastShopifyAt = 0;

export function getLastSyncReport(): SyncReport | null {
  return lastReport;
}

/** Two callers at once (a screen and the worker) share one pass. */
export function syncOrderBook(opts: { force?: boolean; db?: BookDb } = {}): Promise<SyncReport> {
  if (inFlight) return inFlight;
  inFlight = run(opts).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function run(opts: { force?: boolean; db?: BookDb }): Promise<SyncReport> {
  const db = opts.db ?? prisma;
  const started = Date.now();
  const report: SyncReport = { at: new Date(started).toISOString(), ms: 0, forced: Boolean(opts.force), channels: {}, warnings: [] };
  type Outcome = { f: (typeof FEEDERS)[number] } & ({ skipped: true } | { skipped: false; result: FeederResult } | { skipped: false; error: string });
  const results: Outcome[] = await Promise.all(
    FEEDERS.map(async (f): Promise<Outcome> => {
      if (f.paced && !opts.force && started - lastShopifyAt < SHOPIFY_MIN_INTERVAL_MS) return { f, skipped: true };
      try {
        const r = await f.run(db, started);
        if (f.paced) lastShopifyAt = started;
        // A line the channel gives no photo for takes the catalogue's (Decathlon never gives one).
        return { f, skipped: false, result: { ...r, observations: await withCatalogImages(db, r.observations) } };
      } catch (err) {
        return { f, skipped: false, error: (err as Error)?.message ?? String(err) };
      }
    })
  );
  for (const r of results) {
    if (r.skipped) continue;
    if ("error" in r) {
      console.warn(`[orderbook] ${r.f.name}: ${r.error}`);
      report.channels[r.f.name] = { ok: false, error: r.error };
      report.warnings.push(`${r.f.label} : commandes illisibles pour le moment, le carnet garde leur dernier état connu.`);
      continue;
    }
    report.warnings.push(...r.result.warnings);
    try {
      report.channels[r.f.name] = { ok: true, ...(await applyObservations(db, r.result.observations, new Date())) };
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[orderbook] write ${r.f.name}: ${message}`);
      report.channels[r.f.name] = { ok: false, error: message };
      report.warnings.push(`${r.f.label} : le carnet n'a pas pu être écrit, la prochaine lecture reprendra.`);
    }
  }
  try {
    const repaired = await repairBook(db);
    if (repaired.events || repaired.codes) report.repaired = repaired;
  } catch (err) {
    console.warn(`[orderbook] repair: ${(err as Error)?.message ?? err}`);
  }
  report.ms = Date.now() - started;
  lastReport = report;
  // New, changed or closed orders: every station reads the board again.
  invalidateShippingBoard();
  return report;
}

/** The same reading without the book: what the screen shows when the tables are not installed yet. */
export async function observeAll(db: BookDb = prisma): Promise<{ observations: UnitObservation[]; warnings: string[] }> {
  const warnings: string[] = [];
  const parts = await Promise.all(
    FEEDERS.map((f) =>
      f.run(db, Date.now()).catch((err) => {
        console.warn(`[orderbook] ${f.name}: ${(err as Error)?.message ?? err}`);
        warnings.push(`${f.label} : commandes illisibles pour le moment, elles manquent dans la liste.`);
        return { observations: [], warnings: [] } as FeederResult;
      })
    )
  );
  return { observations: await withCatalogImages(db, parts.flatMap((p) => p.observations)), warnings: [...warnings, ...parts.flatMap((p) => p.warnings)] };
}
