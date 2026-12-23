import { describe, expect, it } from "vitest";
import { gtinLookupVariants } from "../codes";
import { agreedSizeEu, candidatesAgree, itemCrossCheck, namesAgree, stylesAgree } from "../items";
import { bareMarketSize } from "../pricing";
import { namedLanguages, productLanguage } from "../productLanguage";
import type { CatalogCandidate } from "../types";

const cand = (over: Partial<CatalogCandidate>): CatalogCandidate => ({
  source: "KICKDB",
  gtin: "4066756263393",
  brand: "adidas",
  name: "adidas Yeezy Slide Slate Marine",
  styleCode: "ID2349",
  colorway: null,
  sizeSystem: "EU",
  sizeLabel: "EU 39",
  sizeEu: "39",
  sizeUs: null,
  imageUrl: null,
  kickdbVariantId: null,
  supplierVariantId: null,
  altGtins: [],
  ...over,
});

describe("names across sources", () => {
  it("tolerates another wording of the same shoe", () => {
    expect(namesAgree("adidas Yeezy Slide Slate Marine", "Yeezy Slide 'Slate Marine'")).toBe(true);
    expect(namesAgree("Crocs Pollex Clog by Salehe Bembury Tide", "Crocs Pollex Clog by Salehe Bembury Tide - Turquoise Tonic")).toBe(true);
  });
  it("flags another shoe under the same barcode", () => {
    expect(namesAgree("adidas Yeezy Slide Slate Marine", "Nike Dunk Low Panda")).toBe(false);
  });
  it("says nothing when a source has no name", () => {
    expect(namesAgree("adidas Yeezy Slide Slate Marine", null)).toBe(true);
  });
  it("makes candidates disagree on a different name even with the same codes", () => {
    expect(candidatesAgree([cand({}), cand({ source: "SUPPLIER_VARIANT", name: "Nike Dunk Low Panda", sizeSystem: null, sizeLabel: "EU 39", sizeEu: null })])).toBe(false);
    expect(candidatesAgree([cand({}), cand({ source: "SUPPLIER_VARIANT", name: "Yeezy Slide Slate Marine", sizeSystem: null, sizeLabel: "EU 39", sizeEu: null })])).toBe(true);
  });
});

describe("market size matching", () => {
  it("reads the feeds' sizes the same way as the item's", () => {
    expect(bareMarketSize("EU 39")).toBe("39");
    expect(bareMarketSize("39")).toBe("39");
    expect(bareMarketSize("eu 42,5")).toBe("42.5");
    expect(bareMarketSize("36-37")).toBe("36-37");
    expect(bareMarketSize("EU 40.0")).toBe("40");
    expect(bareMarketSize(null)).toBe("");
  });
});

describe("itemCrossCheck (stock audit 21.12: 43 of 45 warnings were false)", () => {
  const conn = (kick: any[], supplier: any[]) => {
    let n = 0;
    return { $queryRaw: async () => (n++ === 0 ? kick : supplier) } as any;
  };
  const item = (over: any) => ({ id: "i", gtin: "198328213803", brand: null, name: "x", styleCode: null, colorway: null, sizeSystem: "EU", sizeLabel: null, sizeEu: null, sizeUs: null, ...over });

  it("a size glued to the style code is the same product (DD1503-801-38.5 = DD1503-801)", async () => {
    const msg = await itemCrossCheck(
      conn([{ name: "Nike Dunk Low Peach Cream (Women's)", styleId: "DD1503-801", sizeEu: "38.5" }], [{ name: "Nike Dunk Low Peach Cream (Women's)", sku: "DD1503-801", sizeRaw: "EU 38.5", providerKey: "STX_196152002709" }]),
      "196152002709",
      item({ name: "Nike Dunk Low Peach Cream (Women's)", styleCode: "DD1503-801-38.5", sizeLabel: "EU 38.5", sizeEu: "38.5" }),
    );
    expect(msg).toBeNull();
  });

  it("a shop's own article number and wording are not another product once StockX confirms the pair (Birkenstock)", async () => {
    const msg = await itemCrossCheck(
      conn([{ name: "Birkenstock Arizona Essentials EVA Black", styleId: "0129421/0129423", sizeEu: "44" }], [{ name: "Arizona EVA Badelatschen Herren normal - schwarz", sku: "p0000005310301", sizeRaw: "44", providerKey: "NER_4052001426514" }]),
      "4052001426514",
      item({ name: "Birkenstock Arizona Essentials EVA Black", styleCode: "0129421/0129423", sizeLabel: "EU 44", sizeEu: "44" }),
    );
    expect(msg).toBeNull();
  });

  it("still flags another size under the same barcode (Speedgoat 7: EU 43 1/3 vs EU 44)", async () => {
    const msg = await itemCrossCheck(
      conn([{ name: "Hoka One One Speedgoat 7 Bay Leaf Sea Glass", styleId: "1171928-BFS", sizeEu: "44" }], []),
      "198605520563",
      item({ name: "Hoka One One Speedgoat 7 Bay Leaf Sea Glass", styleCode: "1171928-BFS", sizeLabel: "EU 43 1/3", sizeEu: "43 1/3" }),
    );
    expect(msg).toContain("EU 44");
  });

  it("still flags another colourway (Challenger 8 SPHL vs BSHD)", async () => {
    expect(stylesAgree("1168717-SPHL-38", "1168717-BSHD")).toBe(false);
    expect(stylesAgree("315122-001/CW2288-001", "CW2288-001")).toBe(true);
  });
});


