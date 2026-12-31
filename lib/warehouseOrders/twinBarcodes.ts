import type { PrismaClient } from "@prisma/client";
import { linkGtinsTx } from "@/lib/warehouse/items";

/**
 * The same shoe in the same size may carry two barcodes: the order waits for one, the box on our shelf has the other
 * (28.12: A'One Pink 42.5, on sale on the site while Galaxus had been waiting for it since 23.11). Our own label then
 * found no order, because it goes through the barcodes of the article. The order's barcode is added to the article
 * as soon as reference and size agree, so the label finds the order.
 */

export type OrderCode = { gtin: string; productName: string };
export type CatalogueCode = { gtin: string; styleId: string | null; sizeEu: string | null };
export type ShelfItem = { id: string; brand: string | null; styleCode: string | null; size: string | null };

/** StockX gives some of their barcodes to the size next to the right one: reference and size prove nothing there. */
const SHIFTED_BRANDS = /hoka|salomon/i;

const key = (gtin: string) => gtin.replace(/\D/g, "").replace(/^0+/, "");
/** "FZ8605-601/FZ8606-601" names the shoe twice: each reference counts. */
const styles = (s: string | null) =>
  String(s ?? "").split("/").map((x) => x.toUpperCase().replace(/[^A-Z0-9]/g, "")).filter((x) => x.length >= 6);
const size = (s: string | null) => String(s ?? "").replace(/^\s*EU\s*/i, "").replace(/\s+/g, " ").trim().toUpperCase();

/** Pure: the barcodes to add, and to which article. Nothing when two articles fit, or when the order says another size. */
export function twinLinks(orders: OrderCode[], catalogue: CatalogueCode[], items: ShelfItem[]): Array<{ itemId: string; gtin: string }> {
  const out = new Map<string, { itemId: string; gtin: string }>();
  for (const o of orders) {
    const known = catalogue.filter((c) => key(c.gtin) === key(o.gtin));
    const sizes = new Set(known.map((c) => size(c.sizeEu)));
    const [eu] = sizes;
    if (sizes.size !== 1 || !eu) continue;
    const said = /\((\d[\d ./]*)\)\s*$/.exec(o.productName)?.[1];
    if (said && size(said) !== eu) continue;
    const wanted = new Set(known.flatMap((c) => styles(c.styleId)));
    const fits = items.filter((i) => size(i.size) === eu && !SHIFTED_BRANDS.test(i.brand ?? "") && styles(i.styleCode).some((s) => wanted.has(s)));
    if (fits.length === 1) out.set(key(o.gtin), { itemId: fits[0]!.id, gtin: o.gtin });
  }
  return [...out.values()];
}

/** Open orders whose barcode the warehouse does not know, against the articles present. Returns how many were linked. */
export async function linkTwinBarcodes(db: PrismaClient): Promise<{ linked: number }> {
  const orders = await db.$queryRaw<OrderCode[]>`
    SELECT DISTINCT u."gtin", u."productName" FROM "OrderBookUnit" u
    WHERE u."closedAt" IS NULL AND u."gtin" IS NOT NULL AND u."state" IN ('ORDERED', 'BOUGHT', 'IN_TRANSIT', 'ARRIVED', 'IN_STOCK')
      AND NOT EXISTS (SELECT 1 FROM "WarehouseItemAlias" a WHERE a."namespace" = 'GTIN' AND ltrim(a."value", '0') = ltrim(u."gtin", '0'))`;
  if (!orders.length) return { linked: 0 };
  const codes = [...new Set(orders.flatMap((o) => [o.gtin, key(o.gtin), key(o.gtin).padStart(12, "0"), key(o.gtin).padStart(13, "0")]))];
  const [catalogue, items] = await Promise.all([
    db.$queryRaw<CatalogueCode[]>`
      SELECT v."gtin", p."styleId", v."sizeEu" FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId"
      WHERE v."gtin" = ANY(${codes}::text[])`,
    db.$queryRaw<ShelfItem[]>`
      SELECT i."id", i."brand", i."styleCode", COALESCE(i."sizeEu", i."sizeLabel") AS "size" FROM "WarehouseItem" i
      WHERE i."status" = 'ACTIVE' AND i."styleCode" IS NOT NULL
        AND EXISTS (SELECT 1 FROM "WarehouseUnit" u WHERE u."itemId" = i."id" AND u."presence" = 'PRESENT')`,
  ]);
  let linked = 0;
  for (const l of twinLinks(orders, catalogue, items)) {
    const r = await db.$transaction((tx) => linkGtinsTx(tx, l.itemId, [l.gtin]));
    linked += r.linked.length;
  }
  return { linked };
}
