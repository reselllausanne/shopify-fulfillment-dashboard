import { describe, expect, it } from "vitest";
import type { BuyableOffer } from "@/lib/orderbook/buyElsewhere";
import { bestElsewhere } from "./elsewhere";

const offer = (o: Partial<BuyableOffer>): BuyableOffer => ({
  seller: "Shop",
  title: null,
  url: "https://shop.example/p",
  checkoutUrl: null,
  direct: false,
  verdict: "GTIN_IN_STOCK",
  price: 100,
  currency: "CHF",
  sizeSeen: null,
  evidence: "",
  isSelf: false,
  priceChf: 100,
  delivery: { CH: true, FR: null, source: "page" },
  ...o,
});

describe("bestElsewhere", () => {
  it("takes the cheapest sure offer delivered to CH or FR, shipping counted, within sale + 10 %", () => {
    const got = bestElsewhere(
      [
        offer({ seller: "Too dear", priceChf: 250 }),
        offer({ seller: "Unverified", verdict: "UNVERIFIED", priceChf: 90 }),
        offer({ seller: "Ships nowhere", priceChf: 90, delivery: { CH: false, FR: false, source: "shopify" } }),
        offer({ seller: "Unknown delivery", priceChf: 90, delivery: null }),
        offer({ seller: "Us", isSelf: true, priceChf: 80 }),
        offer({ seller: "France", priceChf: 200, shipChf: 15, delivery: { CH: false, FR: true, source: "shopify" } }),
        offer({ seller: "Swiss", priceChf: 210, checkoutUrl: "https://shop.example/cart/1:1" }),
      ],
      200
    );
    expect(got).toEqual({ seller: "Swiss", priceChf: 210, shipChf: null, url: "https://shop.example/cart/1:1", where: "CH" });
  });
  it("nothing without a sale price or a good offer", () => {
    expect(bestElsewhere([offer({})], null)).toBeNull();
    expect(bestElsewhere([offer({ priceChf: 300 })], 200)).toBeNull();
  });
});
