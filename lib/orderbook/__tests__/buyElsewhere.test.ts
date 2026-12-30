import { describe, expect, it } from "vitest";
import {
  cartUrl,
  findBuyableOffers,
  gtinKey,
  isNoiseHost,
  jsonLdMatch,
  jsonLdOffers,
  looksLikeArticle,
  parseSize,
  rankOffers,
  sameGtin,
  shopifyHandle,
  shopifyMatch,
  sizeFromName,
  sizeMatch,
  merchantLink,
  unwrapGoogleLink,
  type BuyableOffer,
  type ShopifyProduct, exactOffers } from "../buyElsewhere";

describe("barcodes", () => {
  it("reads the same article behind an EAN-13, a UPC-12 and a GTIN-14", () => {
    expect(gtinKey("0199259836284")).toBe("199259836284");
    expect(gtinKey("199259836284")).toBe("199259836284");
    expect(gtinKey("00199259836284")).toBe("199259836284");
    expect(sameGtin("0199259836284", "199259836284")).toBe(true);
    expect(sameGtin("199259836284", "199259836285")).toBe(false);
    expect(gtinKey("1234")).toBeNull();
    expect(gtinKey("")).toBeNull();
  });
});

describe("sizes", () => {
  it("reads our labels", () => {
    expect(parseSize("40.5")).toEqual({ kind: "num", scale: null, gender: null, value: 40.5 });
    expect(parseSize("39 1/3")).toEqual({ kind: "num", scale: null, gender: null, value: 39.33 });
    expect(parseSize("US W 8")).toEqual({ kind: "num", scale: "US", gender: "W", value: 8 });
    expect(parseSize("EU 42")).toEqual({ kind: "num", scale: "EU", gender: null, value: 42 });
    expect(parseSize("7Y")).toEqual({ kind: "num", scale: null, gender: "Y", value: 7 });
    expect(parseSize("M")).toEqual({ kind: "alpha", value: "m" });
    expect(parseSize("One Size")).toEqual({ kind: "alpha", value: "os" });
    expect(parseSize("42 - 46")).toEqual({ kind: "alpha", value: "42-46" });
    expect(parseSize("Women's")).toBeNull();
    expect(parseSize("Light Oatmeal")).toBeNull();
  });

  it("finds the size at the end of an article name, never the gender", () => {
    expect(sizeFromName("Puma Speedcat Wedge Totally Taupe Chocolate (Women's) (38.5)")).toBe("38.5");
    expect(sizeFromName("Arc'teryx Bird Head Toque (One size)")).toBe("One size");
    expect(sizeFromName("Nike Air Max (Women's)")).toBeNull();
    expect(sizeFromName("Saucony ProGrid Omni 9 Black (42)")).toBe("42");
  });

  it("matches a shop's option value to our size, in the same scale", () => {
    expect(sizeMatch("40.5", "40,5")).toBe("40.5");
    expect(sizeMatch("40.5", "EU 40 1/2")).toBe("EU 40 1/2");
    expect(sizeMatch("40.5", "40.5")).toBe("40.5");
    expect(sizeMatch("39 1/3", "39⅓")).toBe("39⅓");
    expect(sizeMatch("42 2/3", "EU 42 2/3 / US 9")).toBe("EU 42 2/3");
    expect(sizeMatch("US W 8", "US W 8 / EU 39 / UK 5.5")).toBe("US W 8");
    expect(sizeMatch("US 9", "9 US")).toBe("9 US");
    expect(sizeMatch("US 9", "EU 42.5 / UK 8 / US 9")).toBe("US 9");
    expect(sizeMatch("38.5", "EU 38.5 - US W 8")).toBe("EU 38.5");
    expect(sizeMatch("M", "Medium")).toBe("Medium");
    expect(sizeMatch("One Size", "Taille unique")).toBe("Taille unique");
    expect(sizeMatch("42 - 46", "42-46")).toBe("42-46");
  });

  it("refuses another scale, another gender, or a bare number when ours is US", () => {
    expect(sizeMatch("US W 8", "US M 8")).toBeNull();
    expect(sizeMatch("US W 8", "EU 38")).toBeNull();
    expect(sizeMatch("US 9", "UK 9")).toBeNull();
    expect(sizeMatch("US 9", "9")).toBeNull(); // a bare number in a Swiss shop is EU
    expect(sizeMatch("40.5", "US 40.5")).toBeNull();
    expect(sizeMatch("40.5", "41")).toBeNull();
    expect(sizeMatch("40.5", "EU 40")).toBeNull();
    expect(sizeMatch("L", "XL")).toBeNull();
    expect(sizeMatch(null, "40.5")).toBeNull();
    expect(sizeMatch("40.5", "Chocolate")).toBeNull();
  });
});

