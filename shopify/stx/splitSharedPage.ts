/**
 * One Shopify page shared by two StockX products (men's and women's version): which sizes stay on the
 * page of the kept product, which leave with the other one. Pure; see scripts/shopify/split-shared-pages.ts.
 */

export type PageSize = {
  id: string;
  /** EU size shown on the page. */
  title: string;
  /** Without leading zeros; "" = none. */
  barcode: string;
  /** Pairs of ours outside the Website stock, or a locked price: a person or the warehouse decides. */
  ours: boolean;
  /** Website stock. */
  online: number;
};

export type ProductSize = { size: string; barcode: string; inStock: boolean; price: number | null };

export type SplitPlan = {
  /** Sizes only the other product has: they leave the page. */
  move: PageSize[];
  /** Sizes both have, carrying the other product's barcode: they take the kept product's one ("" = none known). */
  rebarcode: Array<{ size: PageSize; barcode: string; price: number | null }>;
  /** Sizes that stay but the kept product no longer has an ask for. */
  soldOut: PageSize[];
  staying: number;
};

export function sizeKey(size: string | null | undefined): string {
  return String(size ?? "").replace(/^EU\s*/i, "").trim();
}

export function planSplit(
  page: readonly PageSize[],
  kept: readonly ProductSize[],
  moved: readonly ProductSize[]
): SplitPlan | { refused: string } {
  // StockX can list one EU size twice (men's and women's US size): any ask counts, the one on the page first.
  const ownSize = (size: PageSize): ProductSize | undefined => {
    const same = kept.filter((s) => (size.barcode && s.barcode === size.barcode) || sizeKey(s.size) === sizeKey(size.title));
    const best = same.find((s) => s.barcode && s.barcode === size.barcode) ?? same.find((s) => s.inStock) ?? same[0];
    return best && { ...best, inStock: same.some((s) => s.inStock) };
  };
  const movedSizes = new Set(moved.map((s) => sizeKey(s.size)));
  const keptBarcodes = new Set(kept.map((s) => s.barcode).filter(Boolean));
  const movedBarcodes = new Set(moved.map((s) => s.barcode).filter(Boolean));

  // Title and reference say "kept product", but no size does: the page may be the other one's.
  if (!page.some((s) => keptBarcodes.has(s.barcode))) return { refused: "no size carries a barcode of the kept product" };

  const plan: SplitPlan = { move: [], rebarcode: [], soldOut: [], staying: 0 };
  for (const size of page) {
    const own = ownSize(size);
    const isMovedBarcode = movedBarcodes.has(size.barcode) && !keptBarcodes.has(size.barcode);
    const leaves = !own && (isMovedBarcode || (!keptBarcodes.has(size.barcode) && movedSizes.has(sizeKey(size.title))));
    if ((leaves || isMovedBarcode) && size.ours) return { refused: `our own stock or a locked price on ${size.title}` };
    if (leaves) {
      plan.move.push(size);
      continue;
    }
    plan.staying += 1;
    if (isMovedBarcode) {
      // Two sizes of one page never share a barcode.
      const free = own && !page.some((other) => other.id !== size.id && other.barcode === own.barcode);
      plan.rebarcode.push({ size, barcode: free ? own.barcode : "", price: own?.inStock ? own.price : null });
    }
    if (own && !own.inStock && size.online > 0 && !size.ours) plan.soldOut.push(size);
  }
  if (plan.staying === 0) return { refused: "no size would stay on the page" };
  return plan;
}
