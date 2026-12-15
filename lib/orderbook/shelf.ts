import { Prisma } from "@prisma/client";
import { isSellablePair } from "@/lib/warehouse/pairChoice";
import type { GoneSale, Shelf, ShelfPair } from "./allocation";
import type { BookDb, BookUnit } from "./book";
import { supplyFromLink } from "./feeders/common";
import { gtinCodeKey } from "./rules";
import { LEFT_STATES } from "./types";

/**
 * What the warehouse counts on its shelves for the barcodes of the units still to serve. Read-only.
 *
 * null when the warehouse tables are not installed on this database (or cannot be read): the book then leaves
 * stock questions alone, exactly as before.
 */

const DAY = 86_400_000;
const CHUNK = 1000;

type PairRow = {
  unitId: string;
  gtin: string;
  receivedAt: Date | null;
  heldChannel: string | null;
  heldLine: string | null;
  ownerKind: string;
  qcState: string;
  saleState: string;
  partnerActive: boolean | null;
  agreementActive: boolean;
  validatedPrice: number | null;
};
type LeftUnit = Pick<BookUnit, "id" | "channel" | "lineRef" | "unitIndex" | "gtin" | "orderedAt">;
type Link = { stockxStatus: string | null; matchType: string | null; stockxOrderNumber: string | null; localStockLotId?: string | null };

const fromOwnStock = (l: Link) => supplyFromLink({ ...l, tracking: null, eta: null }).stage === "IN_STOCK";

async function warehouseInstalled(db: BookDb): Promise<boolean> {
  const rows = await db.$queryRaw<{ ok: string | null }[]>`SELECT to_regclass('"WarehouseUnit"')::text AS ok`;
  return Boolean(rows[0]?.ok);
}

/**
 * Pairs counted present for these barcodes: free ones that may serve an order, and reserved ones with their line.
 * « May serve an order » is the shared rule (lib/warehouse/pairChoice): controlled, not blocked, and for a depositor
 * an active partner, an ACTIVE agreement and a price; no per-pair sale right.
 */
async function loadPairs(db: BookDb, keys: string[]): Promise<ShelfPair[]> {
  const seen = new Set<string>();
  const out: ShelfPair[] = [];
  for (let i = 0; i < keys.length; i += CHUNK) {
    const rows = await db.$queryRaw<PairRow[]>(Prisma.sql`
      SELECT u."id" AS "unitId", a."value" AS "gtin", u."receivedAt", x."channel" AS "heldChannel", x."lineRef" AS "heldLine",
             u."ownerKind", u."qcState", u."saleState", p."active" AS "partnerActive",
             EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" ag WHERE ag."partnerId" = u."ownerPartnerId" AND ag."status" = 'ACTIVE') AS "agreementActive",
             (SELECT min(pr."publicPrice")::float8 FROM "WarehouseUnitPrice" pr
               WHERE pr."unitId" = u."id" AND pr."itemId" = u."itemId" AND pr."status" = 'VALIDATED'
                 AND pr."publicPrice" > 0 AND pr."currency" = 'CHF') AS "validatedPrice"
      FROM "WarehouseItemAlias" a
      JOIN "WarehouseItem" i ON i."id" = a."itemId" AND i."status" <> 'MERGED'
      JOIN "WarehouseUnit" u ON u."itemId" = i."id" AND u."presence" = 'PRESENT'
      LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
      LEFT JOIN "WarehouseSaleAllocation" x ON x."unitId" = u."id" AND x."status" = 'ACTIVE'
      WHERE a."namespace" = 'GTIN' AND ltrim(a."value", '0') IN (${Prisma.join(keys.slice(i, i + CHUNK))})
        AND (x."id" IS NOT NULL OR (u."qcState" = 'PASSED' AND u."saleState" <> 'BLOCKED'))
      ORDER BY u."receivedAt", u."id"`);
    for (const r of rows) {
      if (seen.has(r.unitId)) continue;
      const held = Boolean(r.heldChannel);
      const sellable = isSellablePair({
        unitId: r.unitId,
        gtin: r.gtin,
        ownerKind: r.ownerKind,
        presence: "PRESENT",
        qcState: r.qcState,
        saleState: r.saleState,
        partnerActive: r.partnerActive === true,
        agreementActive: r.agreementActive === true,
        validatedPrice: r.validatedPrice == null ? null : Number(r.validatedPrice),
        receivedAt: r.receivedAt,
      });
      // A reserved pair serves its line whatever its owner says now; a free one must be sellable.
      if (!held && !sellable) continue;
      seen.add(r.unitId);
      out.push({
        unitId: r.unitId,
        gtin: r.gtin,
        receivedAt: r.receivedAt,
        heldBy: held ? `${String(r.heldChannel).toUpperCase()}:${r.heldLine ?? ""}` : null,
        ownerKind: r.ownerKind,
        priceChf: r.validatedPrice == null ? null : Number(r.validatedPrice),
      });
    }
  }
  return out;
}

