import { describe, expect, it } from "vitest";
import { countriesFromEnv, deliversChOrFr, deliveryFromCountries, findBuyableOffers, jsonLdOffers, shippingOf } from "../buyElsewhere";
import { currencyOfPriceText, ratesFromEcbXml, toChf } from "@/lib/fx/chf";

const RATES = { CHF: 1, EUR: 0.94, USD: 0.8, GBP: 1.1 };

/** Like sportiptop.com (2026-12-19): a product in an @graph, offers in USD, shipping per country. */
const sportiptopLike = (gtin: string | null) => `<html><script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "Organization", name: "SporTipTop" },
    {
      "@type": "Product",
      name: "UGG Women's Adirondack III Fluff Leather Boots White",
      ...(gtin ? { gtin13: gtin } : {}),
      size: "40",
      offers: {
        "@type": "Offer",
        price: "241",
        priceCurrency: "USD",
        availability: "https://schema.org/InStock",
        shippingDetails: [
          { "@type": "OfferShippingDetails", shippingDestination: { "@type": "DefinedRegion", addressCountry: "US" }, shippingRate: { "@type": "MonetaryAmount", value: 0, currency: "USD" } },
          { "@type": "OfferShippingDetails", shippingDestination: [{ "@type": "DefinedRegion", addressCountry: "CH" }, { "@type": "DefinedRegion", addressCountry: "FR" }], shippingRate: { "@type": "MonetaryAmount", value: 25, currency: "USD" } },
        ],
      },
    },
  ],
})}</script></html>`;

describe("delivery and francs", () => {
  it("reads the countries and the shipping price an offer publishes", () => {
    const [o] = jsonLdOffers(sportiptopLike(null));
    expect(o.shipsTo).toEqual(["US", "CH", "FR"]);
    expect(o.shipRates?.CH).toEqual({ value: 25, currency: "USD" });
    expect(shippingOf({}).countries).toBeNull();
  });
  it("turns a country list into CH / FR", () => {
    expect(deliveryFromCountries(["us", "ch"], "shopify")).toEqual({ CH: true, FR: false, source: "shopify" });
    expect(deliveryFromCountries([], "page")).toBeNull();
    expect(deliversChOrFr({ CH: false, FR: true, source: "page" })).toBe(true);
    expect(deliversChOrFr(null)).toBe(false);
  });
  it("converts at the ECB rate", () => {
    const rates = ratesFromEcbXml(`<Cube><Cube time='2026-12-18'><Cube currency='USD' rate='1.2'/><Cube currency='CHF' rate='0.96'/></Cube></Cube>`)!;
    expect(rates.CHF).toBe(1);
    expect(rates.EUR).toBeCloseTo(0.96);
    expect(rates.USD).toBeCloseTo(0.8);
    expect(toChf(100, "usd", rates)).toBe(80);
    expect(toChf(100, null, rates)).toBeNull();
    expect(currencyOfPriceText("€120,00")).toBe("EUR");
    expect(currencyOfPriceText("CHF 150.–")).toBe("CHF");
    expect(currencyOfPriceText("$99.00")).toBe("USD");
  });
  it("searches the countries of the env, ours by default", () => {
    expect(countriesFromEnv({})).toContain("fr");
    expect(countriesFromEnv({ BUY_ELSEWHERE_COUNTRIES: "CH, de,xx1" })).toEqual(["ch", "de"]);
  });
});

describe("wide search", () => {
  const asked: string[] = [];
  const fake = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === "serpapi.com") {
      const gl = u.searchParams.get("gl")!;
      asked.push(`${u.searchParams.get("engine")}:${gl}`);
      if (u.searchParams.get("engine") !== "google_shopping") return Response.json({});
      if (gl === "us")
        return Response.json({ shopping_results: [{ title: "UGG Adirondack III Fluff Leather White", source: "SporTipTop", link: "https://www.sportiptop.example/product.asp?itemId=1", extracted_price: 241, price: "$241.00" }] });
      if (gl === "de")
        return Response.json({ shopping_results: [{ title: "UGG Adirondack III Fluff Leather White", source: "Schuh DE", link: "https://schuh.example/p/1", extracted_price: 199, price: "199,00 €" }] });
      return Response.json({ shopping_results: [] });
    }
    if (u.hostname === "www.sportiptop.example") return new Response(sportiptopLike("195719875732"), { headers: { "content-type": "text/html" } });
    if (u.hostname === "schuh.example") return new Response(`<html><script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "UGG Adirondack III Fluff Leather White", gtin13: "195719875732", offers: { "@type": "Offer", price: 199, priceCurrency: "EUR", availability: "InStock" } })}</script></html>`);
    return new Response("", { status: 404 });
  };

  it("asks every country, reads each page, gives CHF and the delivery proof", async () => {
    const r = await findBuyableOffers(
      { gtin: "195719875732", name: "UGG Adirondack III Fluff Leather White (Women's)", sizeLabel: "40" },
      { fetch: fake as never, serpKey: "k", deep: false, countries: ["ch", "fr", "de", "us"], rates: RATES }
    );
    expect(asked.filter((a) => a.startsWith("google_shopping")).sort()).toEqual(["google_shopping:ch", "google_shopping:de", "google_shopping:fr", "google_shopping:us"]);
    const spt = r.offers.find((o) => o.seller === "SporTipTop")!;
    expect(spt).toMatchObject({ verdict: "GTIN_IN_STOCK", price: 241, currency: "USD", priceChf: 192.8, shipChf: 20, delivery: { CH: true, FR: true, source: "page" } });
    // The German shop says nothing and Google showed it only to German buyers: delivery unknown.
    const de = r.offers.find((o) => o.seller === "Schuh DE")!;
    expect(de).toMatchObject({ priceChf: 187.06, delivery: null });
    expect(r.listings.find((l) => l.seller === "Schuh DE")?.priceChf).toBe(187.06);
  });
});
