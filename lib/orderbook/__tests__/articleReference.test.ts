import { describe, expect, it } from "vitest";
import { hasReference, referenceKey, referencesOf, spacedReference, skuWithReference } from "@/lib/orderbook/articleReference";
import { exactOffers, findBuyableOffers, jsonLdMatch, jsonLdOffers, shopifyMatch, type BuyableOffer } from "@/lib/orderbook/buyElsewhere";

describe("the maker's reference (2026-12-30, #8265 Saint Laurent Bump)", () => {
  it("is written the way shops write it", () => {
    expect(spacedReference("75731900NAE9051")).toBe("757319 00NAE 9051");
    expect(spacedReference("757319-00NAE-9051")).toBe("757319 00NAE 9051");
    expect(spacedReference("JR4743")).toBe("JR4743");
    expect(spacedReference("DZ5485-612")).toBe("DZ5485-612");
    expect(referenceKey("757319 00nae 9051")).toBe("75731900NAE9051");
  });
  it("is read in our sku, size removed, one or several", () => {
    expect(referencesOf("75731900NAE9051-42", "42")).toEqual(["75731900NAE9051"]);
    expect(referencesOf("JR4743-43 1/3", "43 1/3")).toEqual(["JR4743"]);
    expect(referencesOf("687995WIC939061/687995WIDN59061-38", "38")).toEqual(["687995WIC939061", "687995WIDN59061"]);
  });
  it("a generated id, a supplier key or no sku is no reference", () => {
    expect(referencesOf("6da67f48-4047-4471-b74a-f10a9b5246df-L", "L")).toEqual([]);
    expect(referencesOf("STX_195719875732", null)).toEqual([]);
    expect(referencesOf(null, "42")).toEqual([]);
  });
  it("is recognised in a text, never inside another code", () => {
    expect(hasReference("https://x.com/products/bump-757319-00nae-9051", ["75731900NAE9051"])).toBe(true);
    expect(hasReference("ref. 75731900NAE9051", ["75731900NAE9051"])).toBe(true);
    expect(hasReference("adidas JR5743", ["JR4743"])).toBe(false);
    expect(hasReference("XJR47431", ["JR4743"])).toBe(false);
    expect(hasReference("anything", [])).toBe(false);
  });
});

