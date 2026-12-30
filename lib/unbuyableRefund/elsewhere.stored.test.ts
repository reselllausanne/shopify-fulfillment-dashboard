import { expect, it, vi } from "vitest";
import type { BuyableOffer } from "@/lib/orderbook/buyElsewhere";

const offer = (o: Partial<BuyableOffer>): BuyableOffer => ({ seller: "Shop", title: null, url: "https://shop.example/p", checkoutUrl: null, direct: false, verdict: "GTIN_IN_STOCK", price: 100, currency: "CHF", sizeSeen: null, evidence: "", isSelf: false, priceChf: 100, delivery: { CH: true, FR: true, source: "shopify" }, ...o });
/** What the store held on 2026-12-30 for order #8234, a JR4743. */
const stored = [
  offer({ seller: "Overkicks", title: "Adidas Megaride S2 Core Black Grey Five", priceChf: 189 }),
  offer({ seller: "Select Store", title: "adidas Megaride S2 Black Hi-Res Blue | JR5743", priceChf: 143.25, verdict: "SIZE_IN_STOCK" }),
];
vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/orderbook/buyElsewhereStore", () => ({ whereToBuyKey: () => "k", readFreshSearch: async () => ({ offers: stored }), recordSearch: async () => null }));

it("a stored search gives the same barcode only, never another colour of the model", async () => {
  const { bestElsewhere, searchElsewhere } = await import("./elsewhere");
  const r = await searchElsewhere({ gtin: "4068811334116", name: "adidas Megaride S2 Core Black Grey Five", size: "43 1/3" }, false);
  expect(r!.offers.map((o) => o.seller)).toEqual(["Overkicks"]);
  // 189 is over the sale (158) + 10 %: nothing to announce.
  expect(bestElsewhere(r!.offers, 158)).toBeNull();
});