describe("junk barcodes", () => {
  it("never turns an empty or all-zero code into lookups (junk STX_0000000000000 row taken as the market)", () => {
    expect(gtinLookupVariants("")).toEqual([]);
    expect(gtinLookupVariants("0000000000000")).toEqual([]);
    expect(gtinLookupVariants("00000000")).toEqual([]);
  });
  it("still pads a real code", () => {
    expect(gtinLookupVariants("883985393578")).toEqual(expect.arrayContaining(["883985393578", "0883985393578", "00883985393578"]));
  });
});

describe("EU size from the barcode", () => {
  it("takes the one size the catalogue rows agree on", () => {
    expect(agreedSizeEu(["41", "41", null])).toBe("41");
    expect(agreedSizeEu(["EU 40", "40"])).toBe("40");
    expect(agreedSizeEu(["42,5"])).toBe("42.5");
  });
  it("gives nothing when rows disagree or are empty", () => {
    expect(agreedSizeEu(["40", "40.5"])).toBeNull();
    expect(agreedSizeEu([null, ""])).toBeNull();
    expect(agreedSizeEu([])).toBeNull();
  });
});

describe("language editions under one barcode", () => {
  const en = "Pokémon – Mega Evolution – 30th Celebration (ME5.5) – Booster Bundle — Sprache: Englisch";
  const fr = "Pokémon TCG: 30e Anniversaire - Booster Bundle (FR)";
  it("reads the language as each source writes it", () => {
    expect(productLanguage(en)).toBe("anglais");
    expect(productLanguage(fr)).toBe("français");
    expect(productLanguage("Pokémon — Sprache: Französisch, Variation: Mew")).toBe("français");
    expect(productLanguage("Trick or Trade Booster Bundle (English, Booster Pack)")).toBe("anglais");
    expect(productLanguage("Nike Dunk Low Peach Cream (Women's)")).toBeNull();
    expect(productLanguage("2026 Pokémon Booster Bundle 2x Lot")).toBeNull();
  });
  it("makes the operator choose when two sources name two languages", () => {
    const rows = [cand({ source: "SUPPLIER_VARIANT", name: en, styleCode: null, sizeLabel: null, sizeEu: null }), cand({ source: "SUPPLIER_VARIANT", name: fr, styleCode: null, sizeLabel: null, sizeEu: null })];
    expect(namedLanguages(rows)).toEqual(["anglais", "français"]);
    expect(candidatesAgree(rows)).toBe(false);
  });
  it("warns on a known item whose language a supplier contradicts, and only then", async () => {
    const check = (name: string) => {
      let n = 0;
      const conn = { $queryRaw: async () => (n++ === 0 ? [] : [{ name: fr, sku: "10937", sizeRaw: null, providerKey: "WEL_196214145221" }]) } as any;
      return itemCrossCheck(conn, "196214145221", { id: "i", gtin: "196214145221", brand: null, name, styleCode: null, colorway: null, sizeSystem: null, sizeLabel: null, sizeEu: null, sizeUs: null } as any);
    };
    expect(await check(en)).toContain("langue : anglais à l'entrepôt, français");
    expect(await check(fr)).toBeNull();
  });
});
