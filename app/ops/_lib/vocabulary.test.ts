import { describe, expect, it } from "vitest";
import { REFUND_POLICY, defaultRefund } from "./vocabulary";

describe("REFUND_POLICY (return rule of 2026-12-09)", () => {
  it("is 14 days, card −5 %, store credit +5 % (no more 10 %)", () => {
    expect(REFUND_POLICY).toMatchObject({ windowDays: 14, feePct: 0, storeCreditBonusPct: 0, storeCreditBonusChf: 10, defaultMethod: "store_credit" });
  });
});

describe("defaultRefund", () => {
  it("refunds the card in full", () => {
    expect(defaultRefund(200, "original")).toEqual({ gross: 200, fee: 0, bonus: 0, amount: 200, method: "original" });
    expect(defaultRefund(139.9, "original", "CH")).toMatchObject({ fee: 0, amount: 139.9 });
  });

  it("refunds an EU delivery in full on the card", () => {
    expect(defaultRefund(200, "original", "FR")).toEqual({ gross: 200, fee: 0, bonus: 0, amount: 200, method: "original" });
  });

  it("adds 5 % to a store credit, in the EU too", () => {
    expect(defaultRefund(200, "store_credit")).toEqual({ gross: 200, fee: 0, bonus: 10, amount: 210, method: "store_credit" });
    expect(defaultRefund(200, "store_credit", "DE")).toMatchObject({ fee: 0, bonus: 10, amount: 210 });
  });
});
