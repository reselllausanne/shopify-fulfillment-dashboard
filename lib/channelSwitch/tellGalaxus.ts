import { gtinForms, loadCatalogProviderKeys, tableExists, type Query } from "@/lib/warehouseChannelStock/load";
import type { Exec } from "@/lib/warehouseChannelStock/mirror";

/**
 * Tells Galaxus of the products just taken off or put back (./blocks.ts): the lines of all their barcodes are rebuilt
 * and the feed queue is asked for a stock run. The mark is set once that worked; a failure is kept on the row and
 * tried again at the next pass.
 */
const WAITING_SQL = `
  SELECT b."id", (b."endedAt" IS NOT NULL) AS "ended", b."gtinKeys" ||
         ARRAY(SELECT ltrim(x.g, '0') FROM "KickDBVariant" v CROSS JOIN LATERAL (VALUES (v."gtin"), (v."ean")) AS x(g)
                WHERE v."productId" = ANY(b."kickdbProductIds") AND x.g IS NOT NULL) AS "keys"
  FROM "ProductChannelBlock" b WHERE b."channel" = 'GALAXUS' AND b."toldAt" IS NULL`;

/** Not marked when the product was switched again meanwhile: that change has its own push. */
const TOLD_SQL = `
  UPDATE "ProductChannelBlock" b SET "toldAt" = (now() AT TIME ZONE 'UTC'), "lastError" = NULL
  FROM jsonb_to_recordset($1::jsonb) AS r("id" text, "ended" boolean)
  WHERE b."id" = r."id" AND (b."endedAt" IS NOT NULL) = r."ended"`;

const FAILED_SQL = `UPDATE "ProductChannelBlock" SET "lastError" = $2 WHERE "id" = ANY($1::text[]) AND "toldAt" IS NULL`;

export type TellReport = { products: number; providerKeys: number; error?: string };

export async function tellGalaxus(deps: { q: Query; exec: Exec; push: (providerKeys: string[]) => Promise<unknown> }): Promise<TellReport> {
  if (!(await tableExists(deps.q, "ProductChannelBlock"))) return { products: 0, providerKeys: 0 };
  const waiting = await deps.q<{ id: string; ended: boolean; keys: string[] }>(WAITING_SQL);
  if (!waiting.length) return { products: 0, providerKeys: 0 };
  try {
    const catalog = await loadCatalogProviderKeys(deps.q, gtinForms(waiting.flatMap((w) => w.keys)));
    const providerKeys = [...new Set([...catalog.values()].flat())];
    if (providerKeys.length) await deps.push(providerKeys);
    await deps.exec(TOLD_SQL, [JSON.stringify(waiting.map((w) => ({ id: w.id, ended: w.ended })))]);
    return { products: waiting.length, providerKeys: providerKeys.length };
  } catch (err) {
    const error = err instanceof Error ? err.message.slice(0, 200) : String(err);
    await deps.exec(FAILED_SQL, [waiting.map((w) => w.id), error]);
    return { products: waiting.length, providerKeys: 0, error };
  }
}
