import { describe, expect, it } from "vitest";
import {
  CHANNEL_ECONOMICS,
  describeChannelEconomics,
  netMargin,
  netSale,
  purchaseCost,
  readLandedNote,
  saleChannelOf,
  supplierKeyOf,
} from "../profitability";
import { DECATHLON_FULFILMENT_COST_CHF, DECATHLON_MARKETPLACE_COMMISSION_RATE, DECATHLON_VAT_RATE } from "@/decathlon/orders/margin";
import { GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF, GALAXUS_STX_VAT_FLAT_RATE, calcGalaxusStxSellFromSourceCost, resolveGldLandedCostChf } from "@/galaxus/exports/pricing";
import { SHOPIFY_BLENDED_PAYMENT_COST_RATE, SHOPIFY_FIXED_FULFILLMENT_AND_SHIPPING_CHF, SHOPIFY_VAT_FLAT_RATE } from "@/shopify/pricing/calcShopifySellPrice";

describe("channel economics", () => {
  it("uses the constants of the locked price formulas, never its own", () => {
    expect(CHANNEL_ECONOMICS.SHOPIFY).toMatchObject({ priceBasis: "TTC", commissionRate: 0, paymentFeeRate: SHOPIFY_BLENDED_PAYMENT_COST_RATE, vatRate: SHOPIFY_VAT_FLAT_RATE, outboundShippingChf: SHOPIFY_FIXED_FULFILLMENT_AND_SHIPPING_CHF });
    expect(CHANNEL_ECONOMICS.GALAXUS).toMatchObject({ priceBasis: "HT", commissionRate: 0, paymentFeeRate: 0, vatRate: GALAXUS_STX_VAT_FLAT_RATE, outboundShippingChf: GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF });
    expect(CHANNEL_ECONOMICS.DECATHLON).toMatchObject({ priceBasis: "TTC", commissionRate: DECATHLON_MARKETPLACE_COMMISSION_RATE, vatRate: DECATHLON_VAT_RATE, outboundShippingChf: DECATHLON_FULFILMENT_COST_CHF });
    // The documented values, so a change of the locked formulas is seen here too.
    expect([SHOPIFY_BLENDED_PAYMENT_COST_RATE, SHOPIFY_VAT_FLAT_RATE, SHOPIFY_FIXED_FULFILLMENT_AND_SHIPPING_CHF]).toEqual([0.029, 0.021, 14.5]);
    expect([GALAXUS_STX_VAT_FLAT_RATE, GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF]).toEqual([0.023, 1.6]);
    expect([DECATHLON_MARKETPLACE_COMMISSION_RATE, DECATHLON_VAT_RATE, DECATHLON_FULFILMENT_COST_CHF]).toEqual([0.17, 0.08, 13]);
  });

  it("names the book and buyer channels", () => {
    expect(saleChannelOf("SHOPIFY")).toBe("SHOPIFY");
    expect(saleChannelOf("GALAXUS_DIRECT")).toBe("GALAXUS");
    expect(saleChannelOf("GALAXUS_WAREHOUSE")).toBe("GALAXUS");
    expect(saleChannelOf("galaxus_dd")).toBe("GALAXUS");
    expect(saleChannelOf("DECATHLON")).toBe("DECATHLON");
    expect(saleChannelOf("ZALANDO")).toBeNull();
    expect(saleChannelOf(null)).toBeNull();
  });

  it("says each rule in words, from the same numbers", () => {
    expect(describeChannelEconomics("SHOPIFY")).toBe("Shopify : prix TVA comprise payé par le client, sans commission, paiement 2,9 %, TVA due 2,1 %, carton, préparation et envoi 14,50 CHF, publicité non comptée (la vente est faite).");
    expect(describeChannelEconomics("GALAXUS")).toContain("prix hors TVA payé par le canal, sans commission, TVA due 2,3 %, carton, préparation et envoi 1,60 CHF");
    expect(describeChannelEconomics("DECATHLON")).toContain("commission 17 %, TVA due 8 %");
  });
});

