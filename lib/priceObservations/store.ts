import type { Prisma, PrismaClient } from "@prisma/client";
import { latestPerSource, normalizeGtin, toView, type ObservationRow, type PriceObservationView, type SourceKind } from "./normalize";

/**
 * Price observations in the database. Every caller passes its client (the route its singleton, a script its own),
 * so nothing here opens a connection by itself.
 */

export type PriceDb = Pick<PrismaClient, "priceObservation">;

/** The table is not there yet (migration 20261211002000_price_observations not applied on this database). */
export function isMissingTableError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return e?.code === "P2021" || /PriceObservation.*does not exist|relation "PriceObservation" does not exist/i.test(String(e?.message ?? ""));
}

export const MISSING_TABLE_MESSAGE = "La table des relevés de prix n'existe pas encore sur cette base (migration 20261211002000_price_observations à appliquer).";

function toCreate(r: ObservationRow): Prisma.PriceObservationCreateManyInput {
  return {
    gtin: r.gtin,
    sku: r.sku,
    size: r.size,
    title: r.title,
    sourceKind: r.sourceKind,
    sourceName: r.sourceName,
    url: r.url,
    price: r.price,
    currency: r.currency,
    inStock: r.inStock,
    observedAt: r.observedAt,
    observedBy: r.observedBy,
    notes: r.notes,
    // A nullable JSON column takes no plain null: leave it out.
    ...(r.details === null ? {} : { details: r.details as Prisma.InputJsonValue }),
  };
}

/** Writes the rows in one statement (all or nothing). Returns how many were written. */
export async function recordPriceObservations(db: PriceDb, rows: ObservationRow[]): Promise<number> {
  if (!rows.length) return 0;
  const res = await db.priceObservation.createMany({ data: rows.map(toCreate) });
  return res.count;
}

export async function createPriceObservation(db: PriceDb, row: ObservationRow): Promise<PriceObservationView> {
  const created = await db.priceObservation.create({ data: toCreate(row) });
  return toView(created);
}

export type ListFilter = { gtin?: string | null; sourceKind?: SourceKind | null; since?: Date | null; limit?: number };

/**
 * Newest first. A barcode or a source kind is required: the read then stays on an index, (gtin, observedAt) or
 * (sourceKind, observedAt), instead of sorting the whole table.
 */
export async function listPriceObservations(db: PriceDb, f: ListFilter): Promise<PriceObservationView[]> {
  if (!f.gtin && !f.sourceKind) throw new Error("listPriceObservations: a gtin or a sourceKind is required");
  const where: Prisma.PriceObservationWhereInput = {};
  if (f.gtin) where.gtin = f.gtin;
  if (f.sourceKind) where.sourceKind = f.sourceKind;
  if (f.since) where.observedAt = { gte: f.since };
  const rows = await db.priceObservation.findMany({ where, orderBy: { observedAt: "desc" }, take: Math.min(Math.max(f.limit ?? 100, 1), 300) });
  return rows.map(toView);
}

/** "Historique des prix": the latest priced sighting of each source for one barcode, over a year, cheapest first. */
export async function priceHistory(db: PriceDb, gtinRaw: string, opts: { now?: Date; limit?: number } = {}): Promise<PriceObservationView[]> {
  const gtin = normalizeGtin(gtinRaw);
  if (!gtin) return [];
  const since = new Date((opts.now ?? new Date()).getTime() - 366 * 86_400_000);
  const rows = await db.priceObservation.findMany({
    where: { gtin, price: { not: null }, observedAt: { gte: since } },
    orderBy: { observedAt: "desc" },
    take: 1000,
  });
  return latestPerSource(rows.map(toView), opts.limit ?? 30);
}

/** A store capture typed by mistake can be taken back the same day; nothing else is ever deleted. */
export async function deleteStoreCapture(db: PriceDb, id: string, now = new Date()): Promise<boolean> {
  const res = await db.priceObservation.deleteMany({ where: { id, sourceKind: "store_manual", createdAt: { gte: new Date(now.getTime() - 86_400_000) } } });
  return res.count > 0;
}
