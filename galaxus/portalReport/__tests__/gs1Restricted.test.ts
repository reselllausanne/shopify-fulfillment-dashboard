import { describe, expect, it } from "vitest";
import { gs1CheckDigitValid, gs1RestrictedReason } from "../gs1Restricted";

describe("gs1RestrictedReason (keys Galaxus flagged 'GTIN not globally valid' on 26 Nov 2026)", () => {
  const flagged: Array<[string, string]> = [
    ["000000001007", "UNALLOCATED_000000"],
    ["000002588728", "UNALLOCATED_000000"],
    ["04456148", "EAN8_RESERVED"],
    ["2000005397011", "RCN_EAN13_PREFIX_2"],
    ["2100000016877", "RCN_EAN13_PREFIX_2"],
    ["444444440198", "UPCA_NUMSYS_2_3_4_5"],
    ["500064981609", "UPCA_NUMSYS_2_3_4_5"],
    ["401008031117", "UPCA_NUMSYS_2_3_4_5"],
    ["0400577425341", "UPCA_NUMSYS_2_3_4_5"],
    ["10523811052381", "UPCA_NUMSYS_2_3_4_5"],
    ["52419253200151", "RCN_EAN13_PREFIX_2"],
    ["9999220460149", "COUPON_98_99"],
  ];
  it.each(flagged)("%s -> %s", (gtin, reason) => {
    expect(gs1RestrictedReason(gtin)).toBe(reason);
  });

  it("lets normal product GTINs through", () => {
    for (const g of ["198480965312", "0198480965312", "4066756349618", "3614272944337", "5901234123457", "9780201379624", "36000291452", "75678164125"]) {
      expect(gs1RestrictedReason(g), g).toBeNull();
    }
    expect(gs1RestrictedReason("abc")).toBeNull();
    expect(gs1RestrictedReason("123")).toBeNull();
    expect(gs1RestrictedReason(null)).toBeNull();
  });

  it("restricted keys still pass the local mod-10 check (the audit finding)", () => {
    for (const g of ["000000001007", "2000005397011", "500064981609", "04456148", "444444440198"]) {
      expect(gs1CheckDigitValid(g), g).toBe(true);
    }
    expect(gs1CheckDigitValid("198480965313")).toBe(false);
  });
});