describe("an offer that carries our reference", () => {
  const want = { gtin: null, name: "Saint Laurent Bump Low-Top Sneakers White", size: "42", refs: ["75731900NAE9051"] };
  const product = { title: "Baskets Bump", handle: "baskets-bump-757319-00nae-9051", variants: [{ id: 1, option1: "41", available: true, price: 62400 }, { id: 2, option1: "42", available: true, price: 62400 }] };
  it("is our article whatever its title, in our size only", () => {
    expect(shopifyMatch(product, want)).toMatchObject({ verdict: "SIZE_IN_STOCK", sizeSeen: "42", sameRef: true });
    expect(shopifyMatch({ ...product, variants: product.variants.slice(0, 1) }, want)).toBeNull();
    expect(shopifyMatch(product, { ...want, refs: [] })).toBeNull();
  });
  it("is found in the structured data through sku or mpn", () => {
    const html = `<script type="application/ld+json">{"@type":"Product","name":"Low sneakers","mpn":"757319 00NAE 9051","offers":{"@type":"Offer","price":"500","priceCurrency":"EUR","availability":"https://schema.org/InStock","itemOffered":{"@type":"Product","size":"42"}}}</script>`;
    expect(jsonLdMatch(jsonLdOffers(html), want)).toMatchObject({ verdict: "SIZE_IN_STOCK", sameRef: true });
  });
  it("is shown without a barcode; with a barcode the rule stays « same barcode only »", () => {
    const o = { seller: "x", title: "Baskets Bump", url: "https://x.com", checkoutUrl: null, direct: true, verdict: "SIZE_IN_STOCK", price: 1, currency: "CHF", sizeSeen: "42", evidence: "", isSelf: false, sameRef: true } satisfies BuyableOffer;
    expect(exactOffers([o], want)).toHaveLength(1);
    expect(exactOffers([{ ...o, sameRef: undefined }], want)).toHaveLength(0);
    expect(exactOffers([o], { gtin: "4068811334116", name: want.name })).toHaveLength(0);
  });
  it("a shop closed to robots is a page to open, never a proof", async () => {
    const fetcher = async (url: string) => {
      const u = new URL(url);
      if (u.host !== "serpapi.com") return new Response("Access Denied", { status: 403 });
      const web = u.searchParams.get("engine") === "google" ? { organic_results: [{ link: "https://www.shop.example/p/JR4743.html", source: "Shop", title: "Megaride S2" }, { link: "https://other.example/p/JR5743.html", source: "Other", title: "Megaride" }] } : { shopping_results: [] };
      return new Response(JSON.stringify(web), { status: 200 });
    };
    const r = await findBuyableOffers({ gtin: null, name: "adidas Megaride S2", sizeLabel: "43 1/3", sku: "JR4743-43 1/3" }, { fetch: fetcher, serpKey: "k", rates: { CHF: 1 } });
    expect(r.offers).toHaveLength(1);
    expect(r.offers[0]).toMatchObject({ seller: "Shop", verdict: "UNVERIFIED", price: null, sameRef: true });
  });
  it("Google is asked for the reference, spaced and glued, and its page is read", async () => {
    const asked: string[] = [];
    const answer = (body: unknown, type = "application/json") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "content-type": type } });
    const fetcher = async (url: string) => {
      const u = new URL(url);
      if (u.host === "serpapi.com") {
        if (u.searchParams.get("engine") !== "google") return answer({ shopping_results: [] });
        asked.push(u.searchParams.get("q") ?? "");
        return answer({ organic_results: [{ link: "https://shop.example/products/baskets-bump-757319-00nae-9051", source: "Shop", title: "Baskets Bump" }] });
      }
      if (u.pathname.endsWith(".js")) return answer(product);
      if (u.pathname === "/meta.json") return answer({ ships_to_countries: ["CH", "FR"] });
      return answer(`<html><script src="https://cdn.shopify.com/a.js"></script>Shopify.currency = {"active":"CHF"}</html>`, "text/html");
    };
    const r = await findBuyableOffers({ gtin: null, name: want.name, sizeLabel: "42", sku: "75731900NAE9051-42" }, { fetch: fetcher, serpKey: "k", rates: { CHF: 1 } });
    expect(asked).toEqual([`"757319 00NAE 9051"`, "Saint Laurent 757319 00NAE 9051", `"75731900NAE9051"`]);
    expect(r.offers[0]).toMatchObject({ seller: "Shop", sameRef: true, verdict: "SIZE_IN_STOCK", price: 624 });
  });
});

describe("skuWithReference", () => {
  const db = (supplierSku: string | null, seen: object[] = []) => ({ supplierVariant: { findFirst: async (a: object) => (seen.push(a), supplierSku ? { supplierSku } : null) } });
  it("keeps the unit's own reference without asking the database", async () => {
    const seen: object[] = [];
    expect(await skuWithReference(db("OTHER123", seen), { sku: "JR4743-43 1/3", gtin: "4068811334116", size: "43 1/3" })).toBe("JR4743-43 1/3");
    expect(seen).toHaveLength(0);
  });
  it("a Galaxus line takes the reference of its barcode, leading zero or not", async () => {
    const seen: object[] = [];
    expect(await skuWithReference(db("JR4743", seen), { sku: "STX_4068811334116", gtin: "0195719875732", size: "40" })).toBe("JR4743");
    expect(JSON.stringify(seen[0])).toContain('"195719875732"');
  });
  it("nothing found or a database error changes nothing", async () => {
    expect(await skuWithReference(db(null), { sku: "STX_1", gtin: "4068811334116" })).toBe("STX_1");
    expect(await skuWithReference({ supplierVariant: { findFirst: async () => { throw new Error("down"); } } }, { sku: null, gtin: "4068811334116" })).toBeNull();
  });
});