describe("article names", () => {
  it("keeps titles that carry the brand and most of the words", () => {
    expect(looksLikeArticle("Puma Speedcat Wedge Totally Taupe Chocolate (Women's)", "PUMA Speedcat Wedge Wns Totally Taupe-Chocolate")).toBe(true);
    expect(looksLikeArticle("Puma Speedcat Wedge Totally Taupe Chocolate (Women's)", "WSU Industrials")).toBe(false);
    expect(looksLikeArticle("Puma Speedcat Wedge Totally Taupe Chocolate (Women's)", "Nike Speedcat Chocolate")).toBe(false);
  });
});

const PRODUCT: ShopifyProduct = {
  id: 1,
  title: "Puma Speedcat Wedge Totally Taupe Chocolate (W)",
  handle: "puma-speedcat-wedge",
  variants: [
    { id: 101, title: "EU 38", option1: "EU 38", barcode: "199259836277", available: true, price: 12900 },
    { id: 102, title: "EU 38.5", option1: "EU 38.5", barcode: "199259836284", available: true, price: 12900 },
    { id: 103, title: "EU 39", option1: "EU 39", barcode: "199259836291", available: false, price: 12900 },
  ],
};

describe("Shopify variants", () => {
  it("buys the variant with our barcode when it is in stock", () => {
    const m = shopifyMatch(PRODUCT, { gtin: "0199259836284", name: "Puma Speedcat Wedge Totally Taupe Chocolate", size: "38.5" });
    expect(m?.verdict).toBe("GTIN_IN_STOCK");
    expect(m?.variant.id).toBe(102);
    expect(m?.sizeSeen).toBe("EU 38.5");
    expect(cartUrl("https://shop.example", 102)).toBe("https://shop.example/cart/102:1");
  });
  it("says sold out when the barcode is there but not the stock, and never falls back to another size", () => {
    const m = shopifyMatch(PRODUCT, { gtin: "199259836291", name: "Puma Speedcat Wedge Totally Taupe Chocolate", size: "39" });
    expect(m?.verdict).toBe("SOLD_OUT");
  });
  it("falls back to the size when the shop has no barcodes, only for our article", () => {
    const bare: ShopifyProduct = { ...PRODUCT, variants: PRODUCT.variants!.map((v) => ({ ...v, barcode: null })) };
    const m = shopifyMatch(bare, { gtin: "199259836284", name: "Puma Speedcat Wedge Totally Taupe Chocolate", size: "38.5" });
    expect(m?.verdict).toBe("SIZE_IN_STOCK");
    expect(m?.variant.id).toBe(102);
    expect(shopifyMatch(bare, { gtin: "199259836284", name: "Puma Speedcat Wedge Totally Taupe Chocolate", size: "39" })).toBeNull();
    expect(shopifyMatch({ ...bare, title: "Nike Dunk Low" }, { gtin: "199259836284", name: "Puma Speedcat Wedge Totally Taupe Chocolate", size: "38.5" })).toBeNull();
  });
  it("reads cents from the .js endpoint and decimals from the .json one", () => {
    expect(shopifyMatch({ ...PRODUCT, variants: [{ id: 1, barcode: "199259836284", available: true, price: "129.00" }] }, { gtin: "199259836284", name: "x", size: null })?.variant.price).toBe("129.00");
    expect(shopifyHandle("https://shop.example/en/products/puma-speedcat-wedge?variant=102")).toBe("puma-speedcat-wedge");
    expect(shopifyHandle("https://shop.example/collections/all")).toBeNull();
  });
});

