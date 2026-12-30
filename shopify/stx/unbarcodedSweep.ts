/**
 * Sizes on sale that no barcode ties to StockX.
 *
 * The nightly sweep read the listing record of a size, kept under its barcode. A size without one had no record: never
 * zeroed once sold out. 2026-12-30: #8265, Saint Laurent Bump 42, sold out on StockX since 12-22 and still on sale;
 * on 248 pages drawn at random, 63 of the 146 sold-out sizes without barcode were on sale.
 *
 * Here the page's StockX sizes are read and paired by size, with the rule that prices them. A size leaves the site only
 * when StockX sizes were found for it and none has a seller.
 */
import { pickShopifyVariantBySize } from "@/shopify/stx/syncShopifyStxPrices";

export type SweepNode = { id: string; title: string | null; barcode?: string | null; usSize?: { value: string | null } | null };
export type PageSize = {
  slug: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  /** StockX stock; null: StockX lists the size and we never had an offer for it. */
  stock: number | null;
  /** Price or stock fixed by a person, or a pair of another supplier in stock. */
  keep: boolean;
};

/** Pure: which of `unknown` have no seller left. `allowed`: two products on one page (sharedPages.ts). */
export function soldOutBySize<T extends SweepNode>(
  nodes: readonly T[],
  unknown: ReadonlySet<string>,
  sizes: readonly PageSize[],
  allowed: (node: T, size: PageSize) => boolean = () => true
): { soldOut: string[]; unmatched: string[] } {
  const found = new Map<string, PageSize[]>();
  for (const s of sizes) {
    const hit = pickShopifyVariantBySize(nodes.filter((n) => allowed(n, s)), s.sizeEu, s.sizeUs);
    if (hit) found.set(hit.id, [...(found.get(hit.id) ?? []), s]);
  }
  const soldOut: string[] = [];
  const unmatched: string[] = [];
  for (const id of unknown) {
    const list = found.get(id);
    if (!list) unmatched.push(id);
    else if (list.every((s) => !s.keep && (s.stock ?? 0) <= 0)) soldOut.push(id);
  }
  return { soldOut, unmatched };
}
