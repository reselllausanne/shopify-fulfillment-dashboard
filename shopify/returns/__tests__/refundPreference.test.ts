import { describe, expect, it } from "vitest";
import {
  normalizeRefundChoice,
  parseRefundChoiceFromNote,
  refundChoiceNote,
} from "../refundPreference";

describe("customer refund choice", () => {
  it("normalizes the portal values, rejects the rest", () => {
    expect(normalizeRefundChoice("store_credit")).toBe("store_credit");
    expect(normalizeRefundChoice("original_payment")).toBe("original_payment");
    expect(normalizeRefundChoice("card")).toBe("original_payment");
    expect(normalizeRefundChoice("")).toBeNull();
    expect(normalizeRefundChoice("gift")).toBeNull();
    expect(normalizeRefundChoice(undefined)).toBeNull();
  });

  it("round-trips through the customer note of a return line", () => {
    for (const choice of ["store_credit", "original_payment"] as const) {
      const note = `Trop petit ${refundChoiceNote(choice)}`;
      expect(parseRefundChoiceFromNote(note)).toBe(choice);
    }
    expect(parseRefundChoiceFromNote("Trop petit")).toBeNull();
    expect(parseRefundChoiceFromNote(null)).toBeNull();
  });
});