const LD_PAGE = `<html><head>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Puma Speedcat Wedge Totally Taupe Chocolate","url":"https://other.example/p/123",
"offers":[{"@type":"Offer","gtin13":"0199259836284","price":"139.90","priceCurrency":"CHF","availability":"https://schema.org/InStock","url":"https://other.example/p/123?size=385"},
{"@type":"Offer","gtin13":"0199259836291","price":"139.90","priceCurrency":"CHF","availability":"https://schema.org/OutOfStock","url":"https://other.example/p/123?size=39"}]}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"ProductGroup","name":"Nike Mind 001 Slide Black Chrome","hasVariant":[
{"@type":"Product","name":"Nike Mind 001 Slide Black Chrome","size":"EU 42.5","offers":{"@type":"Offer","price":149,"priceCurrency":"CHF","availability":"InStock","url":"https://other.example/p/456?v=425"}},
{"@type":"Product","name":"Nike Mind 001 Slide Black Chrome","size":"EU 43","offers":{"@type":"Offer","price":149,"priceCurrency":"CHF","availability":"OutOfStock","url":"https://other.example/p/456?v=43"}}]}]}</script>
</head><body>199259836284</body></html>`;

describe("structured data", () => {
  it("reads offers with their barcodes, sizes and stock, through arrays, @graph and variants", () => {
    const offers = jsonLdOffers(LD_PAGE);
    expect(offers).toHaveLength(4);
    expect(offers[0]).toMatchObject({ price: 139.9, currency: "CHF", inStock: true, gtins: ["199259836284"] });
    expect(offers[2].sizes).toContain("EU 42.5");
  });
  it("buys the same barcode in stock, else our size in stock", () => {
    const offers = jsonLdOffers(LD_PAGE);
    const g = jsonLdMatch(offers, { gtin: "199259836284", name: "Puma Speedcat Wedge Totally Taupe Chocolate", size: "38.5" });
    expect(g?.verdict).toBe("GTIN_IN_STOCK");
    expect(g?.offer.url).toBe("https://other.example/p/123?size=385");
    expect(jsonLdMatch(offers, { gtin: "199259836291", name: "Puma Speedcat Wedge", size: "39" })?.verdict).toBe("SOLD_OUT");
    const s = jsonLdMatch(offers, { gtin: "198488779720", name: "Nike Mind 001 Slide Black Chrome", size: "42.5" });
    expect(s?.verdict).toBe("SIZE_IN_STOCK");
    expect(s?.offer.url).toBe("https://other.example/p/456?v=425");
    expect(jsonLdMatch(offers, { gtin: "198488779720", name: "Nike Mind 001 Slide Black Chrome", size: "43" })).toBeNull();
  });
});

describe("links", () => {
  it("unwraps Google redirects and drops marketplaces and comparators", () => {
    expect(unwrapGoogleLink("https://www.google.com/url?q=https://shop.example/products/x&sa=U")).toBe("https://shop.example/products/x");
    expect(unwrapGoogleLink("https://www.google.com/shopping/product/123")).toBeNull();
    // A Google shopping page is never offered as the shop's link (it lands on the consent wall).
    expect(merchantLink("https://www.google.com/search?ibp=oshop&q=adidas&prds=productid:1")).toBeNull();
    expect(merchantLink("https://consent.google.com/m?continue=https://www.google.com/search")).toBeNull();
    expect(merchantLink("https://www.google.com/url?q=https://shop.example/products/x&sa=U")).toBe("https://shop.example/products/x");
    expect(merchantLink("https://shop.example/products/x")).toBe("https://shop.example/products/x");
    expect(unwrapGoogleLink("https://shop.example/products/x")).toBe("https://shop.example/products/x");
    expect(isNoiseHost("stockx.com")).toBe(true);
    expect(isNoiseHost("amazon.de")).toBe(true);
    expect(isNoiseHost("toppreise.ch")).toBe(true);
    expect(isNoiseHost("ochsnershoes.ch")).toBe(false);
  });
  it("ranks sure offers first, then by price", () => {
    const o = (verdict: BuyableOffer["verdict"], price: number | null, seller: string): BuyableOffer => ({ seller, title: null, url: "", checkoutUrl: null, direct: false, verdict, price, currency: "CHF", sizeSeen: null, evidence: "", isSelf: false });
    const r = rankOffers([o("UNVERIFIED", 50, "c"), o("SIZE_IN_STOCK", 120, "b"), o("GTIN_IN_STOCK", 150, "a2"), o("GTIN_IN_STOCK", 130, "a1"), o("GTIN_IN_STOCK", null, "a3")]);
    expect(r.map((x) => x.seller)).toEqual(["a1", "a2", "a3", "b", "c"]);
  });
});