describe("net sale", () => {
  it("Shopify: 2.9 % payment and 2.1 % saldo VAT off the price the customer paid", () => {
    expect(netSale("SHOPIFY", 200)).toEqual({ channel: "SHOPIFY", saleChf: 200, commissionChf: 0, paymentFeesChf: 5.8, vatChf: 4.2, netChf: 190 });
  });

  it("Galaxus: no commission, 2.3 % saldo VAT off the price excluding VAT", () => {
    expect(netSale("GALAXUS", 150)).toEqual({ channel: "GALAXUS", saleChf: 150, commissionChf: 0, paymentFeesChf: 0, vatChf: 3.45, netChf: 146.55 });
  });

  it("Decathlon: 17 % commission and 8 % taxes, the Decathlon screens' payout", () => {
    expect(netSale("DECATHLON", 100)).toEqual({ channel: "DECATHLON", saleChf: 100, commissionChf: 17, paymentFeesChf: 0, vatChf: 8, netChf: 75 });
  });

  it("refuses a price that is not a positive number", () => {
    expect(netSale("SHOPIFY", 0)).toBeNull();
    expect(netSale("SHOPIFY", -5)).toBeNull();
    expect(netSale("SHOPIFY", Number.NaN)).toBeNull();
  });
});

describe("supplier codes and notes", () => {
  it("reads the prefix of the variant id, else of the provider key", () => {
    expect(supplierKeyOf("stx_ced60fe1-9421")).toBe("stx");
    expect(supplierKeyOf("ner:OLD-42")).toBe("ner");
    expect(supplierKeyOf("the_warehouse-1")).toBe("the");
    expect(supplierKeyOf("ner:a_b")).toBe("ner");
    expect(supplierKeyOf("", "GLD_0194513902217")).toBe("gld");
    expect(supplierKeyOf(null, null)).toBeNull();
  });

  it("reads the landed cost a scraper left in the note", () => {
    const note = JSON.stringify({ type: "warenkontor_landed_cost", buyChf: 80, shippingChf: 6, landedChf: 86, sellPriceChf: 112, productUrl: "https://warenkontor.ch/products/x" });
    expect(readLandedNote(note)).toEqual({ buyChf: 80, shippingChf: 6, landedChf: 86, url: "https://warenkontor.ch/products/x" });
    expect(readLandedNote(JSON.stringify({ type: "alternate_landed_cost", landedChf: 50, shippingChf: 16 }))).toEqual({ buyChf: 34, shippingChf: 16, landedChf: 50, url: null });
  });

  it("ignores a note that is not a landed cost or does not add up", () => {
    expect(readLandedNote(null)).toBeNull();
    expect(readLandedNote("Prix fixé avec Marco")).toBeNull();
    expect(readLandedNote("{not json")).toBeNull();
    expect(readLandedNote(JSON.stringify({ type: "bwz_parcel", landedChf: 20 }))).toBeNull();
    expect(readLandedNote(JSON.stringify({ type: "x_landed_cost", landedChf: 0 }))).toBeNull();
    expect(readLandedNote(JSON.stringify({ type: "x_landed_cost", buyChf: 90, landedChf: 50 }))).toBeNull();
    expect(readLandedNote(JSON.stringify({ type: "x_landed_cost", landedChf: 50, productUrl: "javascript:alert(1)" }))?.url).toBeNull();
  });
});

