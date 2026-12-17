import { describe, expect, it } from "vitest";
import {
  apparelLetterSize,
  buildStockxBuyUrl,
  buildStockxCheckoutBuyUrl,
  convertEuToUs,
  inferBrandFromTitle,
  isStockxOneSizeToken,
  preferPlainKickdbUsOverYouth,
  stockxCheckoutSizeToken,
  stockxSizeQueryFromKickdbLabel,
} from "@/lib/stockxAutoCheckout/sizeUsFallback";

describe("convertEuToUs", () => {
  it("maps Nike men EU → US", () => {
    expect(convertEuToUs("EU 42", { brand: "Nike", title: "Nike Dunk Low" })).toBe("8.5");
  });

  it("maps adidas men EU fractions", () => {
    const us = convertEuToUs("EU 42 2/3", {
      brand: "adidas",
      title: "adidas Handball Spezial",
    });
    expect(us).toBe("9");
  });

  it("infers brand from title", () => {
    expect(inferBrandFromTitle("Jordan 1 Retro High")).toBe("air jordan");
    expect(convertEuToUs("40.5", { title: "Air Jordan 1 Mid" })).toBeTruthy();
  });

  it("returns null when chart miss", () => {
    expect(convertEuToUs("EU 99", { brand: "Nike" })).toBeNull();
  });

  it("passthrough apparel letter sizes (no footwear chart)", () => {
    expect(convertEuToUs("S", { title: "Nike Tech Fleece Hoodie" })).toBe("S");
    expect(convertEuToUs("M", { title: "NOCTA Jacket" })).toBe("M");
    expect(convertEuToUs("US S", { title: "Travis Hoodie" })).toBe("S");
    expect(convertEuToUs("XL", { brand: "Nike" })).toBe("XL");
    expect(convertEuToUs("2XL", { brand: "Nike" })).toBe("2XL");
  });

  it("does not treat longsleeve as grade-school or map size 1 to 1Y", () => {
    expect(
      convertEuToUs("1", {
        title: "Kanye West Bully Longsleeve White",
        slug: "kanye-west-bully-longsleeve-white",
        assumeUsIfSmall: true,
      })
    ).toBe("1");
  });

  it("still maps a real GS title to a youth size token", () => {
    expect(convertEuToUs("36", { title: "Nike Dunk Low GS", brand: "Nike" })).toMatch(/Y$/);
  });

  it("appends W for women's footwear StockX deep-link (?size=8W)", () => {
    expect(
      convertEuToUs("EU 40", {
        brand: "adidas",
        title: "adidas Stan Smith Cloud White Off White Wonder White (Women's)",
      })
    ).toBe("8W");
  });
});

describe("apparelLetterSize", () => {
  it("passes through all letter sizes, case + whitespace normalized", () => {
    expect(apparelLetterSize("S")).toBe("S");
    expect(apparelLetterSize("m")).toBe("M");
    expect(apparelLetterSize(" L ")).toBe("L");
    expect(apparelLetterSize("xl")).toBe("XL");
    expect(apparelLetterSize("XS")).toBe("XS");
    expect(apparelLetterSize("xxl")).toBe("XXL");
    expect(apparelLetterSize("US S")).toBe("S");
    expect(apparelLetterSize("EU M")).toBe("M");
    expect(apparelLetterSize("2XL")).toBe("2XL");
  });

  it("returns null for footwear numeric / OS / junk (no false apparel match)", () => {
    expect(apparelLetterSize("42")).toBeNull();
    expect(apparelLetterSize("8.5")).toBeNull();
    expect(apparelLetterSize("36 2/3")).toBeNull();
    expect(apparelLetterSize("OS")).toBeNull();
    expect(apparelLetterSize("")).toBeNull();
    expect(apparelLetterSize(null)).toBeNull();
    expect(apparelLetterSize("Small")).toBeNull();
  });
});

describe("buildStockxBuyUrl", () => {
  it("appends size query", () => {
    expect(buildStockxBuyUrl("nike-dunk-low", "8.5")).toContain("?size=8.5");
  });

  it("appends apparel letter size query", () => {
    expect(buildStockxBuyUrl("nike-tech-fleece-hoodie", "S")).toContain("?size=S");
    expect(buildStockxBuyUrl("nocta-jacket", "M")).toContain("?size=M");
  });
});

describe("buildStockxCheckoutBuyUrl", () => {
  it("uses /buy/ path with size", () => {
    expect(buildStockxCheckoutBuyUrl("nike-dunk-low", "8.5")).toBe(
      "https://stockx.com/fr-fr/buy/nike-dunk-low?size=8.5"
    );
  });
});

