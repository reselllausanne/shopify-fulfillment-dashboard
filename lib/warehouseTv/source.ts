import { prisma } from "@/app/lib/prisma";
import { bookTablesExist, lastSeenAt, listOpenUnits } from "@/lib/orderbook/book";
import { LEFT_STATES, OPEN_STATES } from "@/lib/orderbook/types";
import { DEFAULT_SAV_POLICY } from "@/lib/sav/rules";
import { isWarehouseModuleEnabled } from "@/lib/warehouse/config";
import { getWarehouseDb } from "@/lib/warehouse/db";
import { departureSummary } from "@/lib/departure";
import { listActiveAllocations, listSaleCandidates, type SaleAllocationView } from "@/lib/warehouse/sales";
import { buildShippingRows, withDepositSaleFacts, type ShippingCandidate } from "@/lib/warehouse/shipping";
import { buildTvBoard, type TvBoard, type TvGroup, type TvRow, type TvShipped } from "@/lib/warehouse/tvBoard";
import { linesFromUnits } from "@/lib/warehouseShipping/source";

/**
 * The wall screen of the warehouse, read from the order book and the labelled stock.
 *
 * Read only, and it never asks a channel: unlike the shipping screen it does not refresh the book when it is
 * old (a screen left on all day must not spend the channels' call budget). It says when the book was last
 * read instead, and the screen shows it.
 */

export const TV_GROUPS: TvGroup[] = [
  { code: "SHOPIFY", label: "Shopify" },
  { code: "GALAXUS", label: "Galaxus" },
];

/** Galaxus direct and Galaxus warehouse are one door on the wall; any other channel keeps its own name. */
export function tvGroupOf(channel: string): string {
  if (channel.startsWith("GALAXUS")) return "GALAXUS";
  if (channel === "SHOPIFY") return "SHOPIFY";
  return channel.charAt(0) + channel.slice(1).toLowerCase();
}

/** NER ships its own Galaxus lines (SKU NER_…), except a pair NER left on our shelf (shipping board: PICK). */
export function isPartnerShipped(u: { channel: string; sku: string | null }): boolean {
  return u.channel.startsWith("GALAXUS") && /^NER_/i.test(String(u.sku ?? "").trim());
}

export type TvAnswer = TvBoard & {
  /** When a channel reading last wrote the book; null when it is empty. */
  dataAt: string | null;
  warnings: string[];
};

/** How far back the units that left are read: yesterday in full, whatever the hour and the clock change. */
const SHIPPED_WINDOW_MS = 50 * 3_600_000;

export async function readTvBoard(now: Date = new Date()): Promise<TvAnswer | null> {
  if (!(await bookTablesExist(prisma).catch(() => false))) return null;
  const warnings: string[] = [];

  const units = await listOpenUnits(prisma);
  const states = new Map(units.map((u) => [`${u.channel}:${u.lineRef}:${u.unitIndex}`, u.state]));
  const lines = linesFromUnits(units);

  // The labelled stock: which unit has a pair on a shelf. Without the module the book alone still answers.
  let candidates: ShippingCandidate[] = [];
  let allocations: SaleAllocationView[] = [];
  if (isWarehouseModuleEnabled()) {
    try {
      const gtins = [...new Set(lines.map((l) => l.gtin).filter((g): g is string => Boolean(g)))];
      const db = await getWarehouseDb();
      const [found, active] = await Promise.all([listSaleCandidates(db, gtins, { allowStorageOnly: true }), listActiveAllocations(db)]);
      [candidates, allocations] = [await withDepositSaleFacts(db, found), active];
    } catch {
      warnings.push("Stock étiqueté illisible.");
    }
  }
  const rows: TvRow[] = buildShippingRows(lines, candidates, allocations, now.getTime())
    // A NER line stays off the wall unless its pair is here (NER's own pair on our shelf, or one reserved for it).
    .filter((r) => r.step === "PICK" || !isPartnerShipped(r))
    .map((r) => ({ ...r, state: states.get(r.key) ?? null }));

  // Left = the first time a unit still to prepare is seen labelled, handed over or confirmed. A unit the book
  // met already gone (no state before) is history being loaded, not a parcel of today.
  const events = await prisma.orderBookEvent.findMany({
    where: { kind: "STATE", at: { gte: new Date(now.getTime() - SHIPPED_WINDOW_MS) }, toState: { in: [...LEFT_STATES] }, fromState: { in: [...OPEN_STATES] } },
    select: { unitId: true, at: true, fromState: true, unit: { select: { channel: true, sku: true } } },
    orderBy: { at: "asc" },
  });
  const shipped: TvShipped[] = events.filter((e) => !isPartnerShipped(e.unit) || e.fromState === "PICKED" || e.fromState === "PACKED").map((e) => ({ unitKey: e.unitId, channel: e.unit.channel, at: e.at.toISOString() }));

  const board = buildTvBoard({
    rows,
    shipped,
    groups: TV_GROUPS,
    groupOf: tvGroupOf,
    policy: { lateAfterBusinessDays: DEFAULT_SAV_POLICY.lateAfterBusinessDays, lateAfterBusinessDaysExpress: DEFAULT_SAV_POLICY.lateAfterBusinessDaysExpress },
    now: now.getTime(),
  });
  // The door's figures are a bonus on the wall: unreadable, the tile just stays empty.
  const [seen, departure] = await Promise.all([lastSeenAt(prisma), departureSummary(now).catch(() => undefined)]);
  return { ...board, departure, dataAt: seen ? seen.toISOString() : null, warnings };
}

const CACHE_MS = 10_000;
let cache: { at: number; answer: Promise<TvAnswer | null> } | null = null;

/** Several screens and tabs share one reading every ten seconds. */
export function readTvBoardCached(): Promise<TvAnswer | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.answer;
  const answer = readTvBoard();
  cache = { at: Date.now(), answer };
  answer.catch(() => cache?.answer === answer && (cache = null));
  return answer;
}
