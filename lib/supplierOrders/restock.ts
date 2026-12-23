import { Prisma, type PrismaClient } from "@prisma/client";
import { bookTablesExist } from "@/lib/orderbook/book";

/**
 * Théo 23.12: a supplier order can take articles our warehouse stocks, ordered by a customer or not (Arc'teryx
 * beanies, Therma-FIT hoodies, Crocs…), to restock. Every article our own stock ever held (depositors' pairs are
 * theirs, not ours to restock), with what is on the shelves now and what was received in all, one row per size.
 * Picked, they go on the supplier order as lines typed by hand: no customer order, the pairs arrive as stock.
 * Read-only.
 */

export type RestockItem = {
  itemId: string;
  name: string;
  brand: string | null;
  styleCode: string | null;
  sizeLabel: string | null;
  gtin: string | null;
  imageUrl: string | null;
  /** Own pieces on site now (reserved ones included). */
  onShelf: number;
  /** Own pieces received since the start, gone ones included. */
  received: number;
  /** Open customer orders for this barcode nobody bought yet (state « commandée »). */
  ordered: number;
};

export type RestockResult = { available: boolean; items: RestockItem[] };

const keyOf = (v: unknown) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");

/** Pure: the size a person reads (EU first when the source gave one), without « EU » twice. */
export function restockSize(sizeEu: string | null | undefined, sizeLabel: string | null | undefined): string | null {
  const eu = String(sizeEu ?? "").trim();
  if (eu) return /^eu\b/i.test(eu) ? eu : `EU ${eu}`;
  const label = String(sizeLabel ?? "").trim();
  return label || null;
}

export async function listRestockItems(db: PrismaClient): Promise<RestockResult> {
  const rows = await db.$queryRaw<
    { itemId: string; name: string; brand: string | null; styleCode: string | null; sizeLabel: string | null; sizeEu: string | null; gtin: string | null; imageUrl: string | null; onShelf: number; received: number }[]
  >(Prisma.sql`
    SELECT i."id" AS "itemId", i."name", i."brand", i."styleCode", i."sizeLabel", i."sizeEu", i."gtin", i."imageUrl",
           count(*) FILTER (WHERE u."presence" = 'PRESENT')::int AS "onShelf",
           count(*)::int AS "received"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    WHERE u."ownerKind" = 'OWN' AND i."status" <> 'MERGED'
    GROUP BY i."id"
    ORDER BY lower(coalesce(i."brand", '')), lower(i."name"), i."sizeEu", i."sizeLabel", i."id"`);

  const ordered = new Map<string, number>();
  if (await bookTablesExist(db).catch(() => false)) {
    const open = await db.orderBookUnit.groupBy({ by: ["gtin"], where: { state: "ORDERED", gtin: { not: null } }, _count: { _all: true } }).catch(() => []);
    for (const o of open) {
      const k = keyOf(o.gtin);
      if (k) ordered.set(k, (ordered.get(k) ?? 0) + o._count._all);
    }
  }

  return {
    available: true,
    items: rows.map((r) => ({
      itemId: r.itemId,
      name: r.name,
      brand: r.brand,
      styleCode: r.styleCode?.trim() || null,
      sizeLabel: restockSize(r.sizeEu, r.sizeLabel),
      gtin: /^\d{8,14}$/.test(String(r.gtin ?? "").replace(/\s+/g, "")) ? String(r.gtin).replace(/\s+/g, "") : null,
      imageUrl: r.imageUrl && /^https?:\/\//i.test(r.imageUrl) ? r.imageUrl : null,
      onShelf: r.onShelf,
      received: r.received,
      ordered: ordered.get(keyOf(r.gtin)) ?? 0,
    })),
  };
}
