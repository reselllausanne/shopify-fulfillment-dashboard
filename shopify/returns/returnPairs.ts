import { findVariantBySku } from "@/shopify/catalog/graphql";
import { getShopifyVariantDetail } from "@/shopify/restock/shopifyRestockInventory";

/**
 * The pairs of a received Shopify return, as the warehouse needs them to take them back in stock: barcode, name,
 * size, model code. Read from the Shopify variant of each returned line (the SKU), one entry per pair.
 * Nothing is written to Shopify: the warehouse module is the only stock from now on.
 */
export type ReturnPair = {
  /** Stable index of the pair in the return: line index + copy (`<line>:<copy>`), part of the warehouse opKey. */
  key: string;
  sku: string | null;
  gtin: string | null;
  name: string;
  sizeLabel: string | null;
  styleCode: string | null;
  imageUrl: string | null;
  /** Why the pair cannot be taken in automatically (no SKU, variant gone, no barcode): the desk scans it instead. */
  problem: string | null;
};

type LineLike = { sku?: string | null; quantity?: number | null; title?: string | null; variantTitle?: string | null; imageUrl?: string | null; image?: string | null };

/** "DM0032-106-42.5" with size "42.5" → "DM0032-106". */
export function styleCodeFromSku(sku: string | null, sizeLabel: string | null): string | null {
  if (!sku) return null;
  const size = String(sizeLabel ?? "").replace(/^(EU|US|UK)\s*/i, "").trim();
  if (size && sku.endsWith(`-${size}`)) return sku.slice(0, -(size.length + 1)) || null;
  return null;
}

export async function resolveReturnPairs(lineItems: unknown[]): Promise<ReturnPair[]> {
  const pairs: ReturnPair[] = [];
  for (const [i, raw] of (Array.isArray(lineItems) ? lineItems : []).entries()) {
    const line = (raw ?? {}) as LineLike;
    const quantity = Math.max(1, Math.trunc(Number(line.quantity ?? 1) || 1));
    const sku = String(line.sku ?? "").trim() || null;
    let gtin: string | null = null;
    let name = String(line.title ?? "").trim();
    let sizeLabel: string | null = String(line.variantTitle ?? "").trim() || null;
    let problem: string | null = null;
    if (!sku) {
      problem = "Ligne sans SKU";
    } else {
      try {
        const variant = await findVariantBySku(sku);
        const detail = variant ? await getShopifyVariantDetail(variant.variantId) : null;
        if (!detail) {
          problem = "Article introuvable sur Shopify";
        } else {
          gtin = String(detail.barcode ?? "").replace(/\D/g, "") || null;
          name = detail.productTitle?.trim() || name;
          sizeLabel = detail.variantTitle?.trim() || sizeLabel;
          if (!gtin) problem = "Article sans code-barres sur Shopify";
        }
      } catch (error) {
        problem = `Lecture Shopify impossible (${error instanceof Error ? error.message : String(error)})`;
      }
    }
    for (let k = 0; k < quantity; k += 1) {
      pairs.push({
        key: `${i}:${k}`,
        sku,
        gtin,
        name: name || sku || "Article retourné",
        sizeLabel,
        styleCode: styleCodeFromSku(sku, sizeLabel),
        imageUrl: String(line.imageUrl ?? line.image ?? "").trim() || null,
        problem,
      });
    }
  }
  return pairs;
}
