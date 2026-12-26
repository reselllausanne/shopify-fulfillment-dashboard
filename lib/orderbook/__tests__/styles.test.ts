import { describe, expect, it, beforeEach } from "vitest";
import { cleanStyle, clearCatalogStyleCache, pickStyle, providerKeyOf, withCatalogStyles } from "../styles";

const db = {} as never;

describe("cleanStyle", () => {
  it("keeps style codes, upper case", () => {
    expect(cleanStyle("u1906980")).toBe("U1906980");
    expect(cleanStyle("DD1391-100")).toBe("DD1391-100");
    expect(cleanStyle("398846-12")).toBe("398846-12");
  });
  it("drops barcodes, provider keys, internal ids and short codes", () => {
    expect(cleanStyle("197673280010")).toBeNull();
    expect(cleanStyle("STX_197673280010")).toBeNull();
    expect(cleanStyle("ner:U1906980-46.5")).toBeNull();
    expect(cleanStyle("2b863f97-07b5-498d-a56c-3f0fad73a4ca")).toBeNull();
    expect(cleanStyle("abc")).toBeNull();
    expect(cleanStyle("HOODIE")).toBeNull();
    expect(cleanStyle(null)).toBeNull();
  });
});

describe("providerKeyOf", () => {
  it("recognises our feed keys only", () => {
    expect(providerKeyOf("STX_197673280010")).toBe("STX_197673280010");
    expect(providerKeyOf("NER_7617977078371")).toBe("NER_7617977078371");
    expect(providerKeyOf("1132991-WHT-40")).toBeNull();
    expect(providerKeyOf(null)).toBeNull();
  });
});

describe("pickStyle", () => {
  const byGtin = new Map([
    ["197673280010", { style: "398846-12", rank: 3 }],
    ["198689445868", { style: "U9060493", rank: 1 }],
  ]);
  const byKey = new Map([["STX_197673280010", { style: "398846 12", rank: 2 }]]);
  it("takes the best source: KickDB, then the provider key, then the feed by barcode", () => {
    expect(pickStyle({ gtin: "0198689445868", sku: "STX_198689445868" }, byGtin, byKey)).toBe("U9060493");
    expect(pickStyle({ gtin: "197673280010", sku: "STX_197673280010" }, byGtin, byKey)).toBe("398846 12");
  });
  it("falls back to a Shopify SKU without its size", () => {
    expect(pickStyle({ gtin: null, sku: "315371-300-43" }, byGtin, byKey)).toBe("315371-300");
    expect(pickStyle({ gtin: null, sku: "192250500126861 / 192SP242054F-XL" }, byGtin, byKey)).toBeNull();
    expect(pickStyle({ gtin: null, sku: "STX_000" }, byGtin, byKey)).toBeNull();
  });
});

describe("withCatalogStyles", () => {
  beforeEach(() => clearCatalogStyleCache());
  it("adds the style code from one lookup, and asks again only for new codes", async () => {
    const asked: Array<[string[], string[]]> = [];
    const lookup = async (gtins: string[], keys: string[]) => {
      asked.push([gtins, keys]);
      return { byGtin: new Map([["199062880689", { style: "U1906980", rank: 1 }]]), byKey: new Map<string, { style: string; rank: number }>() };
    };
    const lines = [
      { gtin: "199062880689", sku: "NER_199062880689", styleCode: null as string | null },
      { gtin: null, sku: "1132991-WHT-40" },
      { gtin: "1", sku: null, styleCode: "KEEP" },
    ];
    const out = await withCatalogStyles(db, lines, lookup, 1000);
    expect(out.map((l) => l.styleCode)).toEqual(["U1906980", "1132991-WHT", "KEEP"]);
    expect(asked).toEqual([[["199062880689"], ["NER_199062880689"]]]);
    await withCatalogStyles(db, lines, lookup, 2000);
    expect(asked).toHaveLength(1);
  });
  it("never fails: a broken catalogue leaves the lines as they were (Shopify SKU still read)", async () => {
    const out = await withCatalogStyles(db, [{ gtin: "199062880689", sku: "STX_199062880689" }], async () => {
      throw new Error("down");
    });
    expect(out[0].styleCode).toBeNull();
  });
});
