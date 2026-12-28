import { isStandIn } from "@/galaxus/supplier/standIn";
import type { Query } from "./load";
import type { Exec } from "./mirror";
import { gtinKey } from "./plan";

/**
 * « What Galaxus is told » read back against the shelf, every hour: a pair on the shelf goes out at its warehouse price,
 * unless a real offer (StockX, a partner) is cheaper. A line that breaks this is repaired and written in the log; one
 * still wrong an hour later is shown on /admin.
 *
 * Why (28.12.2026): copies of our own pairs under the partner NER, without VAT, sold 24 sizes 7.5 % too low for a day,
 * and lines whose offer had been deleted stayed for sale. Nothing compared the file with the shelf.
 */

export type HeldRow = { gtinKey: string; gtin: string; name: string | null; sizeLabel: string | null; priceChf: number | null };
export type FeedLine = { providerKey: string; priceChf: number | null; stock: number };
export type OfferRow = { providerKey: string; supplierVariantId: string; priceChf: number; stock: number };

export type Findings = {
  /** Stand-in rows still in stock (supplierVariantId). */
  standIns: string[];
  /** Feed lines in stock without any offer behind. */
  orphans: string[];
  /** Feed lines at another price than the shelf's, with no real offer to explain it. */
  stale: string[];
};

const sellerOf = (providerKey: string) => providerKey.split("_")[0]!.toUpperCase();
const barcodeOf = (providerKey: string) => gtinKey(providerKey.slice(providerKey.indexOf("_") + 1));
const differs = (a: number | null, b: number | null) => a != null && b != null && Math.abs(a - b) > 0.011;

/** PURE. A StockX line without its own offer row is left alone: it may go out under the key of a sister barcode. */
export function judgeGalaxusLines(held: HeldRow[], lines: FeedLine[], offers: OfferRow[]): Findings {
  const heldBy = new Map(held.map((h) => [h.gtinKey, h]));
  const offersBy = new Map<string, OfferRow[]>();
  for (const o of offers) {
    const key = `${sellerOf(o.providerKey)}|${barcodeOf(o.providerKey)}`;
    offersBy.set(key, [...(offersBy.get(key) ?? []), o]);
  }
  const out: Findings = { standIns: [], orphans: [], stale: [] };
  for (const o of offers) if (o.stock > 0 && heldBy.has(barcodeOf(o.providerKey)) && isStandIn({ supplierVariantId: o.supplierVariantId, price: o.priceChf })) out.standIns.push(o.supplierVariantId);
  for (const line of lines) {
    const pair = heldBy.get(barcodeOf(line.providerKey));
    if (!pair || line.stock <= 0) continue;
    const seller = sellerOf(line.providerKey);
    const own = offersBy.get(`${seller}|${barcodeOf(line.providerKey)}`) ?? [];
    if (own.length === 0) {
      if (seller !== "STX") out.orphans.push(line.providerKey);
      continue;
    }
    const realOffer = seller !== "WHS" && own.some((o) => o.stock > 0 && !isStandIn({ supplierVariantId: o.supplierVariantId, price: o.priceChf }));
    if (!realOffer && differs(line.priceChf, pair.priceChf)) out.stale.push(line.providerKey);
  }
  return out;
}

const HELD_SQL = `SELECT "gtinKey", "gtin", "name", "sizeLabel", "priceChf"::float8 AS "priceChf" FROM "WarehouseChannelStock" WHERE "qty" > 0`;
const SELLERS_SQL = `SELECT upper("key") AS "key" FROM "Partner"`;
const LINES_SQL = `
  SELECT s."providerKey", (o."rowJson"->>'PurchasePriceExclVat_CHF')::float8 AS "priceChf", (s."rowJson"->>'QuantityOnStock')::int AS "stock"
  FROM "GalaxusFeedStockSnapshot" s LEFT JOIN "GalaxusFeedOfferSnapshot" o USING ("providerKey")
  WHERE s."providerKey" = ANY($1::text[])`;