async function loadKnown(db: BookDb, keys: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < keys.length; i += CHUNK) {
    const rows = await db.$queryRaw<{ key: string }[]>(Prisma.sql`
      SELECT DISTINCT ltrim(a."value", '0') AS "key" FROM "WarehouseItemAlias" a
      WHERE a."namespace" = 'GTIN' AND ltrim(a."value", '0') IN (${Prisma.join(keys.slice(i, i + CHUNK))})`);
    for (const r of rows) out.add(r.key);
  }
  return out;
}

/** Pure: of the units of a line that left from our stock, those beyond the pairs recorded out are gone unrecorded. */
export function goneSales(left: LeftUnit[], ownStock: (u: LeftUnit) => boolean, recordedOut: Map<string, number>): GoneSale[] {
  const byLine = new Map<string, LeftUnit[]>();
  for (const u of left) {
    if (!u.gtin || !ownStock(u)) continue;
    const key = `${u.channel}:${u.lineRef}`;
    byLine.set(key, [...(byLine.get(key) ?? []), u]);
  }
  const out: GoneSale[] = [];
  for (const [line, units] of byLine) {
    const recorded = recordedOut.get(line) ?? 0;
    for (const u of units.sort((a, b) => a.unitIndex - b.unitIndex).slice(recorded)) out.push({ gtin: String(u.gtin), orderedAt: u.orderedAt });
  }
  return out;
}

/**
 * Units of these barcodes that left since the oldest free pair was received, sold from our own stock (the
 * channel's purchase link says so, or the book saw them "in stock"), whose pair the warehouse never recorded out.
 */
