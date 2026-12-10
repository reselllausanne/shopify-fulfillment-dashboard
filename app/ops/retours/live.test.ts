import { describe, expect, it } from "vitest";
import { returnFeeRuleFor } from "@/shopify/returns/restockingFee";
import { refundRuleHint } from "./live";

describe("refundRuleHint", () => {
  it("states the 5 % card fee for a Swiss delivery", () => {
    expect(refundRuleHint(returnFeeRuleFor("CH", {}), "original")).toBe("Règle : 5 % de frais de retour sur la carte ou TWINT.");
  });

  it("shows the server's card fee when it is overridden", () => {
    const rule = returnFeeRuleFor("CH", { SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT: "10" });
    expect(refundRuleHint(rule, "original")).toContain("10 %");
    expect(refundRuleHint(returnFeeRuleFor("CH", { SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT: "0" }), "original")).toContain("sans frais");
  });

  it("says an EU delivery is refunded in full", () => {
    expect(refundRuleHint(returnFeeRuleFor("FR", {}), "original")).toBe("Client livré dans l'UE (FR) : remboursement intégral, sans frais.");
  });

  it("tells that the store-credit bonus is not paid by the button yet", () => {
    for (const country of ["CH", "FR", null]) {
      const hint = refundRuleHint(returnFeeRuleFor(country, {}), "store_credit");
      expect(hint).toContain("plus 5 % de bonus");
      expect(hint).toContain("pas encore versé");
    }
  });
});