describe("convertEuToUs assumeUsIfSmall", () => {
  // A brand with no chart (361 Degrees got one on 2026-12-17).
  const title = "John Geiger GF-01 Low";
  it("returns null without the flag when brand has no chart", () => {
    expect(convertEuToUs("11", { title })).toBeNull();
  });
  it("treats small numeric label as US when no chart hit", () => {
    expect(convertEuToUs("11", { title, assumeUsIfSmall: true })).toBe("11");
    expect(convertEuToUs("9.5", { title, assumeUsIfSmall: true })).toBe("9.5");
  });
  it("adds W suffix for women's titles", () => {
    expect(convertEuToUs("8", { title: "John Geiger Wmns GF-01", assumeUsIfSmall: true })).toBe("8W");
  });
  it("never treats an adult EU size as US", () => {
    expect(convertEuToUs("44", { title, assumeUsIfSmall: true })).toBeNull();
  });
  it("chart hit still wins", () => {
    expect(convertEuToUs("48", { title: "adidas Top Ten Hi", assumeUsIfSmall: true })).toBe("13");
  });
});

describe("stockxSizeQueryFromKickdbLabel", () => {
  it("keeps explicit toddler/child/youth suffixes", () => {
    expect(stockxSizeQueryFromKickdbLabel("US 6T")).toBe("6T");
    expect(stockxSizeQueryFromKickdbLabel("US 13C")).toBe("13C");
    expect(stockxSizeQueryFromKickdbLabel("US 6y")).toBe("6Y");
  });
  it("leaves existing forms alone; plain kids 'US 6' stays unresolved", () => {
    expect(stockxSizeQueryFromKickdbLabel("US M 7")).toBe("7");
    expect(stockxSizeQueryFromKickdbLabel("US W 8")).toBe("8W");
    expect(stockxSizeQueryFromKickdbLabel("US 6")).toBe(null);
  });
});

describe("preferPlainKickdbUsOverYouth (UGG Lowmel Sand Kids: StockX sizes 4, 6)", () => {
  it("replaces a chart youth token with KickDB's plain US size", () => {
    expect(preferPlainKickdbUsOverYouth("US 4", "4Y")).toBe("4");
    expect(preferPlainKickdbUsOverYouth("US 6", "6Y")).toBe("6");
  });
  it("leaves women's, men's, suffixed labels and missing labels alone", () => {
    expect(preferPlainKickdbUsOverYouth("US 8", "8W")).toBe("8W");
    expect(preferPlainKickdbUsOverYouth("US 9", "9")).toBe("9");
    expect(preferPlainKickdbUsOverYouth("US 6Y", "6Y")).toBe("6Y");
    expect(preferPlainKickdbUsOverYouth(null, "6Y")).toBe("6Y");
    expect(preferPlainKickdbUsOverYouth("US 6", null)).toBe(null);
  });
});

describe("one size checkout token", () => {
  it("drops OS / One Size / empty / bare US and keeps real sizes", () => {
    expect(isStockxOneSizeToken("OS")).toBe(true);
    expect(isStockxOneSizeToken("One Size")).toBe(true);
    expect(isStockxOneSizeToken("")).toBe(true);
    expect(isStockxOneSizeToken("US")).toBe(true);
    expect(isStockxOneSizeToken("42.5")).toBe(false);
    expect(isStockxOneSizeToken("S")).toBe(false);
    expect(isStockxOneSizeToken("8W")).toBe(false);
    expect(isStockxOneSizeToken("US 10")).toBe(false);
    expect(stockxCheckoutSizeToken(null, "OS")).toBeNull();
    expect(stockxCheckoutSizeToken("US", "OS")).toBeNull();
    expect(stockxCheckoutSizeToken(null, "42.5")).toBe("42.5");
    expect(stockxCheckoutSizeToken("8.5", "42")).toBe("8.5");
    expect(stockxCheckoutSizeToken("S", "S")).toBe("S");
    expect(buildStockxCheckoutBuyUrl("nike-pro-hyperwarm-hood-balaclava-white-black", null)).toBe(
      "https://stockx.com/fr-fr/buy/nike-pro-hyperwarm-hood-balaclava-white-black"
    );
  });
});

describe("Shopify sizes titled \"US 9\" (footwear with no EU chart)", () => {
  it("are the US size itself, with or without the small-number flag", () => {
    expect(convertEuToUs("US 9", { title: "John Geiger GF-01 Low" })).toBe("9");
    expect(convertEuToUs("US 10.5", { title: "John Geiger GF-01 Low", assumeUsIfSmall: true })).toBe("10.5");
    expect(convertEuToUs("US 8", { title: "John Geiger Wmns GF-01" })).toBe("8W");
  });
  it("never go through an EU chart", () => {
    // "US 16" is not EU 16 (a toddler size on kids charts).
    expect(convertEuToUs("US 16", { title: "Nike LeBron 21" })).toBe("16");
  });
});

describe("brand found by whole word in the title", () => {
  it("Anta is not inside Santa or Atlanta", () => {
    expect(inferBrandFromTitle("Anta KAI 1 Speed")).toBe("anta");
    expect(inferBrandFromTitle("Santa Cruz Classic Dot")).not.toBe("anta");
    expect(inferBrandFromTitle("Nike Dunk Low Atlanta")).toBe("nike");
  });
  it("new charts convert EU back to US for the buyer", () => {
    expect(convertEuToUs("42 1/3", { title: "Li-Ning Way of Wade 10" })).toBe("9");
    expect(convertEuToUs("43", { title: "Merrell Moab 3" })).toBe("9");
  });
});
