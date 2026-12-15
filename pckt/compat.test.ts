import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyLanesToCompatPayload, toCompatProductPayload } from "./compat";
import { lanesFromPriceItems, snapshotFromCatalogProduct, summarizeLanes } from "./snapshot";
import { extractVariantEan, extractVariantGtin } from "@/galaxus/kickdb/client";
import { stxGalaxusExpressLanes, selectStxActiveOffer, selectStxStandardOffer } from "@/galaxus/stx/offerSelection";
import type { PcktCatalogPriceItem, PcktCatalogProduct } from "./types";

const product = JSON.parse(
  readFileSync(new URL("./__fixtures__/catalog-product-ch.json", import.meta.url), "utf8")
) as PcktCatalogProduct;
const priceItems = JSON.parse(
  readFileSync(new URL("./__fixtures__/catalog-prices-ch.json", import.meta.url), "utf8")
) as PcktCatalogPriceItem[];
const kdb = JSON.parse(readFileSync(new URL("./__fixtures__/kdb-product-ch.json", import.meta.url), "utf8")) as {
  data: { variants: Array<{ id: string; lowest_ask: number; total_asks: number; prices: Array<{ type: string; price: number; asks: number }> }> };
};

describe("pckt catalog → KicksDB-shaped payload (CH)", () => {
  const snapshot = snapshotFromCatalogProduct(product, "CH");
  const compat = toCompatProductPayload(snapshot);

  it("keeps ids, slug and sku", () => {
    expect(compat.id).toBe("5e6a1e57-1c7d-435a-82bd-5666a13560fe");
    expect(compat.slug).toBe("nike-dunk-low-retro-white-black-2021");
    expect(compat.sku).toBe("DD1391-100");
    expect(compat.currency).toBe("CHF");
    expect(compat.variants).toHaveLength(24);
  });

  it("exposes every lane in lower case with asks, so the legacy selectors work", () => {
    const withExpress = compat.variants.find((v) => v.prices.some((p) => p.type === "express_shipped"));
    expect(withExpress).toBeDefined();
    const express = selectStxActiveOffer(withExpress!.prices, { expressLanes: stxGalaxusExpressLanes() });
    const standard = selectStxStandardOffer(withExpress!.prices);
    expect(express?.deliveryType).toBe("express_standard");
    expect(express!.asks).toBeGreaterThan(0);
    expect(standard?.deliveryType).toBe("standard");
    const types = new Set(compat.variants.flatMap((v) => v.prices.map((p) => p.type)));
    expect(types).toEqual(new Set(["standard", "express_shipped", "express_expedited"]));
  });

  it("maps barcodes to identifiers the GTIN extractor understands", () => {
    const gtins = compat.variants.map((v) => extractVariantGtin(v as any)).filter(Boolean);
    expect(gtins.length).toBeGreaterThan(10);
    expect(compat.variants.some((v) => extractVariantEan(v as any))).toBe(true);
  });

  it("matches the KicksDB-compatible endpoint on lowest_ask / total_asks per size", () => {
    const kdbById = new Map(kdb.data.variants.map((v) => [v.id, v]));
    let compared = 0;
    for (const v of compat.variants) {
      const ref = kdbById.get(v.id);
      if (!ref) continue;
      compared += 1;
      expect(v.total_asks).toBe(ref.total_asks);
      expect(v.lowest_ask).toBe(ref.lowest_ask);
      for (const p of ref.prices) {
        const ours = v.prices.find((x) => x.type === p.type);
        expect(ours, `${v.id} ${p.type}`).toBeDefined();
        expect(ours!.price).toBe(p.price);
        expect(ours!.asks).toBe(p.asks);
      }
    }
    expect(compared).toBe(24);
  });

  it("merges a /prices tick into the stored payload and clears sizes with no lane left", () => {
    const byProduct = lanesFromPriceItems(priceItems);
    const lanes = byProduct.get(compat.id)!;
    expect(lanes.size).toBe(24);
    // Drop one size from the tick: it must come back with no offer.
    const dropped = compat.variants[0]!.id;
    lanes.delete(dropped);
    const merged = applyLanesToCompatPayload(compat, lanes, "2026-12-06T20:00:00Z");
    const gone = merged.variants.find((v) => v.id === dropped)!;
    expect(gone.prices).toEqual([]);
    expect(gone.total_asks).toBe(0);
    expect(selectStxActiveOffer(gone.prices)).toBeNull();
    const kept = merged.variants.find((v) => v.id !== dropped)!;
    expect(kept.prices.length).toBeGreaterThan(0);
    expect(merged.gallery).toEqual(compat.gallery);
  });

  it("summarizes lanes like KicksDB (standard ask first, asks summed)", () => {
    expect(summarizeLanes([])).toEqual({ lowestAsk: null, totalAsks: 0 });
    expect(
      summarizeLanes([
        { type: "standard", lowestAsk: 80, asks: 3, bids: 0, highestBid: null, updatedAt: null },
        { type: "express_shipped", lowestAsk: 70, asks: 0, bids: 0, highestBid: null, updatedAt: null },
        { type: "express_expedited", lowestAsk: 75, asks: 1, bids: 0, highestBid: null, updatedAt: null },
      ])
    ).toEqual({ lowestAsk: 80, totalAsks: 4 });
    expect(
      summarizeLanes([
        { type: "standard", lowestAsk: 80, asks: 0, bids: 0, highestBid: null, updatedAt: null },
        { type: "express_expedited", lowestAsk: 75, asks: 1, bids: 0, highestBid: null, updatedAt: null },
      ])
    ).toEqual({ lowestAsk: 75, totalAsks: 1 });
  });
});
