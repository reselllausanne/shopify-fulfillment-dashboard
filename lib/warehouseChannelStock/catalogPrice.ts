import { GALAXUS_FEED_SUPPLIER_ALLOWLIST, GALAXUS_FEED_SUPPLIER_BLOCKLIST } from "@/galaxus/config";
import { accumulateBestCandidates, type VariantCandidate } from "@/galaxus/exports/gtinSelection";
import { resolveGalaxusRowPriceExVat } from "@/galaxus/exports/offerRowPrice";
import { isWarehouseSupplier } from "@/galaxus/exports/warehouseSupplier";
import { FEED_ELIGIBLE_MAPPING_STATUSES } from "@/galaxus/exports/trmExport";
import { gtinKey } from "@/lib/warehouse/pairChoice";
import { gtinForms, type Query } from "./load";

/**
 * The catalogue price of a barcode: the price the Galaxus price file publishes for the offer elected for it, in CHF
 * ex VAT, WITHOUT any warehouse price (galaxus/exports/offerRowPrice.ts, the function the price file itself uses).
 * It is what one of our own pairs without a validated price sells at, so the choice of the pair that sells
 * (lib/warehouse/pairChoice) can compare it with a depositor's price.
 *
 * The election is the feed's own (accumulateBestCandidates with the options of the offer route: one winner per
 * barcode, in stock first, cheapest, image required, same supplier scope and statuses), run on the mappings of the
 * barcodes asked for only: ONE indexed read per batch of barcodes (VariantMapping.gtin), never a table scan, never
 * one query per pair. A barcode with no elected offer is absent from the answer (unknown, not zero).
 */

/** One VariantMapping joined to its SupplierVariant (and KickDB size / product), as the feed's election reads it. */
export type CatalogMappingRow = {
  id: string;
  gtin: string | null;
  supplierKey: string | null;
  supplierVariantId: string | null;
  updatedAt: Date | string | null;
  price: string | number | null;
  stock: number | string | null;
  manualPrice: string | number | null;
  manualStock: number | string | null;
  manualLock: boolean | null;
  manualNote: string | null;
  deliveryType: string | null;
  supplierProductName: string | null;
  supplierBrand: string | null;
  supplierSku: string | null;
  supplierProductType: string | null;
  sizeRaw: string | null;
  hostedImageUrl: string | null;
  sourceImageUrl: string | null;
  imageSyncStatus: string | null;
  images: unknown;
  sizeEu: string | null;
  sizeUs: string | null;
  productUrlKey: string | null;
  productName: string | null;
  productBrand: string | null;
  productRetailPrice: number | string | null;
  /** Lower-cased keys of the Partner table (the election prices partner-sourced offers differently). */
  partnerKeys: string[] | null;
};

/** Same columns as the offer route (FEED_VARIANT_SELECT_GATE_NO_IMAGES + the image data its gate reads + KickDB size / product). */
const CATALOG_SQL = `
  SELECT m."id", m."gtin", m."supplierKey", m."supplierVariantId", m."updatedAt",
         v."price"::text AS "price", v."stock", v."manualPrice"::text AS "manualPrice", v."manualStock", v."manualLock", v."manualNote",
         v."deliveryType", v."supplierProductName", v."supplierBrand", v."supplierSku", v."supplierProductType", v."sizeRaw",
         v."hostedImageUrl", v."sourceImageUrl", v."imageSyncStatus", v."images",
         kv."sizeEu", kv."sizeUs", kp."urlKey" AS "productUrlKey", kp."name" AS "productName", kp."brand" AS "productBrand",
         kp."retailPrice"::text AS "productRetailPrice",
         (SELECT array_agg(lower(pa."key")) FROM "Partner" pa) AS "partnerKeys"
  FROM "VariantMapping" m
  JOIN "SupplierVariant" v ON v."supplierVariantId" = m."supplierVariantId"
  LEFT JOIN "KickDBVariant" kv ON kv."id" = m."kickdbVariantId"
  LEFT JOIN "KickDBProduct" kp ON kp."id" = kv."productId"
  WHERE m."gtin" = ANY($1::text[]) AND m."status" = ANY($2::text[])`;

const keyList = (csv: string): string[] =>
  csv
    .split(",")
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);

/** Barcodes per read. Each one is looked up under every spelling (UPC-12, EAN-13, GTIN-14): ≈ 5 values each. */
const KEYS_PER_READ = 400;