const OFFERS_SQL = `SELECT "providerKey", "supplierVariantId", "price"::float8 AS "priceChf", "stock" FROM "SupplierVariant" WHERE "providerKey" = ANY($1::text[])`;
const STAND_IN_OFF_SQL = `UPDATE "SupplierVariant" SET "stock" = 0, "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE "supplierVariantId" = ANY($1::text[]) AND "stock" > 0`;
/** The export writes nothing for a line without an offer: its quantity is set to 0 here, so Galaxus is told it is sold out. */
const ORPHAN_OFF_SQL = `UPDATE "GalaxusFeedStockSnapshot" SET "rowJson" = jsonb_set("rowJson", '{QuantityOnStock}', '"0"'), "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE "providerKey" = ANY($1::text[])`;
const REPORT_SQL = `
  INSERT INTO "WarehouseChannelStockMeta" ("id", "lastRunAt", "lastOkAt", "lastError", "report", "updatedAt")
  VALUES ('galaxus-prices', (now() AT TIME ZONE 'UTC'), CASE WHEN $1::text IS NULL THEN (now() AT TIME ZONE 'UTC') ELSE NULL END, $1::text, $2::jsonb, (now() AT TIME ZONE 'UTC'))
  ON CONFLICT ("id") DO UPDATE SET
    "lastRunAt" = excluded."lastRunAt",
    "lastOkAt" = CASE WHEN $1::text IS NULL THEN excluded."lastRunAt" ELSE "WarehouseChannelStockMeta"."lastOkAt" END,
    "lastError" = excluded."lastError", "report" = excluded."report", "updatedAt" = excluded."updatedAt"`;

/** Every spelling a barcode may have in a provider key (UPC-12, EAN-13, GTIN-14, without leading zeros). */
export function lineKeys(held: HeldRow[], sellers: string[]): string[] {
  const keys = new Set<string>();
  for (const h of held) for (const g of new Set([h.gtin, h.gtinKey, ...[12, 13, 14].map((n) => h.gtinKey.padStart(n, "0"))])) for (const s of sellers) keys.add(`${s}_${g}`);
  return [...keys];
}

export type ReadBackResult = { held: number; lines: number; standIns: number; orphans: number; stale: number; stillWrong: string[] };

export async function readBackGalaxus(deps: {
  q: Query;
  exec: Exec;
  /** Re-exports these lines and asks for a feed run. */
  push: (providerKeys: string[]) => Promise<void>;
  /** Asks for a feed run only (lines set to 0 in the file itself). */
  pushFile: () => Promise<void>;
  /** The lines repaired by the previous pass. */
  before?: ReadonlySet<string>;
}): Promise<ReadBackResult & { repaired: Set<string> }> {
  const { q, exec } = deps;
  const held = await q<HeldRow>(HELD_SQL);
  const partners = await q<{ key: string }>(SELLERS_SQL);
  const keys = lineKeys(held, [...new Set(["STX", "WHS", ...partners.map((p) => p.key)])]);
  const [lines, offers] = [await q<FeedLine>(LINES_SQL, [keys]), await q<OfferRow>(OFFERS_SQL, [keys])];
  const found = judgeGalaxusLines(held, lines, offers);

  if (found.standIns.length) await exec(STAND_IN_OFF_SQL, [found.standIns]);
  if (found.orphans.length) await exec(ORPHAN_OFF_SQL, [found.orphans]);
  const standInKeys = offers.filter((o) => found.standIns.includes(o.supplierVariantId)).map((o) => o.providerKey);
  const again = [...new Set([...standInKeys, ...found.stale])];
  if (again.length) await deps.push(again);
  if (found.orphans.length) await deps.pushFile();

  const repaired = new Set([...again, ...found.orphans]);
  const stillWrong = [...repaired].filter((k) => deps.before?.has(k));
  const result = { held: held.length, lines: lines.filter((l) => l.stock > 0).length, standIns: found.standIns.length, orphans: found.orphans.length, stale: found.stale.length, stillWrong };
  const error = stillWrong.length ? `${stillWrong.length} ligne(s) encore fausse(s) après correction : ${stillWrong.slice(0, 5).join(", ")}` : null;
  await exec(REPORT_SQL, [error, JSON.stringify(result)]);
  return { ...result, repaired };
}
