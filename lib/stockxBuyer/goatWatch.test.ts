import { describe, expect, it } from "vitest";
import {
  checkGoat,
  compareGoat,
  goatAllInChf,
  goatCostModel,
  goatCostModelFromEnv,
  goatLinkTarget,
  goatPlan,
  GOAT_BY_HAND_MS,
  goatStyleId,
  goatUrl,
  lookupGoatAsk,
  newPairAsks,
  pickGoatProduct,
  pickGoatVariant,
} from "@/lib/stockxBuyer/goatWatch";

const model = { usdChf: 0.8, shipUsd: 50, vat: 0.081, importFeeChf: 20, minSavingChf: 30, minSavingPct: 0.12 };

describe("goatWatch", () => {
  it("all-in = (ask + 50 USD port) * fx * (1 + 8.1 % TVA) + import fee", () => {
    expect(goatAllInChf(200, model)).toBeCloseTo(250 * 0.8 * 1.081 + 20, 2);
    // 100 USD ask: 150 USD → 120 CHF, TVA → 129.72, import → 149.72.
    expect(goatAllInChf(100, model)).toBe(149.72);
  });

  it("defaults follow Théo's rule: 50 USD port, 8.1 % TVA, 20 CHF import; env still overrides", () => {
    const d = goatCostModelFromEnv({} as unknown as NodeJS.ProcessEnv);
    expect(d).toMatchObject({ shipUsd: 50, vat: 0.081, importFeeChf: 20, usdChf: 0.87 });
    const e = goatCostModelFromEnv({ GOAT_SHIP_USD: "30", GOAT_IMPORT_FEE_CHF: "0" } as unknown as NodeJS.ProcessEnv);
    expect(e.shipUsd).toBe(30);
    expect(e.importFeeChf).toBe(0);
  });

  it("alerts only when saving clears both CHF and % thresholds", () => {
    expect(compareGoat({ stockxAllInChf: 300, askUsd: 150, model }).kind).toBe("goat_cheaper");
    // goat ≈ 192.96 → saving big
    expect(compareGoat({ stockxAllInChf: 200, askUsd: 200, model }).kind).toBe("stockx_ok");
    // small absolute saving
    expect(compareGoat({ stockxAllInChf: 60, askUsd: 30, model }).kind).toBe("stockx_ok");
  });

  it("no ask or no StockX reference → no verdict, never an alert", () => {
    expect(compareGoat({ stockxAllInChf: 300, askUsd: null, model }).kind).toBe("no_goat");
    expect(compareGoat({ stockxAllInChf: null, askUsd: 100, model }).kind).toBe("no_goat");
  });

  it("matches product by sku and variant by US size", () => {
    const rows = [
      { sku: "DZ5485 611", variants: [] },
      { sku: "DZ5485 612", variants: [{ size: "10", lowest_ask: 200, available: true }, { size: "10.5", lowest_ask: 0, available: true }] },
    ];
    const p = pickGoatProduct(rows, "DZ5485-612");
    expect(p?.sku).toBe("DZ5485 612");
    expect(pickGoatVariant(p!, "10")?.lowest_ask).toBe(200);
    expect(pickGoatVariant(p!, "10.5")).toBeNull();
    expect(pickGoatVariant(p!, "11")).toBeNull();
  });

  it("checkGoat never throws and degrades to no_goat on API failure", async () => {
    const boom = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const v = await checkGoat({ sku: "DZ5485-612", sizeEU: "44", stockxAllInChf: 300, fetchImpl: boom, now: 1 });
    expect(v.kind).toBe("no_goat");
    const a = await lookupGoatAsk({ sku: "DZ5485-612", sizeEU: "44", title: "Nike Dunk Low", fetchImpl: boom });
    expect(a.kind).toBe("failed");
  });

  it("lookupGoatAsk: no style id or no US size is said without a call", async () => {
    let calls = 0;
    const count = (async () => {
      calls += 1;
      throw new Error("should not be called");
    }) as unknown as typeof fetch;
    expect(await lookupGoatAsk({ sku: "", sizeEU: "44", fetchImpl: count })).toEqual({ kind: "none", reason: "no_sku" });
    expect((await lookupGoatAsk({ sku: "DZ5485-612", sizeEU: "", fetchImpl: count })).kind).toBe("none");
    expect(calls).toBe(0);
  });

  it("reads the goat.com page out of pckt's affiliate link, nothing else", () => {
    expect(goatLinkTarget("https://goat.sjv.io/c/1/2/3?u=https:%2F%2Fgoat.com%2Fsneakers%2Fdunk-low-hq7002-300")).toBe("https://goat.com/sneakers/dunk-low-hq7002-300");
    expect(goatLinkTarget("https://www.goat.com/apparel/hoodie")).toBe("https://www.goat.com/apparel/hoodie");
    expect(goatLinkTarget("https://goat.sjv.io/c/1?u=https:%2F%2Fevil.example%2Fx")).toBeNull();
    expect(goatLinkTarget(null)).toBeNull();
  });

  it("style id drops a trailing size, GOAT link prefers the product page", () => {
    expect(goatStyleId("CJ1679-101-41")).toBe("CJ1679-101");
    expect(goatStyleId(" DZ5485-612 ")).toBe("DZ5485-612");
    expect(goatUrl("air-jordan-1-low-og", "CZ0790-106")).toBe("https://www.goat.com/sneakers/air-jordan-1-low-og");
    expect(goatUrl(null, "CZ0790 106")).toBe("https://www.goat.com/search?query=CZ0790%20106");
  });

  it("env model falls back to defaults on junk", () => {
    expect(goatCostModelFromEnv({ GOAT_USD_CHF: "abc" } as unknown as NodeJS.ProcessEnv).usdChf).toBe(0.87);
  });

  it("marginal 8% / 30 CHF GOAT gaps do not delay a customer order", () => {
    // Nike Air Max 97 case seen live: StockX 377 vs GOAT ~347.
    expect(compareGoat({ stockxAllInChf: 377.4, askUsd: 376, model: goatCostModelFromEnv({} as unknown as NodeJS.ProcessEnv) }).kind).toBe("stockx_ok");
  });
});

