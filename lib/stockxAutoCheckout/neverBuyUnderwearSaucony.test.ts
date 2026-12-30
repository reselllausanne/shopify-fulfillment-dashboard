import { describe, expect, it } from "vitest";
import { isNeverBuyStockx } from "@/lib/stockxAutoCheckout/neverBuyStockx";
import { isClearlyNotStockxBuyable } from "@/lib/stockxAutoCheckout/nonStockxBuyable";

describe("never buy underwear and socks", () => {
  it.each([
    "Supreme Hanes Socks (4 Pack) Black",
    "Supreme Hanes Crew Socks (4 Pack) Heather Grey",
    "Supreme Hanes Boxer Briefs (4 Pack) Black",
    "Calvin Klein Boxers 3 Pack",
    "Slip Homme Noir",
    "Chaussettes Nike Everyday",
  ])("blocks %s", (title) => {
    expect(isNeverBuyStockx({ title }).label).toBe("underwear_socks");
    expect(isClearlyNotStockxBuyable({ title }).notBuyable).toBe(true);
  });

  it.each([
    "Vans Classic Slip-On (44.5)",
    "Ugg Tazz Slipper Mustard Seed (Women's) (40)",
    "Puma Slipstream Lo MMQ Aubergine (43)",
    "Nike Sock Dart Black White",
    "Balenciaga Speed Sock Trainer Black",
  ])("keeps %s buyable", (title) => {
    expect(isNeverBuyStockx({ title }).blocked).toBe(false);
  });
});

describe("a sock written in the singular", () => {
  it("is still a sock when the title says crew, ankle or quarter", () => {
    expect(isNeverBuyStockx({ title: "Alo Yoga Alo Unisex Half-Crew Throwback Sock Black/White (Single pack, M)" })).toMatchObject({ blocked: true, label: "underwear_socks" });
  });
});

describe("never buy Saucony ProGrid Omni 9 Black Silver Grey", () => {
  it("blocks by title, style and GTIN", () => {
    expect(isNeverBuyStockx({ title: "Saucony ProGrid Omni 9 Black Silver Grey (44.5)" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ sku: "S70739-13" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ sku: "STX_195021205210" }).blocked).toBe(true);
    expect(isClearlyNotStockxBuyable({ title: "Saucony ProGrid Omni 9 Black Silver Grey" }).notBuyable).toBe(true);
  });

  it("keeps other Omni 9 colorways buyable", () => {
    expect(isNeverBuyStockx({ title: "Saucony ProGrid Omni 9 Silver Pink", sku: "S70739-16" }).blocked).toBe(false);
  });
});
