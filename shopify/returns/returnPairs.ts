import { searchProductVariants } from "@/shopify/catalog/graphql";
import { normalizeSizeTitle } from "@/shopify/restock/shopifyExistingProduct";
import { getShopifyVariantDetail, type ShopifyVariantDetail } from "@/shopify/restock/shopifyRestockInventory";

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

/**
 * The variant of a returned line. A SKU is not always one size: some pages carry the model code alone on every size
 * (A01FW702-BLK, 2026-12-17 #7822: a 43 came back and was taken in, then sold, as a 36). The size of the line decides,
 * and when it does not point to one barcode the desk scans the box: never a guess.
 */
async function findReturnedVariant(sku: string, size: string | null): Promise<{ detail: ShopifyVariantDetail | null; problem: string | null }> {
  const rows = await searchProductVariants(`sku:"${sku.replace(/"/g, '\\"')}"`, 100);
  const same = rows.filter((r) => String(r.sku ?? "").trim().toLowerCase() === sku.toLowerCase());
  const details = (await Promise.all(same.map((r) => getShopifyVariantDetail(r.variantId)))).filter((d): d is ShopifyVariantDetail => Boolean(d));
  if (!details.length) return { detail: null, problem: "Article introuvable sur Shopify" };
  const wanted = size ? normalizeSizeTitle(size) : null;
  if (details.length === 1) {
    const found = normalizeSizeTitle(details[0].variantTitle);
    // Only numbers are compared here: « OS » and « One Size » are the same article.
    if (wanted && /^\d/.test(wanted) && /^\d/.test(found) && wanted !== found) {
      return { detail: null, problem: `Taille ${size} au dossier, ${details[0].variantTitle} sur Shopify` };
    }
    return { detail: details[0], problem: null };
  }
  const matching = wanted ? details.filter((d) => normalizeSizeTitle(d.variantTitle) === wanted) : [];
  const barcodes = new Set(matching.map((d) => String(d.barcode ?? "").replace(/\D/g, "").replace(/^0+/, "")));
  if (!matching.length || barcodes.size > 1) return { detail: null, problem: `Taille ${size ?? "inconnue"} : plusieurs articles ont ce SKU sur Shopify` };
  return { detail: matching[0], problem: null };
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
        const { detail, problem: why } = await findReturnedVariant(sku, sizeLabel);
        if (!detail) {
          problem = why;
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
