import { validateGtin } from "@/app/lib/normalize";
import { prisma } from "@/app/lib/prisma";
import { gtinCandidates, gtinEquals, normalizeGtinForLookup } from "@/shopify/restock/gtinNormalize";
import { LIQUIDATION_LOCATION_IDS } from "@/shopify/inventory/locationConfig";

export type WarehouseStxSibling = {
  supplierVariantId: string;
  gtin: string;
  supplierSku: string | null;
  sizeRaw: string | null;
  manualLock: boolean;
  manualPrice: number | null;
  suggestedRetail: number | null;
  name: string;
  brand: string;
};

export type WarehouseOfferIdentity = {
  offerGtin: string;
  qty: number;
  rawGtins: string[];
  sku: string | null;
  sibling: WarehouseStxSibling | null;
  skipOnitsuka: boolean;
};

/** Style keys to try against SupplierVariant.supplierSku. */
export function styleCandidatesFromWarehouseSku(sku: string): string[] {
  const raw = sku.trim();
  if (!raw) return [];
  const out = new Set<string>();
  out.add(raw);
  const beforeSpace = raw.split(/\s+/)[0] ?? raw;
  if (beforeSpace) out.add(beforeSpace);
  const parts = beforeSpace.split("-");
  for (let i = parts.length - 1; i >= 1; i--) {
    const head = parts.slice(0, i).join("-");
    if (head.length >= 5) out.add(head);
  }
  return [...out];
}

/** True when the warehouse SKU's trailing size is this variant size. */
export function warehouseSkuMatchesSize(sku: string, sizeRaw: string | null | undefined): boolean {
  const size = String(sizeRaw ?? "").trim();
  if (!size || /^(os|one|onesize|one size|unique)$/i.test(size)) {
    return /(?:^|[-/\s])(os|onesize|one)$/i.test(sku.trim());
  }
  const token = size.toUpperCase().replace(/^EU\s*/, "").replace(/\s+/g, "");
  if (!token) return false;
  const compact = sku.toUpperCase().replace(/\s+/g, "");
  const idx = compact.lastIndexOf(token);
  if (idx < 0) return false;
  const after = compact[idx + token.length];
  return after === undefined || after === "-" || after === "/";
}

function isOnitsuka(row: { name?: string | null; brand?: string | null }): boolean {
  const hay = `${row.brand ?? ""} ${row.name ?? ""}`.toLowerCase();
  return hay.includes("onitsuka");
}

function preferSibling(rows: WarehouseStxSibling[]): WarehouseStxSibling | null {
  if (rows.length === 0) return null;
  const locked = rows.filter((row) => row.manualLock && row.manualPrice != null && row.manualPrice > 0);
  const pool = locked.length > 0 ? locked : rows;
  return pool[0] ?? null;
}

function toSibling(row: {
  supplierVariantId: string;
  gtin: string | null;
  supplierSku: string | null;
  sizeRaw: string | null;
  manualLock: boolean | null;
  manualPrice: unknown;
  suggestedRetailPriceInclVat: unknown;
  supplierProductName: string | null;
  supplierBrand: string | null;
}): WarehouseStxSibling | null {
  const gtin = String(row.gtin ?? "").trim();
  if (!validateGtin(gtin) || gtin.length < 12) return null;
  const manualPrice = Number(row.manualPrice);
  const srp = Number(row.suggestedRetailPriceInclVat);
  return {
    supplierVariantId: row.supplierVariantId,
    gtin,
    supplierSku: row.supplierSku,
    sizeRaw: row.sizeRaw,
    manualLock: Boolean(row.manualLock),
    manualPrice: Number.isFinite(manualPrice) && manualPrice > 0 ? manualPrice : null,
    suggestedRetail: Number.isFinite(srp) && srp > 0 ? srp : null,
    name: String(row.supplierProductName ?? ""),
    brand: String(row.supplierBrand ?? ""),
  };
}

const STX_SELECT = {
  supplierVariantId: true,
  gtin: true,
  supplierSku: true,
  sizeRaw: true,
  manualLock: true,
  manualPrice: true,
  suggestedRetailPriceInclVat: true,
  supplierProductName: true,
  supplierBrand: true,
} as const;

/**
 * Point each warehouse barcode at a real EAN.
 * Short NER codes (Hyperwarm `91072221`, Crocs `60306692`) follow the STX size EAN.
 * A full scanned EAN (Birkenstock `4052001426514`) stays the offer barcode; the STX
 * size row is kept only as the price sibling.
 */
