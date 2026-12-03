import { Pool } from "pg";
import type { MarketOffer } from "@/lib/warehouse/pricing";

/**
 * Market offers (SupplierVariant: StockX and other suppliers) live in the main database. When the warehouse
 * runs on its own database (local live test), WAREHOUSE_MARKET_DATABASE_URL points at the main one, READ ONLY:
 * one SELECT on SupplierVariant, a session that refuses any write. Unset (production, same database) = null,
 * and the warehouse reads the offers from its own connection.
 */
let pool: Pool | null = null;

export function marketOffersReader(): ((gtins: string[]) => Promise<MarketOffer[]>) | null {
  const url = process.env.WAREHOUSE_MARKET_DATABASE_URL?.trim();
  if (!url) return null;
  return async (gtins) => {
    if (gtins.length === 0) return [];
    pool ??= new Pool({
      connectionString: url.replace(/\?.*$/, ""),
      ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: false },
      max: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 8_000,
      options: "-c default_transaction_read_only=on -c statement_timeout=8000",
    });
    const r = await pool.query(
      `SELECT "gtin", "price"::text AS "price", "providerKey", "lastSyncAt" FROM "SupplierVariant" WHERE "gtin" = ANY($1::text[]) AND "stock" > 0 AND "price" > 0`,
      [gtins]
    );
    return r.rows;
  };
}
