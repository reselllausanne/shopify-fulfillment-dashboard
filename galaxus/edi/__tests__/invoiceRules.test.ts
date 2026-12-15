import { describe, expect, it } from "vitest";
import { invoicableQty, priceBlocker } from "../invoiceHoldRules";

describe("invoice hold", () => {
  it("leaves off only what we do not have and cannot buy", () => {
    expect(invoicableQty(3, 0, { secured: 1, blocker: null })).toBe(3);
    expect(invoicableQty(3, 0, { secured: 1, blocker: "NO_SELLER" })).toBe(1);
    expect(invoicableQty(2, 1, { secured: 1, blocker: "TOO_EXPENSIVE" })).toBe(0);
    expect(invoicableQty(1, 0, { secured: 1, blocker: "CANCELLED" })).toBe(1);
  });

  it("calls a price far too high above the buyer's own loss limit", () => {
    expect(priceBlocker(null, 100, 0.1)).toBe("NO_SELLER");
    expect(priceBlocker(109, 100, 0.1)).toBeNull();
    expect(priceBlocker(130, 100, 0.1)).toBe("TOO_EXPENSIVE");
  });
});