export async function loadWarehouseOfferIdentities(): Promise<Map<string, WarehouseOfferIdentity>> {
  const stock = await prisma.$queryRaw<Array<{ gtin: string; qty: number; sku: string | null }>>`
    SELECT
      s."gtin" AS gtin,
      SUM(s."available")::int AS qty,
      (ARRAY_AGG(s."sku" ORDER BY s."available" DESC))[1] AS sku
    FROM "public"."ShopifyVariantLocationStock" s
    WHERE s."sourceType" = 'physical'
      AND s."available" > 0
      AND s."locationId" = ANY(${LIQUIDATION_LOCATION_IDS}::text[])
      AND s."gtin" IS NOT NULL
      AND TRIM(s."gtin") <> ''
    GROUP BY s."gtin"
  `;

  const rawRows = stock
    .map((row) => ({
      gtin: String(row.gtin ?? "").trim(),
      qty: Math.max(0, Math.floor(Number(row.qty ?? 0))),
      sku: String(row.sku ?? "").trim() || null,
    }))
    .filter((row) => row.gtin && row.qty > 0);

  const candidateSet = new Set<string>();
  const shorts: string[] = [];
  const styles = new Set<string>();
  for (const row of rawRows) {
    for (const candidate of gtinCandidates(row.gtin)) candidateSet.add(candidate);
    const digits = row.gtin.replace(/\D/g, "");
    if (digits.length > 0 && digits.length < 12) shorts.push(digits);
    if (row.sku) {
      for (const style of styleCandidatesFromWarehouseSku(row.sku)) styles.add(style);
    }
  }

  const [byCandidate, bySuffix, byStyle] = await Promise.all([
    candidateSet.size
      ? prisma.supplierVariant.findMany({
          where: { gtin: { in: [...candidateSet] }, supplierVariantId: { startsWith: "stx_" } },
          select: STX_SELECT,
        })
      : Promise.resolve([]),
    shorts.length
      ? prisma.$queryRaw<Array<Parameters<typeof toSibling>[0]>>`
          SELECT "supplierVariantId", gtin, "supplierSku", "sizeRaw", "manualLock", "manualPrice",
                 "suggestedRetailPriceInclVat", "supplierProductName", "supplierBrand"
          FROM "SupplierVariant"
          WHERE "supplierVariantId" LIKE 'stx_%'
            AND char_length(gtin) >= 12
            AND right(gtin, 8) = ANY(${shorts.filter((s) => s.length === 8)}::text[])
        `
      : Promise.resolve([]),
    styles.size
      ? prisma.supplierVariant.findMany({
          where: { supplierSku: { in: [...styles] }, supplierVariantId: { startsWith: "stx_" } },
          select: STX_SELECT,
        })
      : Promise.resolve([]),
  ]);

  const stxCandidates = byCandidate.map(toSibling).filter((row): row is WarehouseStxSibling => row != null);
  const stxSuffix = (bySuffix as Array<Parameters<typeof toSibling>[0]>)
    .map(toSibling)
    .filter((row): row is WarehouseStxSibling => row != null);
  const stxStyles = byStyle.map(toSibling).filter((row): row is WarehouseStxSibling => row != null);

  const out = new Map<string, WarehouseOfferIdentity>();

  for (const row of rawRows) {
    const digits = row.gtin.replace(/\D/g, "");
    const paddedHits = stxCandidates.filter((variant) => gtinEquals(variant.gtin, row.gtin));
    let sibling = preferSibling(paddedHits);
    let offerGtin = sibling?.gtin ?? "";

    if (!sibling && digits.length === 8) {
      const suffixHits = stxSuffix.filter((variant) => variant.gtin.endsWith(digits));
      const uniqueGtins = [...new Set(suffixHits.map((variant) => variant.gtin))];
      if (uniqueGtins.length === 1) sibling = preferSibling(suffixHits);
      offerGtin = sibling?.gtin ?? "";
    }

    if (!sibling && row.sku) {
      const styleSet = new Set(styleCandidatesFromWarehouseSku(row.sku));
      const styleHits = stxStyles.filter(
        (variant) =>
          variant.supplierSku != null &&
          styleSet.has(variant.supplierSku) &&
          warehouseSkuMatchesSize(row.sku!, variant.sizeRaw)
      );
      sibling = preferSibling(styleHits);
      if (sibling && digits.length < 12) offerGtin = sibling.gtin;
    }

    if (!offerGtin) {
      const normalized = normalizeGtinForLookup(row.gtin);
      offerGtin = validateGtin(normalized) ? normalized : row.gtin;
    }

    if (sibling && isOnitsuka(sibling)) {
      const existing = out.get(offerGtin);
      out.set(offerGtin, {
        offerGtin,
        qty: (existing?.qty ?? 0) + row.qty,
        rawGtins: [...(existing?.rawGtins ?? []), row.gtin],
        sku: row.sku ?? existing?.sku ?? null,
        sibling,
        skipOnitsuka: true,
      });
      continue;
    }

    const existing = out.get(offerGtin);
    out.set(offerGtin, {
      offerGtin,
      qty: (existing?.qty ?? 0) + row.qty,
      rawGtins: [...(existing?.rawGtins ?? []), row.gtin],
      sku: row.sku ?? existing?.sku ?? null,
      sibling: existing?.sibling ?? sibling,
      skipOnitsuka: existing?.skipOnitsuka ?? false,
    });
  }

  return out;
}
