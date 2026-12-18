import { describe, expect, it } from "vitest";
import {
  evaluateLiveQuote,
  laneFromStockxMethodType,
  laneTotalMoved,
  liveQuoteDrift,
  parseSubtotalResponse,
} from "./liveQuote";

describe("laneTotalMoved", () => {
  const hint = (lanes: Record<string, number>) => ({ lanes, at: Date.now(), source: "pckt_subtotal" as const });

  it("no move when the total matches the lane card", () => {
    expect(laneTotalMoved(155.45, 155.6, null, "EXPRESS")).toBe(false);
  });

  it("a lane-card misread is no move when the live quote matches the total (Bailey Bow 217828213)", () => {
    expect(laneTotalMoved(155.45, 159.75, hint({ STANDARD: 159.75, EXPRESS: 159.75 }), "EXPRESS")).toBe(false);
  });

  it("moved when no live quote vouches for the total", () => {
    expect(laneTotalMoved(155.45, 159.75, null, "EXPRESS")).toBe(true);
    expect(laneTotalMoved(155.45, 159.75, hint({ STANDARD: 159.75 }), "EXPRESS")).toBe(true);
    expect(laneTotalMoved(123.2, 157.6, hint({ STANDARD: 173.72 }), "STANDARD")).toBe(true);
    expect(laneTotalMoved(112.45, 116.75, hint({ STANDARD: 112.45 }), "STANDARD")).toBe(true);
  });
});

const meta = { productId: "p1", countryCode: "CH", currencyCode: "CHF", fetchedAt: 1 };

describe("parseSubtotalResponse", () => {
  it("maps StockX delivery methods to our lanes, per variant", () => {
    const q = parseSubtotalResponse(
      {
        data: {
          product: {
            title: "Yeezy",
            variants: [
              {
                id: "v12",
                traits: { size: "12" },
                deliveryOptions: {
                  methods: [
                    { type: "STANDARD", subTotal: 298.43 },
                    { type: "EXPRESS_STANDARD", subTotal: 400.55 },
                    { type: "EXPRESS_NEXTDAY", subTotal: 999 },
                  ],
                },
              },
              { id: "v4", traits: { size: "4" }, deliveryOptions: { methods: [] } },
              { id: "v5", traits: { size: "5" } },
            ],
          },
        },
      },
      meta
    );
    expect(q.title).toBe("Yeezy");
    expect(q.variants).toHaveLength(3);
    expect(q.variants[0]).toEqual({ variantId: "v12", size: "12", lanes: { STANDARD: 298.43, EXPRESS: 400.55 } });
    expect(q.variants[1]!.lanes).toEqual({});
    expect(q.variants[2]!.lanes).toEqual({});
  });

  it("survives an empty body", () => {
    expect(parseSubtotalResponse(null, meta).variants).toEqual([]);
    expect(parseSubtotalResponse({ data: {} }, meta).variants).toEqual([]);
  });

  it("knows the lane names", () => {
    expect(laneFromStockxMethodType("STANDARD")).toBe("STANDARD");
    expect(laneFromStockxMethodType("EXPRESS_STANDARD")).toBe("EXPRESS");
    expect(laneFromStockxMethodType("EXPRESS_SHIPPED")).toBe("EXPRESS");
    expect(laneFromStockxMethodType("EXPRESS_EXPEDITED")).toBe("EXPEDITED");
    expect(laneFromStockxMethodType("EXPRESS_NEXTDAY")).toBeNull();
    expect(laneFromStockxMethodType(undefined)).toBeNull();
  });
});

