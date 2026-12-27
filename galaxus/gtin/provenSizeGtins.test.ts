import { describe, expect, it, vi } from "vitest";
import { extractVariantEan, extractVariantGtin } from "@/galaxus/kickdb/client";
import { fillMissingGtinsForProduct, isGoodGtin, type GtinFillIo } from "@/galaxus/gtin/fillMissingGtins";
import { OFFICIAL_GTIN_BY_URLKEY, PROVEN_GTIN_BY_SIZE, PROVEN_SIZE_BY_GTIN, withOfficialGtins } from "@/galaxus/gtin/officialGtins";

const [[sizeA, codeA], [sizeB, codeB]] = [...PROVEN_GTIN_BY_SIZE];
const upc = (...codes: string[]) => codes.map((identifier) => ({ identifier, identifier_type: "UPC" }));
const codesOf = (p: { variants: unknown[] }) => p.variants.map((v) => extractVariantGtin(v as never));

describe("proven size barcodes (2026-12-27)", () => {
  it("one valid code per size, one size per code, none shared with the Nike table", () => {
    expect(PROVEN_GTIN_BY_SIZE.size).toBe(PROVEN_SIZE_BY_GTIN.size);
    expect([...PROVEN_GTIN_BY_SIZE.values()].filter((g) => !isGoodGtin(g))).toEqual([]);
    const nike = Object.values(OFFICIAL_GTIN_BY_URLKEY).flatMap((t) => Object.values(t));
    expect(nike.filter((g) => PROVEN_SIZE_BY_GTIN.has(g))).toEqual([]);
  });
  it("swapped codes go back to their size, whatever size StockX writes on it", () => {
    const out = withOfficialGtins({ slug: "x", variants: [{ id: sizeA, identifiers: upc(codeB, "196151824432") }, { id: sizeB, gtin: codeA, ean: `0${codeA}`, identifiers: upc(codeA) }] });
    expect(codesOf(out)).toEqual([codeA, codeB]);
    expect(out.variants.map((v) => extractVariantEan(v as never))).not.toContain(codeB === codeA ? "" : `0${codeA}`);
  });
  it("an unproven size of the model loses its neighbour's code and gets no other; an untouched one keeps its own", () => {
    const out = withOfficialGtins({ slug: "x", variants: [{ id: sizeA, identifiers: [] }, { id: "end-size", identifiers: upc(codeA, "196151824432") }, { id: "other", identifiers: upc("196151824432") }] });
    expect(codesOf(out)).toEqual([codeA, null, "196151824432"]);
  });
  it("another model only loses the proven code; nothing to do = same object; twice = once", () => {
    expect(codesOf(withOfficialGtins({ slug: "y", variants: [{ id: "z", identifiers: upc(codeA, "196151824432") }] }))).toEqual(["196151824432"]);
    const clean = { slug: "y", variants: [{ id: "z", identifiers: upc("196151824432") }] };
    expect(withOfficialGtins(clean)).toBe(clean);
    const once = withOfficialGtins({ slug: "x", variants: [{ id: sizeA, identifiers: upc(codeB) }] });
    expect(withOfficialGtins(once)).toEqual(once);
  });
  it("Barcodes.gg is never asked for a model with proven sizes, and never gives a proven code elsewhere", async () => {
    const row = (svId: string) => ({ kvId: `k-${svId}`, sizeEu: "42", kvGtin: null, kvEan: null, svId, svGtin: null, svStock: 1, mappingStatus: null, mappingUpdatedAt: null });
    const apply = vi.fn(async () => ({ kv: 0, sv: 0 }));
    const io = (id: string): GtinFillIo => ({ loadRows: async () => [row(id)], apply, markNotFound: async () => {} });
    const lookup = vi.fn(async () => ({ ok: true as const, sizes: [{ eu: "42", gtin: codeA, verified: true }] }));
    await fillMissingGtinsForProduct("p", "STYLE", { io: io(`stx_${sizeA}`), lookup: lookup as never, dailyMax: 5 });
    expect(lookup).not.toHaveBeenCalled();
    await fillMissingGtinsForProduct("p", "STYLE", { io: io("stx_other"), lookup: lookup as never, dailyMax: 5 });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });
});