describe("purchase cost", () => {
  it("StockX: the stored price is already the Swiss checkout total", () => {
    expect(purchaseCost({ supplierKey: "stx", priceChf: 260.11 })).toEqual({ buyChf: 260.11, inboundShippingChf: 0, customsChf: 0, totalChf: 260.11, basis: "CHECKOUT" });
  });

  it("Golden: shipping share, Swiss import VAT and customs share on top (the Golden landed cost of the feed)", () => {
    const c = purchaseCost({ supplierKey: "gld", priceChf: 100 })!;
    const g = resolveGldLandedCostChf(100);
    const r = (n: number) => Math.round(n * 100) / 100;
    expect(c).toEqual({ buyChf: 100, inboundShippingChf: r(g.shipPerPairChf), customsChf: r(g.importVatChf + g.douanePerPairChf), totalChf: r(g.landedChf), basis: "LANDED" });
    expect(g.shipPerPairChf).toBeGreaterThan(0);
    expect(g.importVatChf).toBeGreaterThan(0);
    expect(purchaseCost({ supplierKey: "golden", priceChf: 100 })?.basis).toBe("LANDED");
  });

  it("scraped shop: its own price and shipping from the note, not the stored resale price", () => {
    const note = JSON.stringify({ type: "warenkontor_landed_cost", buyChf: 80, shippingChf: 6, landedChf: 86 });
    expect(purchaseCost({ supplierKey: "wrk", priceChf: 112, manualNote: note })).toEqual({ buyChf: 80, inboundShippingChf: 6, customsChf: 0, totalChf: 86, basis: "SHOP_NOTE" });
    expect(purchaseCost({ supplierKey: "wrk", priceChf: 112 })).toMatchObject({ totalChf: 112, basis: "SHELF" });
  });

  it("partners and the rest: the stored price as is", () => {
    expect(purchaseCost({ supplierKey: "ner", priceChf: 150 })).toEqual({ buyChf: 150, inboundShippingChf: 0, customsChf: 0, totalChf: 150, basis: "PRICE" });
    expect(purchaseCost({ supplierKey: null, priceChf: 99.999 })?.totalChf).toBe(100);
    expect(purchaseCost({ supplierKey: "ner", priceChf: 0 })).toBeNull();
  });
});

describe("net margin", () => {
  it("sale − fees − VAT − purchase − shipping − customs, here a Shopify sale bought on StockX", () => {
    const m = netMargin({ channel: "SHOPIFY", saleChf: 200, purchase: purchaseCost({ supplierKey: "stx", priceChf: 150 })! })!;
    expect(m).toEqual({
      channel: "SHOPIFY",
      saleChf: 200,
      commissionChf: 0,
      paymentFeesChf: 5.8,
      vatChf: 4.2,
      netChf: 190,
      purchaseChf: 150,
      shippingChf: 14.5,
      customsChf: 0,
      marginChf: 25.5,
      marginPct: 12.8,
    });
  });

  it("adds the supplier's shipping and customs to ours", () => {
    const purchase = purchaseCost({ supplierKey: "gld", priceChf: 100 })!;
    const m = netMargin({ channel: "DECATHLON", saleChf: 200, purchase })!;
    const r = (n: number) => Math.round(n * 100) / 100;
    expect(m.netChf).toBe(150);
    expect(m.shippingChf).toBe(r(purchase.inboundShippingChf + 13));
    expect(m.customsChf).toBe(purchase.customsChf);
    expect(m.marginChf).toBeCloseTo(150 - 100 - purchase.inboundShippingChf - 13 - purchase.customsChf, 1);
  });

  it("gives back the locked Galaxus target: 10 % of the price at the published StockX price", () => {
    const cost = 180;
    const sell = calcGalaxusStxSellFromSourceCost(cost)!;
    const m = netMargin({ channel: "GALAXUS", saleChf: sell, purchase: purchaseCost({ supplierKey: "stx", priceChf: cost })! })!;
    expect(m.marginPct).toBeCloseTo(10, 0);
  });

  it("shows a loss as a negative margin", () => {
    const m = netMargin({ channel: "SHOPIFY", saleChf: 100, purchase: purchaseCost({ supplierKey: "stx", priceChf: 120 })! })!;
    expect(m.marginChf).toBe(-39.5);
    expect(m.marginPct).toBe(-39.5);
  });

  it("takes another outbound cost when given, and refuses an unknown sale price", () => {
    const purchase = purchaseCost({ supplierKey: "ner", priceChf: 100 })!;
    expect(netMargin({ channel: "GALAXUS", saleChf: 150, purchase, outboundShippingChf: 7 })?.shippingChf).toBe(7);
    expect(netMargin({ channel: "GALAXUS", saleChf: 0, purchase })).toBeNull();
  });
});
