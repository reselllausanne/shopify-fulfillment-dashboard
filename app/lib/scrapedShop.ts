/**
 * What the shops read once a day for Galaxus share (Companys, Tally Weijl): the offer, how many pieces we dare to offer,
 * and the writing to the catalogue tables, in a few large statements: one row per size on sale, and stock 0 for the rest. The tables are shared with 3.4 million other rows, so:
 *  - only sizes we would sell are ever added;
 *  - the shop's rows are found through the VariantMapping (supplierKey) index, never by scanning ids;
 *  - `updatedAt` moves only when something about the row changed, `lastSyncAt` at every read that saw it. A size whose
 *    `lastSyncAt` is older than 2 days counts as sold out everywhere (inventory/availableStock.ts), so a reader that
 *    stops working takes its own goods off sale.
 */
export type ScrapedOffer = {
  supplierVariantId: string;
  providerKey: string;
  gtin: string;
  supplierSku: string;
  price: number;
  stock: number;
  sizeRaw: string;
  supplierBrand: string;
  supplierProductName: string;
  /** The Galaxus category, « kind:skirt » (app/lib/scrapedShopKinds.ts). */
  supplierProductType: string;
  supplierGender: string | null;
  supplierColorway: string | null;
  images: string[];
  sourceImageUrl: string;
  manualNote: string;
};

export function isValidEan13(value: string): boolean {
  if (!/^\d{13}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(value[i]) * (i % 2 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(value[12]);
}

/** The text of the Galaxus page: the shop's description, then the facts it does not repeat. */
export function offerDescription(text: string, facts: Array<[string, string | null | undefined]>): string {
  const lines = facts.filter(([, value]) => value?.trim()).map(([name, value]) => `${name}: ${value!.trim().replace(/\.$/, "")}.`);
  return [text.trim(), ...lines].join(" ").slice(0, 3_900);
}

const MAX_PIECES = 12;

/** Half of what the shop has, rounded down: a last piece is never offered. */
export function offeredPieces(shopStock: number): number {
  return Math.min(MAX_PIECES, Math.max(0, Math.floor(shopStock / 2)));
}

export type SqlRunner = (sql: string, params: unknown[]) => Promise<Array<Record<string, unknown>>>;

const CHUNK = 500;
const NOW = `(now() AT TIME ZONE 'utc')`;

const COLUMNS = [
  "supplierSku", "price", "stock", "sizeRaw", "supplierBrand", "supplierProductName", "supplierProductType",
  "supplierGender", "supplierColorway", "images", "sourceImageUrl", "manualNote",
] as const;
/** The note holds the shop's own stock, which moves every day without changing what we sell. */
const WATCHED = COLUMNS.filter((c) => c !== "manualNote" && c !== "images");

const quoted = (names: readonly string[], prefix = "") => names.map((c) => `${prefix}"${c}"`).join(", ");

/** Row and mapping in one statement: a row without a mapping would be looked up (and paid for) by the barcode enrichment. */
const upsertSql = (supplierKey: string) => `
  WITH r AS (
    SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS x(
      "supplierVariantId" text, "providerKey" text, "gtin" text, "supplierSku" text, "price" numeric, "stock" int,
      "sizeRaw" text, "supplierBrand" text, "supplierProductName" text, "supplierProductType" text,
      "supplierGender" text, "supplierColorway" text, "images" jsonb, "sourceImageUrl" text, "manualNote" text)
  ), written AS (
    INSERT INTO "public"."SupplierVariant" AS t
      ("id", "supplierVariantId", "providerKey", "gtin", ${quoted(COLUMNS)}, "lastSyncAt", "createdAt", "updatedAt")
    SELECT gen_random_uuid()::text, r."supplierVariantId", r."providerKey", r."gtin", ${quoted(COLUMNS, "r.")}, ${NOW}, ${NOW}, ${NOW}
    FROM r
    ON CONFLICT ("supplierVariantId") DO UPDATE SET
      ${COLUMNS.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ")},
      "lastSyncAt" = ${NOW},
      "updatedAt" = CASE WHEN (${quoted(WATCHED, "t.")}) IS DISTINCT FROM (${quoted(WATCHED, "EXCLUDED.")}) THEN ${NOW} ELSE t."updatedAt" END
    WHERE t."manualLock" IS NOT TRUE
    RETURNING t."supplierVariantId", t."providerKey", t."gtin", (t.xmax = 0) AS "added"
  ), mapped AS (
    INSERT INTO "public"."VariantMapping"
      ("id", "supplierVariantId", "gtin", "providerKey", "supplierKey", "status", "createdAt", "updatedAt")
    SELECT gen_random_uuid()::text, w."supplierVariantId", w."gtin", w."providerKey", '${supplierKey}', 'SUPPLIER_GTIN', ${NOW}, ${NOW}
    FROM written w
    ON CONFLICT ("supplierVariantId") DO NOTHING
  )
  SELECT "added" FROM written`;

/** $2 = true: every size of the shop that is not in $1 goes to 0. false: only the ids listed in $1 do. */
const zeroSql = (supplierKey: string) => `
  UPDATE "public"."SupplierVariant" t
  SET "stock" = 0, "lastSyncAt" = ${NOW}, "updatedAt" = ${NOW}
  FROM "public"."VariantMapping" m
  WHERE m."supplierKey" = '${supplierKey}'
    AND t."supplierVariantId" = m."supplierVariantId"
    AND t."stock" > 0
    AND t."manualLock" IS NOT TRUE
    AND (t."supplierVariantId" = ANY (SELECT jsonb_array_elements_text($1::text::jsonb))) IS DISTINCT FROM $2::boolean
  RETURNING 1`;

export type ScrapedStoreResult = { onSale: number; added: number; kept: number; takenOffSale: number };

export async function storeScrapedOffers(
  run: SqlRunner,
  supplierKey: string,
  input: {
    offers: ScrapedOffer[];
    /** Sizes read this time that we do not sell (sold out, last piece, too dear…). */
    notOffered: string[];
    /** The read saw the whole shop: whatever it did not see is gone. */
    complete: boolean;
  }
): Promise<ScrapedStoreResult> {
  if (!/^[a-z]{3}$/.test(supplierKey)) throw new Error(`supplier key ${supplierKey}`);
  let added = 0;
  let kept = 0;
  for (let i = 0; i < input.offers.length; i += CHUNK) {
    const rows = input.offers.slice(i, i + CHUNK);
    const written = await run(upsertSql(supplierKey), [JSON.stringify(rows)]);
    const fresh = written.filter((w) => w.added === true).length;
    added += fresh;
    kept += written.length - fresh;
  }
  const ids = input.complete ? input.offers.map((o) => o.supplierVariantId) : input.notOffered;
  const zeroed = await run(zeroSql(supplierKey), [JSON.stringify(ids), input.complete]);
  return { onSale: input.offers.length, added, kept, takenOffSale: zeroed.length };
}
