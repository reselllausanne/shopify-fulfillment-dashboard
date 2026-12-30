import { describe, expect, it } from "vitest";
import { soldOutBySize, type PageSize } from "./unbarcodedSweep";

const node = (id: string, title: string) => ({ id, title, barcode: null, usSize: null });
const size = (sizeEu: string, stock: number | null, o: Partial<PageSize> = {}): PageSize => ({ slug: "saint-laurent-bump-low-top-sneakers-white", sizeEu, sizeUs: null, stock, keep: false, ...o });

describe("soldOutBySize", () => {
  const nodes = [node("41", "41"), node("42", "42"), node("42.5", "42.5"), node("45.5", "45.5"), node("47", "47")];
  const all = new Set(nodes.map((n) => n.id));

  it("takes the 42 nobody sells off the site and leaves the others (#8265)", () => {
    const r = soldOutBySize(nodes, all, [size("41", 2), size("42", 0), size("42.5", 2), size("45.5", null)]);
    expect(r.soldOut).toEqual(["42", "45.5"]);
    // No StockX size for it: counted, never touched.
    expect(r.unmatched).toEqual(["47"]);
  });

  it("keeps a size one of two products still sells, a fixed one, and a size not asked about", () => {
    expect(soldOutBySize(nodes, new Set(["42"]), [size("42", 0), size("42", 1, { slug: "other" })]).soldOut).toEqual([]);
    expect(soldOutBySize(nodes, new Set(["42"]), [size("42", 0, { keep: true })]).soldOut).toEqual([]);
    expect(soldOutBySize(nodes, new Set(["41"]), [size("42", 0)]).soldOut).toEqual([]);
  });

  it("follows the rule of a page two products share", () => {
    const r = soldOutBySize(nodes, new Set(["42"]), [size("42", 0)], () => false);
    expect(r).toEqual({ soldOut: [], unmatched: ["42"] });
  });
});
