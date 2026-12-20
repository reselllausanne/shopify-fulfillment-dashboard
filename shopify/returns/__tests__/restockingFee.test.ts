import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EU_COUNTRY_CODES,
  RETURN_CARD_FEE_PERCENT,
  RETURN_STORE_CREDIT_BONUS_CHF,
  RETURN_STORE_CREDIT_BONUS_PERCENT,
  computeReturnRestockingFeeTotal,
  defaultReturnRestockingFeeInput,
  defaultReturnRestockingFeePercent,
  isEuCountry,
  resolveReturnRestockingFeePercent,
  returnFeeRuleFor,
} from "@/shopify/returns/restockingFee";

const ENV_KEY = "SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT";

// A local .env must not change what these tests expect.
beforeEach(() => {
  vi.stubEnv(ENV_KEY, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("return rule of 2026-12-20", () => {
  it("card in full, store credit +10 CHF flat (same numbers as lib/sav/returnFees.ts)", () => {
    expect(RETURN_CARD_FEE_PERCENT).toBe(0);
    expect(RETURN_STORE_CREDIT_BONUS_PERCENT).toBe(0);
    expect(RETURN_STORE_CREDIT_BONUS_CHF).toBe(10);
  });

  it("knows the 27 EU members, not Switzerland or its neighbours outside the EU", () => {
    expect([...EU_COUNTRY_CODES].sort()).toEqual(
      ["AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK"].sort()
    );
    expect(isEuCountry("FR")).toBe(true);
    expect(isEuCountry(" de ")).toBe(true);
    for (const code of ["CH", "LI", "GB", "NO", "", null, undefined]) expect(isEuCountry(code)).toBe(false);
  });
});

describe("resolveReturnRestockingFeePercent", () => {
  it("defaults to the 5 % card fee", () => {
    expect(resolveReturnRestockingFeePercent({})).toBe(0);
  });

  it("lets SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT win, 0 included", () => {
    expect(resolveReturnRestockingFeePercent({ [ENV_KEY]: "10" })).toBe(10);
    expect(resolveReturnRestockingFeePercent({ [ENV_KEY]: "7.5" })).toBe(7.5);
    expect(resolveReturnRestockingFeePercent({ [ENV_KEY]: "0" })).toBe(0);
  });

  it("falls back to the rule when the override is empty or not a percentage", () => {
    for (const raw of ["", "  ", "abc", "-1", "150"]) {
      expect(resolveReturnRestockingFeePercent({ [ENV_KEY]: raw })).toBe(0);
    }
  });

  it("reads process.env at call time", () => {
    vi.stubEnv(ENV_KEY, "12");
    expect(resolveReturnRestockingFeePercent()).toBe(12);
    vi.stubEnv(ENV_KEY, "");
    expect(resolveReturnRestockingFeePercent()).toBe(0);
  });
});

describe("default fee of a new return", () => {
  it("is 5 % outside the EU and when the country is unknown", () => {
    expect(defaultReturnRestockingFeePercent("CH", {})).toBe(0);
    expect(defaultReturnRestockingFeePercent(null, {})).toBe(0);
    expect(defaultReturnRestockingFeeInput("CH", {})).toBeUndefined();
    expect(defaultReturnRestockingFeeInput(undefined, {})).toBeUndefined();
  });

  it("is none for an EU delivery, even with an override", () => {
    expect(defaultReturnRestockingFeePercent("FR", {})).toBe(0);
    expect(defaultReturnRestockingFeeInput("FR", {})).toBeUndefined();
    expect(defaultReturnRestockingFeeInput("it", { [ENV_KEY]: "10" })).toBeUndefined();
  });

  it("follows the override outside the EU", () => {
    expect(defaultReturnRestockingFeeInput("CH", { [ENV_KEY]: "10" })).toEqual({ percentage: 10 });
    vi.stubEnv(ENV_KEY, "8");
    expect(defaultReturnRestockingFeeInput()).toEqual({ percentage: 8 });
  });

  it("sends no fee at all when the override is 0", () => {
    expect(defaultReturnRestockingFeeInput("CH", { [ENV_KEY]: "0" })).toBeUndefined();
  });
});

describe("returnFeeRuleFor", () => {
  it("gives the card fee and the store-credit bonus for a Swiss delivery", () => {
    expect(returnFeeRuleFor("ch", {})).toEqual({ countryCode: "CH", eu: false, cardFeePercent: 0, storeCreditBonusPercent: 0, storeCreditBonusChf: 10 });
  });

  it("gives a full refund for an EU delivery", () => {
    expect(returnFeeRuleFor("FR", { [ENV_KEY]: "10" })).toEqual({ countryCode: "FR", eu: true, cardFeePercent: 0, storeCreditBonusPercent: 0, storeCreditBonusChf: 10 });
  });

  it("keeps the card fee when the country is unknown", () => {
    expect(returnFeeRuleFor(null, { [ENV_KEY]: "10" })).toEqual({ countryCode: null, eu: false, cardFeePercent: 10, storeCreditBonusPercent: 0, storeCreditBonusChf: 10 });
  });
});

describe("computeReturnRestockingFeeTotal", () => {
  it("uses Shopify line restocking fee amount when present", () => {
    const result = computeReturnRestockingFeeTotal({
      grossAmount: 189,
      lineItems: [{ restockingFeeAmount: 18.9, quantity: 1 }],
    });
    expect(result).toEqual({
      restockingFeeTotal: 18.9,
      netAmount: 170.1,
      appliedDefaultPercent: false,
    });
  });

  it("applies no default fee when no line fee is configured", () => {
    const result = computeReturnRestockingFeeTotal({
      grossAmount: 189,
      lineItems: [{ unitAmount: 189, quantity: 1, sku: "1167431-DCT-38" }],
    });
    expect(result).toEqual({
      restockingFeeTotal: 0,
      netAmount: 189,
      appliedDefaultPercent: false,
    });
  });

  it("applies the override instead of 5 % when one is set", () => {
    vi.stubEnv(ENV_KEY, "10");
    const result = computeReturnRestockingFeeTotal({
      grossAmount: 189,
      lineItems: [{ unitAmount: 189, quantity: 1 }],
    });
    expect(result).toEqual({ restockingFeeTotal: 18.9, netAmount: 170.1, appliedDefaultPercent: true });
  });

  it("keeps no default fee on an EU delivery", () => {
    const result = computeReturnRestockingFeeTotal({
      grossAmount: 189,
      lineItems: [{ unitAmount: 189, quantity: 1 }],
      countryCode: "DE",
    });
    expect(result).toEqual({ restockingFeeTotal: 0, netAmount: 189, appliedDefaultPercent: false });
  });

  it("still counts a fee Shopify set on the lines of an EU return", () => {
    const result = computeReturnRestockingFeeTotal({
      grossAmount: 200,
      lineItems: [{ restockingFeePercent: 10, unitAmount: 200, quantity: 1 }],
      countryCode: "FR",
    });
    expect(result).toEqual({ restockingFeeTotal: 20, netAmount: 180, appliedDefaultPercent: false });
  });

  it("prefers configured Shopify fee over default percent", () => {
    const result = computeReturnRestockingFeeTotal({
      grossAmount: 200,
      lineItems: [{ restockingFeePercent: 10, unitAmount: 200, quantity: 1 }],
    });
    expect(result.appliedDefaultPercent).toBe(false);
    expect(result.restockingFeeTotal).toBe(20);
    expect(result.netAmount).toBe(180);
  });
});
