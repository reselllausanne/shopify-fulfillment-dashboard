import { tableExists, type Query } from "@/lib/warehouseChannelStock/load";

/**
 * Products taken off a sales channel by hand (Théo, 2026-12-28: « qu'on puisse vraiment délister les produits d'un
 * endroit ou l'autre »). One row of ProductChannelBlock per product and channel, in force until `endedAt`.
 *
 * A block holds for the whole product, every size and every seller:
 *   GALAXUS    every offer of its barcodes (ours, depositors', StockX) goes out with a quantity of 0
 *   DECATHLON  its pairs are left out of the offers
 *   SHOPIFY    its page is a draft (written at once by ./service.ts); no page is created for it meanwhile
 */
export type Channel = "GALAXUS" | "SHOPIFY" | "DECATHLON";
export const CHANNELS: Channel[] = ["GALAXUS", "SHOPIFY", "DECATHLON"];

const TABLE = "ProductChannelBlock";

const KEYS_SQL = `
  WITH b AS (SELECT "gtinKeys", "kickdbProductIds" FROM "ProductChannelBlock" WHERE "channel" = $1 AND "endedAt" IS NULL)
  SELECT DISTINCT k AS "key" FROM (
    SELECT unnest(b."gtinKeys") AS k FROM b
    UNION ALL
    SELECT ltrim(x.g, '0') FROM b
      CROSS JOIN LATERAL unnest(b."kickdbProductIds") AS p(id)
      JOIN "KickDBVariant" v ON v."productId" = p.id
      CROSS JOIN LATERAL (VALUES (v."gtin"), (v."ean")) AS x(g)
  ) s WHERE k <> ''`;

/** Barcodes (without leading zeros) that must not be sold on this channel. Before the migration: none. */
export async function loadBlockedKeys(q: Query, channel: Channel): Promise<Set<string>> {
  if (!(await tableExists(q, TABLE))) return new Set();
  return new Set((await q<{ key: string }>(KEYS_SQL, [channel])).map((r) => String(r.key)));
}
