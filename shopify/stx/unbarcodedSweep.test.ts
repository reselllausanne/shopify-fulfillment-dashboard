import { describe, expect, it } from "vitest";
import { linkSizes, type PageSize } from "./unbarcodedSweep";

const node = (id: string, title = id) => ({ id, title, barcode: null, usSize: null });
const size = (sizeEu: string | null, stock: number | null, o: Partial<PageSize> = {}): PageSize => ({ slug: "saint-laurent-bump-low-top-sneakers-white", sizeEu, sizeUs: null, supplierVariantId: stock == null ? null : `stx_${sizeEu}`, providerKey: null, gtin: null, stock, keep: false, ...o });

describe("linkSizes", () => {
  const nodes = [node("41"), node("42"), node("42.5"), node("45.5"), node("47")];
  const all = new Set(nodes.map((n) => n.id));

  it("links every size to its StockX size, sold out or not (#8265)", () => {
    const r = linkSizes(nodes, all, [size("41", 2), size("42", 0), size("42.5", 2), size("45.5", null)]);
    expect([...r.links].map(([id, s]) => [id, s.supplierVariantId])).toEqual([["41", "stx_41"], ["42", "stx_42"], ["42.5", "stx_42.5"]]);
    expect([...r.soldOut]).toEqual(["42", "45.5"]);
    // StockX has no 47: nothing backs it.
    expect([...r.unbacked]).toEqual(["47"]);
  });

  it("keeps a size one of two products still sells, without choosing between them, and a fixed one", () => {
    const two = linkSizes(nodes, new Set(["42"]), [size("42", 0), size("42", 1, { slug: "other", supplierVariantId: "stx_b" })]);
    expect([two.links.size, two.soldOut.size, two.unbacked.size]).toEqual([0, 0, 0]);
    expect(linkSizes(nodes, new Set(["42"]), [size("42", 0, { keep: true })]).soldOut.size).toBe(0);
  });

  it("says nothing of a page whose StockX names cannot be read, nor of a page without StockX sizes", () => {
    expect(linkSizes(nodes, new Set(["47"]), [size("42", 1), size(null, 1)])).toMatchObject({ unknown: 1, unbacked: new Set() });
    expect(linkSizes(nodes, new Set(["47"]), [])).toMatchObject({ unknown: 1, unbacked: new Set() });
  });

  it("follows the rule of a page two products share", () => {
    expect(linkSizes(nodes, new Set(["42"]), [size("42", 0)], () => false).soldOut.size).toBe(0);
  });
});