describe("evaluateLiveQuote", () => {
  const shopifyStd = { kind: "desired", desired: "STANDARD", maxAllInChf: 1500 } as const;
  const shopifyExp = { kind: "desired", desired: "EXPRESS", maxAllInChf: 1500 } as const;
  const galaxus = { kind: "galaxus_noloss" } as const;

  it("no method at this size = nobody sells it", () => {
    expect(evaluateLiveQuote({ lanes: {}, sellChf: 200, policy: shopifyStd }).status).toBe("oos_no_ask");
  });

  it("buyable when a lane fits the sale", () => {
    const v = evaluateLiveQuote({ lanes: { STANDARD: 180, EXPRESS: 230 }, sellChf: 250, policy: shopifyStd, maxLossPct: 0.1 });
    expect(v.status).toBe("buyable");
    if (v.status === "buyable") {
      expect(v.lane).toBe("STANDARD");
      expect(v.expectedChf).toBe(180);
    }
  });

  it("refuses only beyond the accepted loss plus tolerance", () => {
    // sell 200, max loss 10 % → 220 is still a buy on the page; 224 (within 2 % tolerance) too.
    expect(evaluateLiveQuote({ lanes: { STANDARD: 224 }, sellChf: 200, policy: shopifyStd, maxLossPct: 0.1 }).status).toBe("buyable");
    const v = evaluateLiveQuote({ lanes: { STANDARD: 225 }, sellChf: 200, policy: shopifyStd, maxLossPct: 0.1 });
    expect(v.status).toBe("too_expensive");
    if (v.status === "too_expensive") expect(v.cheapestChf).toBe(225);
  });

  it("judges the cheapest allowed lane, not the preferred one", () => {
    // Standard too dear, Express fine: still buyable (page may pick the faster lane).
    expect(evaluateLiveQuote({ lanes: { STANDARD: 300, EXPRESS: 190 }, sellChf: 200, policy: shopifyStd, maxLossPct: 0.1 }).status).toBe("buyable");
  });

  it("customer Express never settles for Standard-only sellers", () => {
    expect(evaluateLiveQuote({ lanes: { STANDARD: 150 }, sellChf: 300, policy: shopifyExp }).status).toBe("wrong_lane_only");
    const v = evaluateLiveQuote({ lanes: { STANDARD: 150, EXPRESS: 210, EXPEDITED: 205 }, sellChf: 300, policy: shopifyExp });
    expect(v.status).toBe("buyable");
    if (v.status === "buyable") expect(v.lane).toBe("EXPEDITED");
    // Express family too expensive even though Standard would fit.
    expect(evaluateLiveQuote({ lanes: { STANDARD: 150, EXPRESS: 400 }, sellChf: 300, policy: shopifyExp, maxLossPct: 0.1 }).status).toBe("too_expensive");
  });

  it("applies the cap with tolerance", () => {
    const v = evaluateLiveQuote({ lanes: { STANDARD: 1600 }, sellChf: 2000, policy: shopifyStd });
    expect(v.status).toBe("cap");
    expect(evaluateLiveQuote({ lanes: { STANDARD: 1520 }, sellChf: 2000, policy: shopifyStd }).status).toBe("buyable");
  });

  it("galaxus no-loss: express first when it does not lose, else cheapest lane within the loss", () => {
    const a = evaluateLiveQuote({ lanes: { STANDARD: 150, EXPRESS: 190 }, sellChf: 200, policy: galaxus, maxLossPct: 0.1 });
    expect(a.status).toBe("buyable");
    if (a.status === "buyable") expect(a.lane).toBe("EXPRESS");
    const b = evaluateLiveQuote({ lanes: { STANDARD: 150, EXPRESS: 215 }, sellChf: 200, policy: galaxus, maxLossPct: 0.1 });
    expect(b.status).toBe("buyable");
    if (b.status === "buyable") expect(b.lane).toBe("STANDARD");
    expect(evaluateLiveQuote({ lanes: { STANDARD: 240, EXPRESS: 260 }, sellChf: 200, policy: galaxus, maxLossPct: 0.1 }).status).toBe("too_expensive");
    // No cap on the quote for Galaxus unless given: the page applies line caps.
    expect(evaluateLiveQuote({ lanes: { STANDARD: 900 }, sellChf: 1000, policy: galaxus }).status).toBe("buyable");
  });

  it("without a sale price only availability and cap are judged", () => {
    expect(evaluateLiveQuote({ lanes: { STANDARD: 180 }, sellChf: null, policy: shopifyStd }).status).toBe("buyable");
    expect(evaluateLiveQuote({ lanes: {}, sellChf: null, policy: shopifyStd }).status).toBe("oos_no_ask");
  });
});

describe("liveQuoteDrift", () => {
  const hint = { lanes: { STANDARD: 300, EXPRESS: 380 }, at: Date.now(), source: "pckt_subtotal" as const };

  it("accepts a page total close to the live lane", () => {
    expect(liveQuoteDrift(hint, "STANDARD", 305)?.ok).toBe(true);
    expect(liveQuoteDrift(hint, "EXPRESS", 380)?.ok).toBe(true);
  });

  it("flags a page total far from the live lane (parse error or market jump)", () => {
    const d = liveQuoteDrift(hint, "STANDARD", 380);
    expect(d?.ok).toBe(false);
    expect(d?.deltaChf).toBe(80);
    expect(liveQuoteDrift(hint, "STANDARD", 86)?.ok).toBe(false);
  });

  it("has nothing to say without a quoted lane or total", () => {
    expect(liveQuoteDrift(hint, "EXPEDITED", 300)).toBeNull();
    expect(liveQuoteDrift(hint, "UNKNOWN", 300)).toBeNull();
    expect(liveQuoteDrift(null, "STANDARD", 300)).toBeNull();
    expect(liveQuoteDrift(hint, "STANDARD", null)).toBeNull();
  });
});