/**
 * PURE. The elected offer of each barcode among these mappings, and the price the price file publishes for it.
 * Keyed by gtinKey. Supplier scope = the feed's (allow / block list on VariantMapping.supplierKey).
 */
export function catalogPricesFromRows(
  rows: CatalogMappingRow[],
  scope: { allowlist?: string; blocklist?: string } = { allowlist: GALAXUS_FEED_SUPPLIER_ALLOWLIST, blocklist: GALAXUS_FEED_SUPPLIER_BLOCKLIST }
): Map<string, number> {
  const allow = new Set(keyList(scope.allowlist ?? ""));
  const block = new Set(keyList(scope.blocklist ?? ""));
  const partnerKeys = new Set<string>();
  const mappings: unknown[] = [];
  for (const r of rows) {
    for (const k of r.partnerKeys ?? []) if (k) partnerKeys.add(String(k).toLowerCase());
    const supplierKey = r.supplierKey ? String(r.supplierKey).trim().toLowerCase() : null;
    // Our own warehouse row carries the price of our pair: it is never the market our pair is priced against.
    if (isWarehouseSupplier({ supplierKey, supplierVariantId: r.supplierVariantId })) continue;
    if (allow.size && !(supplierKey && allow.has(supplierKey))) continue;
    if (supplierKey && block.has(supplierKey)) continue;
    mappings.push({
      id: r.id,
      gtin: r.gtin,
      updatedAt: r.updatedAt,
      supplierVariantId: r.supplierVariantId,
      supplierVariant: {
        supplierVariantId: r.supplierVariantId,
        price: r.price,
        stock: r.stock,
        manualPrice: r.manualPrice,
        manualStock: r.manualStock,
        manualLock: r.manualLock,
        manualNote: r.manualNote,
        deliveryType: r.deliveryType,
        supplierProductName: r.supplierProductName,
        supplierBrand: r.supplierBrand,
        supplierSku: r.supplierSku,
        supplierProductType: r.supplierProductType,
        sizeRaw: r.sizeRaw,
        hostedImageUrl: r.hostedImageUrl,
        sourceImageUrl: r.sourceImageUrl,
        imageSyncStatus: r.imageSyncStatus,
        images: r.images,
      },
      kickdbVariant:
        r.sizeEu != null || r.sizeUs != null || r.productName != null
          ? {
              sizeEu: r.sizeEu,
              sizeUs: r.sizeUs,
              product: { urlKey: r.productUrlKey, name: r.productName, brand: r.productBrand, retailPrice: r.productRetailPrice },
            }
          : null,
    });
  }
  const best = new Map<string, VariantCandidate>();
  accumulateBestCandidates(mappings, best, {
    keyBy: "gtin",
    normalizeGtinKey: true,
    requireProductName: false,
    requireImage: true,
    preferInStock: true,
    galaxusPartnerKeysLower: partnerKeys,
  });
  const out = new Map<string, number>();
  for (const candidate of best.values()) {
    const price = resolveGalaxusRowPriceExVat(candidate);
    const key = gtinKey(candidate.gtin);
    // The price file prints two decimals: that is the number compared with a depositor's price.
    if (key && Number.isFinite(price) && price > 0) out.set(key, Math.round(price * 100) / 100);
  }
  return out;
}

/**
 * Catalogue price (CHF ex VAT) per barcode key, for these barcodes: one indexed read per 400 barcodes, all the
 * spellings of a barcode in the same read (the election needs every candidate of the barcode). Rejects when the
 * database cannot be read: the caller must not treat that as « no price » (see the mirror).
 */
export async function loadCatalogPrices(q: Query, gtins: Iterable<string | null | undefined>): Promise<Map<string, number>> {
  const keys = [...new Set([...gtins].map((g) => gtinKey(g)).filter(Boolean))].sort();
  const out = new Map<string, number>();
  for (let i = 0; i < keys.length; i += KEYS_PER_READ) {
    const forms = gtinForms(keys.slice(i, i + KEYS_PER_READ));
    const rows = await q<CatalogMappingRow>(CATALOG_SQL, [forms, [...FEED_ELIGIBLE_MAPPING_STATUSES]]);
    for (const [k, price] of catalogPricesFromRows(rows)) out.set(k, price);
  }
  return out;
}
