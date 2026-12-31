import { Pool } from "pg";
import { readOnlyQuery, transactionPoolerReason } from "@/lib/localChannelMirror";
import { styleSpellings, type MarketOffer, type MarketOffersReader } from "@/lib/warehouse/pricing";
import type { LocalGtinHit } from "@/shopify/restock/scanRestockOrchestrator";

/**
 * Market offers (SupplierVariant: StockX and other suppliers) live in the main database. When the warehouse
 * runs on its own database (local live test), WAREHOUSE_MARKET_DATABASE_URL points at the main one, READ ONLY:
 * one SELECT on SupplierVariant, a session that refuses any write. Unset (production, same database) = null,
 * and the warehouse reads the offers from its own connection.
 */
let pool: Pool | null = null;

/** The read-only session on the main database (one pool, refuses any write). */
let refusedOnce = false;
function marketPool(url: string): Pool {
  const pooler = transactionPoolerReason(url);
  if (pooler) {
    if (!refusedOnce) console.warn(`[market-source] refuse to read through a transaction pooler (${pooler}); set WAREHOUSE_MARKET_DATABASE_URL to the direct/session URL`);
    refusedOnce = true;
    throw new Error(`market source: transaction pooler refused (${pooler})`);
  }
  pool ??= new Pool({
    connectionString: url.replace(/\?.*$/, ""),
    ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
    // No session-level read-only GUC (a pooler may hand the backend to the production app): each read runs in its
    // own READ ONLY transaction (readOnlyQuery).
    options: "-c statement_timeout=8000",
  });
  return pool;
}

/**
 * The catalogue's own size for a code (KickDBVariant: EU and US size of THIS barcode), read from the main database.
 * In production the warehouse shares that database and its local sources already find it; a warehouse on its own
 * database (local live test) has no such table, so without this it would fall back to a guessed conversion
 * (Yeezy Foam Runner US 8 read as EU 40 2/3 where the catalogue says EU 42). Unset URL = null (nothing to read).
 */
export function marketCatalogReader(): ((gtin: string) => Promise<LocalGtinHit | null>) | null {
  const url = process.env.WAREHOUSE_MARKET_DATABASE_URL?.trim();
  if (!url) return null;
  return async (gtin) => {
    const codes = [gtin, gtin.length === 12 ? `0${gtin}` : gtin.length === 13 && gtin.startsWith("0") ? gtin.slice(1) : null].filter(
      (c): c is string => Boolean(c)
    );
    const r = await readOnlyQuery<{
      urlKey: string | null; styleId: string | null; name: string | null; brand: string | null;
      imageUrl: string | null; sizeEu: string | null; sizeUs: string | null;
    }>(
      marketPool(url),
      `SELECT p."urlKey", p."styleId", p."name", p."brand", p."imageUrl", v."sizeEu", v."sizeUs"
         FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId"
        WHERE (v."gtin" = ANY($1::text[]) OR v."ean" = ANY($1::text[])) AND (v."sizeEu" IS NOT NULL OR v."sizeUs" IS NOT NULL)
        ORDER BY v."updatedAt" DESC LIMIT 1`,
      [codes]
    );
    const row = r.rows[0];
    if (!row || !(row.name || row.styleId)) return null;
    return {
      slug: row.urlKey ?? null,
      styleSku: row.styleId ?? null,
      title: row.name ?? null,
      brand: row.brand ?? null,
      image: row.imageUrl ?? null,
      sizeEu: row.sizeEu ?? null,
      sizeUs: row.sizeUs ?? null,
      source: "kickdb-variant",
    };
  };
}

/**
 * A read-only query runner on the main database (same session as the market offers), or null when the warehouse
 * shares it (WAREHOUSE_MARKET_DATABASE_URL unset: use the application's own connection).
 */
export function marketQuery(): (<T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>) | null {
  const url = process.env.WAREHOUSE_MARKET_DATABASE_URL?.trim();
  if (!url) return null;
  return async <T>(sql: string, params: unknown[] = []) => (await readOnlyQuery(marketPool(url), sql, params)).rows as T[];
}

export function marketOffersReader(): MarketOffersReader | null {
  const url = process.env.WAREHOUSE_MARKET_DATABASE_URL?.trim();
  if (!url) return null;
  return async (gtins, styleCodes = []) => {
    if (gtins.length === 0 && styleCodes.length === 0) return [];
    const r = await readOnlyQuery<MarketOffer>(
      marketPool(url),
      // Two index scans (barcode, style code as stored): upper("supplierSku") would scan the whole table.
      `SELECT "gtin", "price"::text AS "price", "providerKey", "lastSyncAt", "supplierSku", "sizeRaw", "sizeNormalized", "supplierVariantId" FROM "SupplierVariant"
       WHERE "gtin" = ANY($1::text[]) AND "stock" > 0 AND "price" > 0
       UNION
       SELECT "gtin", "price"::text AS "price", "providerKey", "lastSyncAt", "supplierSku", "sizeRaw", "sizeNormalized", "supplierVariantId" FROM "SupplierVariant"
       WHERE "supplierSku" = ANY($2::text[]) AND "stock" > 0 AND "price" > 0`,
      [gtins, styleSpellings(styleCodes)]
    );
    return r.rows;
  };
}