describe("the live GOAT price", () => {
  it("only a new pair in a good box, the lowest of each size", () => {
    const row = (size: string, cents: number, shoe = "new_no_defects", box = "good_condition") => ({ sizeOption: { presentation: size }, shoeCondition: shoe, boxCondition: box, lowestPriceCents: { amountUsdCents: cents } });
    const m = newPairAsks([row("9.5", 15000), row("9.5", 9000, "used"), row("9.5", 8900, "new_no_defects", "no_original_box"), row("10", 0), row("8W", 12000), row("8W", 11000)]);
    expect([...m]).toEqual([["9.5", 150], ["8", 110]]);
  });
  it("the dollar of the day; a silly rate or no answer changes nothing", async () => {
    const env = {} as NodeJS.ProcessEnv;
    const answer = (body: unknown) => (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch;
    const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    const t = Date.UTC(2027, 5, 1), day = 86_400_000;
    expect((await goatCostModel(env, t, down)).usdChf).toBe(0.87);
    expect((await goatCostModel(env, t, answer({ rates: { CHF: 86.4 } }))).usdChf).toBe(0.87);
    expect((await goatCostModel(env, t, answer({ rates: { CHF: 0.8648 } }))).usdChf).toBe(0.8648);
    expect((await goatCostModel(env, t + 2 * day, down)).usdChf).toBe(0.8648);
    expect((await goatCostModel({ GOAT_USD_CHF: "0.9" } as unknown as NodeJS.ProcessEnv, t + 4 * day, down)).usdChf).toBe(0.9);
  });
});

describe("goatPlan: a pair sold at a GOAT price", () => {
  const cheaper = { kind: "goat_cheaper", goatChf: 200, stockxChf: 250, savingChf: 50, savingPct: 0.2, askUsd: 150 } as const;
  const base = { verdict: cheaper, stockxChf: 250, stockxMarginPct: -3, soldAtGoat: true, mayWait: true, firstSeenAt: null, now: 1_000 };
  it("is left to a person when StockX leaves no margin, for two days", () => {
    expect(goatPlan(base)).toBe("by_hand");
    expect(goatPlan({ ...base, firstSeenAt: 0, now: GOAT_BY_HAND_MS - 1 })).toBe("by_hand");
    expect(goatPlan({ ...base, firstSeenAt: 0, now: GOAT_BY_HAND_MS })).toBe("none");
  });
  it("keeps the 30 minute pause when StockX still pays, once", () => {
    expect(goatPlan({ ...base, stockxMarginPct: 12 })).toBe("pause");
    expect(goatPlan({ ...base, stockxMarginPct: 12, firstSeenAt: 0 })).toBe("none");
  });
  it("never for express, a rebuy or an old order, a size sold at a StockX price, a small saving", () => {
    expect(goatPlan({ ...base, mayWait: false })).toBe("pause");
    expect(goatPlan({ ...base, mayWait: false, firstSeenAt: 0 })).toBe("none");
    expect(goatPlan({ ...base, soldAtGoat: false })).toBe("pause");
    expect(goatPlan({ ...base, verdict: { kind: "stockx_ok", goatChf: 240, stockxChf: 250 } })).toBe("none");
    expect(goatPlan({ ...base, verdict: { kind: "no_goat", reason: "no_ask" } })).toBe("none");
  });
});