describe("the whole search, with a pretend Google and two pretend shops", () => {
  const SHOP_HTML = `<html><head><script src="https://cdn.shopify.com/s/files/1/x/theme.js"></script><script>Shopify.currency = {"active":"CHF","rate":"1.0"};</script></head><body>Puma</body></html>`;
  const fakeFetch = async (url: string): Promise<Response> => {
    const u = new URL(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const html = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    if (u.hostname === "serpapi.com") {
      const engine = u.searchParams.get("engine");
      if (engine === "google_shopping") {
        return json({
          shopping_results: [
            { title: "PUMA Speedcat Wedge Wns Totally Taupe Chocolate", source: "Shop Example", link: "https://www.google.com/url?q=https://shop.example/products/puma-speedcat-wedge", extracted_price: 129 },
            { title: "WSU Industrials", source: "Nobody", link: "https://nobody.example/x", extracted_price: 2.82 },
            { title: "Puma Speedcat Wedge Chocolate", source: "StockX", link: "https://stockx.com/puma", extracted_price: 95 },
          ],
        });
      }
      if (engine === "google") return json({ organic_results: [{ link: "https://other.example/p/123", title: "Puma Speedcat Wedge" }, { link: "https://www.ebay.ch/itm/1", title: "ebay" }] });
      return json({});
    }
    if (u.hostname === "shop.example") {
      if (u.pathname === "/products/puma-speedcat-wedge") return html(SHOP_HTML);
      if (u.pathname === "/products/puma-speedcat-wedge.js") return json(PRODUCT);
    }
    if (u.hostname === "other.example" && u.pathname === "/p/123") return html(LD_PAGE);
    return new Response("not found", { status: 404 });
  };

  it("returns the cart link of the shop that has our barcode in stock, and the structured offer of the other", async () => {
    const r = await findBuyableOffers({ gtin: "199259836284", name: "Puma Speedcat Wedge Totally Taupe Chocolate (Women's) (38.5)", sizeLabel: null }, { fetch: fakeFetch, serpKey: "test", deep: false });
    expect(r.size).toBe("38.5");
    expect(r.query).toBe("Puma Speedcat Wedge Totally Taupe Chocolate");
    expect(r.dropped).toBe(1);
    expect(r.listings.map((l) => l.seller)).toEqual(["StockX", "Shop Example"]);
    expect(r.checked).toBe(2);
    expect(r.offers).toHaveLength(2);
    expect(r.offers[0]).toMatchObject({ seller: "Shop Example", verdict: "GTIN_IN_STOCK", checkoutUrl: "https://shop.example/cart/102:1", direct: true, price: 129, currency: "CHF", sizeSeen: "EU 38.5" });
    expect(r.offers[1]).toMatchObject({ seller: "other.example", verdict: "GTIN_IN_STOCK", checkoutUrl: "https://other.example/p/123?size=385", direct: false, price: 139.9, currency: "CHF" });
  });

  it("without a SerpAPI key, only asks the shops it knows", async () => {
    const r = await findBuyableOffers({ gtin: "199259836284", name: "Puma Speedcat Wedge (38.5)", sizeLabel: null }, { fetch: fakeFetch, serpKey: null, shops: ["shop.example"] });
    expect(r.notes[0]).toContain("SerpAPI");
    expect(r.checked).toBe(0); // the pretend shop has no storefront search
    expect(r.offers).toHaveLength(0);
  });
});

describe("Google Shopping listings", () => {
  const fakeSerp = async (url: string) => {
    const u = new URL(url);
    if (u.hostname !== "serpapi.com") return new Response("", { status: 404 });
    if (u.searchParams.get("engine") === "google_immersive_product")
      return Response.json({ product_results: { stores: [{ name: "Reversible", link: "https://reversible.example/p/forum" }] } });
    if (u.searchParams.get("engine") === "google_shopping")
      return Response.json({
        shopping_results: [
          { title: "adidas Forum Luxe Low White", source: "StockX", extracted_price: 90, product_link: "https://www.google.com/shopping/product/1" },
          { title: "adidas Forum Luxe Low White", source: "StockX - Europe", extracted_price: 95, product_link: "https://www.google.com/shopping/product/2" },
          { title: "adidas Forum Luxe Low White", source: "HypedStuff", extracted_price: 50 },
          { title: "adidas Forum Luxe Low White", source: "Reversible", extracted_price: 61, immersive_product_page_token: "t1" },
          { title: "adidas Forum Luxe Low White", source: "Quiet Shop", extracted_price: 70 },
        ],
      });
    return Response.json({});
  };

  it("keeps one line per shop, never HypedStuff, and always a link", async () => {
    const r = await findBuyableOffers({ gtin: null, name: "adidas Forum Luxe Low White", sizeLabel: "42" }, { fetch: fakeSerp, serpKey: "test" });
    expect(r.listings.map((l) => [l.seller, l.priceChf, Boolean(l.searchLink)])).toEqual([["Reversible", 61, false], ["Quiet Shop", 70, true], ["StockX", 90, true]]);
    expect(r.listings[0].url).toBe("https://reversible.example/p/forum");
    expect(r.listings[1].url).toContain("https://duckduckgo.com/?q=Quiet%20Shop");
    expect(r.listings[2].url).toBe("https://stockx.com/search?s=adidas%20Forum%20Luxe%20Low%20White");
  });
});

describe("exactOffers", () => {
  const offer = (verdict: "GTIN_IN_STOCK" | "SIZE_IN_STOCK" | "UNVERIFIED", title: string) =>
    ({ seller: title, title, url: "", checkoutUrl: null, direct: false, verdict, price: null, currency: null, sizeSeen: null, evidence: "", isSelf: false });
  const offers = [offer("GTIN_IN_STOCK", "a"), offer("SIZE_IN_STOCK", "Saucony ProGrid Omni 9 Silver Pink"), offer("SIZE_IN_STOCK", "Saucony ProGrid Omni 9 St. Valentine"), offer("UNVERIFIED", "b")];

  it("shows barcode matches only when the article has a barcode", () => {
    expect(exactOffers(offers, { gtin: "195021032878", name: "Saucony ProGrid Omni 9 Silver Pink" }).map((o) => o.title)).toEqual(["a", "b"]);
  });

  it("never lists our own shop as a place to buy", () => {
    expect(exactOffers([{ ...offer("GTIN_IN_STOCK", "us"), isSelf: true }, offers[0]], { gtin: "673419409858", name: "x" }).map((o) => o.title)).toEqual(["a"]);
    expect(exactOffers([{ ...offer("SIZE_IN_STOCK", "x"), isSelf: true }], { gtin: null, name: "x" })).toEqual([]);
  });

  it("without a barcode, asks for every word of the name", () => {
    expect(exactOffers(offers, { gtin: null, name: "Saucony ProGrid Omni 9 Silver Pink" }).map((o) => o.title)).toEqual(["Saucony ProGrid Omni 9 Silver Pink"]);
  });
});