async function loadGone(db: BookDb, keys: string[], since: Date): Promise<GoneSale[]> {
  if (!keys.length) return [];
  const ids = new Set<string>();
  for (let i = 0; i < keys.length; i += CHUNK) {
    const codes = await db.orderBookCode.findMany({ where: { kind: "GTIN", code: { in: keys.slice(i, i + CHUNK) } }, select: { unitId: true } });
    for (const c of codes) ids.add(c.unitId);
  }
  if (!ids.size) return [];
  const left: LeftUnit[] = [];
  const all = [...ids];
  for (let i = 0; i < all.length; i += CHUNK) {
    left.push(
      ...(await db.orderBookUnit.findMany({
        where: { id: { in: all.slice(i, i + CHUNK) }, state: { in: [...LEFT_STATES] }, orderedAt: { gte: since } },
        select: { id: true, channel: true, lineRef: true, unitIndex: true, gtin: true, orderedAt: true },
      }))
    );
  }
  if (!left.length) return [];

  const own = new Set<string>();
  const lineRefs = (channels: string[]) => [...new Set(left.filter((u) => channels.includes(u.channel)).map((u) => u.lineRef))];
  // Each table may be absent on a given installation: the others still answer.
  const quiet = async (read: () => Promise<void>) => read().catch(() => undefined);
  const galaxus = lineRefs(["GALAXUS_DIRECT", "GALAXUS_WAREHOUSE"]);
  const shopify = lineRefs(["SHOPIFY"]);
  const decathlon = lineRefs(["DECATHLON"]);
  await Promise.all([
    quiet(async () => {
      if (!galaxus.length) return;
      const rows = await db.galaxusStockxMatch.findMany({ where: { galaxusOrderLineId: { in: galaxus } }, select: { galaxusOrderLineId: true, unitIndex: true, stockxStatus: true, matchType: true, stockxOrderNumber: true } });
      for (const r of rows) if (fromOwnStock(r)) own.add(`G:${r.galaxusOrderLineId}:${r.unitIndex}`);
    }),
    quiet(async () => {
      if (!shopify.length) return;
      const rows = await db.orderMatch.findMany({ where: { shopifyLineItemId: { in: shopify } }, select: { shopifyLineItemId: true, stockxStatus: true, matchType: true, stockxOrderNumber: true, localStockLotId: true } });
      for (const r of rows) if (fromOwnStock(r)) own.add(`S:${r.shopifyLineItemId}`);
    }),
    quiet(async () => {
      if (!decathlon.length) return;
      const rows = await db.decathlonStockxMatch.findMany({ where: { decathlonOrderLineId: { in: decathlon } }, select: { decathlonOrderLineId: true, stockxStatus: true, matchType: true, stockxOrderNumber: true } });
      for (const r of rows) if (fromOwnStock(r)) own.add(`D:${r.decathlonOrderLineId}`);
    }),
    quiet(async () => {
      const rows = await db.orderBookEvent.findMany({ where: { unitId: { in: left.map((u) => u.id) }, kind: "STATE", toState: "IN_STOCK" }, select: { unitId: true } });
      for (const r of rows) own.add(`U:${r.unitId}`);
    }),
  ]);
  const ownStock = (u: LeftUnit) =>
    own.has(`U:${u.id}`) || (u.channel === "SHOPIFY" ? own.has(`S:${u.lineRef}`) : u.channel === "DECATHLON" ? own.has(`D:${u.lineRef}`) : own.has(`G:${u.lineRef}:${u.unitIndex}`));
  const candidates = left.filter(ownStock);
  if (!candidates.length) return [];

  const recordedOut = new Map<string, number>();
  const refs = [...new Set(candidates.map((u) => u.lineRef))];
  for (let i = 0; i < refs.length; i += CHUNK) {
    const rows = await db.$queryRaw<{ channel: string; lineRef: string; n: bigint | number }[]>(Prisma.sql`
      SELECT "channel", "lineRef", count(*) AS n FROM "WarehouseSaleAllocation"
      WHERE "status" = 'SHIPPED' AND "lineRef" IN (${Prisma.join(refs.slice(i, i + CHUNK))}) GROUP BY 1, 2`);
    for (const r of rows) recordedOut.set(`${String(r.channel).toUpperCase()}:${r.lineRef}`, Number(r.n));
  }
  return goneSales(candidates, () => true, recordedOut);
}

export async function loadShelf(db: BookDb, units: Array<Pick<BookUnit, "gtin">>): Promise<Shelf | null> {
  try {
    if (!(await warehouseInstalled(db))) return null;
    const keys = [...new Set(units.map((u) => gtinCodeKey(u.gtin)).filter((k): k is string => Boolean(k)))];
    if (!keys.length) return { pairs: [], gone: [], known: new Set() };
    const [pairs, known] = await Promise.all([loadPairs(db, keys), loadKnown(db, keys)]);
    const free = pairs.filter((p) => !p.heldBy);
    let gone: GoneSale[] = [];
    if (free.length) {
      const oldest = Math.min(...free.map((p) => p.receivedAt?.getTime() ?? 0));
      const freeKeys = [...new Set(free.map((p) => gtinCodeKey(p.gtin)).filter((k): k is string => Boolean(k)))];
      // A wrong count here would only hide pairs: on a reading error the shelf is taken as the warehouse gives it.
      gone = await loadGone(db, freeKeys, new Date(oldest - DAY)).catch(() => []);
    }
    return { pairs, gone, known };
  } catch {
    return null;
  }
}
