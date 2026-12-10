import { Pool } from "pg";
import { prisma } from "@/app/lib/prisma";
import type { ShopStockLine, ShopStockSnapshot, ShopStockSource } from "@/lib/warehouse/shopStock";

/**
 * The shop's physical stock, as the warehouse screen « Écarts avec la boutique » reads it: the copy of the
 * shop's stock per location (ShopifyVariantLocationStock, kept by the inventory sync), physical locations
 * only. READ ONLY: two SELECTs, nothing is written and the shop itself is not called.
 *
 * Same rule as the market offers (lib/warehouseMarketSource.ts): when the warehouse runs on its own database
 * (local live test), WAREHOUSE_MARKET_DATABASE_URL points at the main one and the session refuses any write.
 * Unset (production, same database) = the application's own connection.
 */

type Row = { gtin: string | null; sku: string | null; locationName: string | null; available: number };
type NameRow = { gtin: string; name: string | null; size: string | null };

const STOCK_SQL = `
  SELECT s."gtin", s."sku", s."locationName", s."available"::int AS "available"
  FROM "ShopifyVariantLocationStock" s
  WHERE s."sourceType" = 'physical' AND s."available" > 0
  ORDER BY s."priority", s."sku"
  LIMIT 20000`;
const SEEN_SQL = `SELECT max(s."lastSeenAt") AS "seenAt" FROM "ShopifyVariantLocationStock" s WHERE s."sourceType" = 'physical'`;
const NAMES_SQL = `
  SELECT DISTINCT ON (v."gtin") v."gtin", v."supplierProductName" AS "name", v."sizeRaw" AS "size"
  FROM "SupplierVariant" v
  WHERE v."gtin" = ANY($1::text[]) AND v."supplierProductName" IS NOT NULL
  ORDER BY v."gtin", v."updatedAt" DESC`;

let pool: Pool | null = null;

async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  const url = process.env.WAREHOUSE_MARKET_DATABASE_URL?.trim();
  if (!url) return prisma.$queryRawUnsafe<T[]>(sql, ...params);
  pool ??= new Pool({
    connectionString: url.replace(/\?.*$/, ""),
    ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
    options: "-c default_transaction_read_only=on -c statement_timeout=15000",
  });
  return (await pool.query(sql, params)).rows as T[];
}

/** Padded forms of one barcode (UPC-12, EAN-13, GTIN-14), to find its name whatever form the catalogue stores. */
function paddedForms(gtin: string): string[] {
  const stripped = gtin.replace(/\D/g, "").replace(/^0+/, "");
  if (!stripped) return [];
  const out = new Set<string>([gtin]);
  for (const len of [12, 13, 14]) if (stripped.length <= len) out.add(stripped.padStart(len, "0"));
  return [...out];
}

export const shopStockSource: ShopStockSource = async (): Promise<ShopStockSnapshot> => {
  const [stock, seen] = await Promise.all([query<Row>(STOCK_SQL), query<{ seenAt: Date | string | null }>(SEEN_SQL)]);
  const seenAt = seen[0]?.seenAt ? new Date(seen[0].seenAt).toISOString() : null;

  // Names are a comfort for the lines the warehouse does not know: a failure here must not hide the stock.
  const names = new Map<string, NameRow>();
  const gtins = [...new Set(stock.map((r) => String(r.gtin ?? "").trim()).filter(Boolean))];
  if (gtins.length > 0) {
    try {
      const asked = [...new Set(gtins.flatMap(paddedForms))];
      for (const n of await query<NameRow>(NAMES_SQL, [asked])) names.set(n.gtin.replace(/^0+/, ""), n);
    } catch {
      // The line then shows its reference instead of a name.
    }
  }

  const lines: ShopStockLine[] = stock.map((r) => {
    const gtin = String(r.gtin ?? "").trim() || null;
    const known = gtin ? names.get(gtin.replace(/^0+/, "")) : undefined;
    return {
      gtin,
      sku: r.sku?.trim() || null,
      name: known?.name?.trim() || null,
      sizeLabel: known?.size?.trim() || null,
      locationName: r.locationName?.trim() || "Boutique",
      available: Number(r.available) || 0,
    };
  });
  return { lines, seenAt };
};
