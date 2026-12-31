/**
 * The permanent link between a size of a page and its StockX size.
 *
 * The site guessed that pair at every pass, by barcode or by name, and left alone what it could not guess: on 1,196 pages
 * drawn at random on 2026-12-30, 207 sizes sold out on StockX were on sale (Saint Laurent Bump 42, #8265).
 * Here every size is paired once, sold out or not, and recorded under its StockX id; the short
 * passes then follow that id alone. What StockX does not have, or no longer sells, is not for sale.
 */
import { pickShopifyVariantBySize } from "@/shopify/stx/syncShopifyStxPrices";

export type SweepNode = { id: string; title: string | null; barcode?: string | null; usSize?: { value: string | null } | null };
export type PageSize = {
  slug: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  /** Null: StockX lists the size and we never had an offer for it. */
  supplierVariantId: string | null;
  providerKey: string | null;
  gtin: string | null;
  stock: number | null;
  /** Price or stock fixed by a person, or a pair of another supplier in stock. */
  keep: boolean;
};
export type SizeLinks = {
  /** One StockX size for one size of the page. */
  links: Map<string, PageSize>;
  /** Paired, and nobody sells it. */
  soldOut: Set<string>;
  /** StockX has no such size, and every one of its names could be read. */
  unbacked: Set<string>;
  /** Not paired, and we cannot say why: left alone and counted. */
  unknown: number;
};

/** Pure: the sizes of one page against those of its StockX products. `ids`: the sizes to pair. `allowed`: sharedPages.ts. */
export function linkSizes<T extends SweepNode>(
  nodes: readonly T[],
  ids: ReadonlySet<string>,
  sizes: readonly PageSize[],
  allowed: (node: T, size: PageSize) => boolean = () => true
): SizeLinks {
  const found = new Map<string, PageSize[]>();
  for (const s of sizes) {
    const hit = pickShopifyVariantBySize(nodes.filter((n) => allowed(n, s)), s.sizeEu, s.sizeUs);
    if (hit) found.set(hit.id, [...(found.get(hit.id) ?? []), s]);
  }
  const readable = sizes.length > 0 && sizes.every((s) => (s.sizeEu ?? s.sizeUs ?? "").trim() !== "");
  const out: SizeLinks = { links: new Map(), soldOut: new Set(), unbacked: new Set(), unknown: 0 };
  for (const id of ids) {
    const list = found.get(id);
    if (!list) {
      if (readable) out.unbacked.add(id);
      else out.unknown += 1;
      continue;
    }
    if (list.length === 1 && list[0]!.supplierVariantId) out.links.set(id, list[0]!);
    if (list.every((s) => !s.keep && (s.stock ?? 0) <= 0)) out.soldOut.add(id);
  }
  return out;
}
