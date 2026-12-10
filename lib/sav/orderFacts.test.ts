import { describe, expect, it } from "vitest";
import { isServiceLine, lineStage, normalizeOrderName, toOrderSearch, type MatchFacts } from "./orderFacts";

const match = (over: Partial<MatchFacts> = {}): MatchFacts => ({
  shopifyLineItemId: "1",
  stockxStatus: null,
  matchType: null,
  stockxOrderNumber: null,
  lastMilestoneKey: null,
  stockxLatestEstimatedDelivery: null,
  localStockLotId: null,
  ...over,
});
const open = { currentQuantity: 1, unfulfilledQuantity: 1 };

describe("what was typed in the search box", () => {
  it("reads an order number with or without #", () => {
    expect(toOrderSearch("8101")).toBe("name:#8101");
    expect(toOrderSearch(" #8101 ")).toBe("name:#8101");
  });
  it("reads an e-mail address", () => {
    expect(toOrderSearch("Client@Exemple.ch")).toBe("email:client@exemple.ch");
  });
  it("refuses anything that could widen the search", () => {
    expect(toOrderSearch("")).toBeNull();
    expect(toOrderSearch("8101 OR name:*")).toBeNull();
    expect(toOrderSearch("a b@c.ch")).toBeNull();
  });
  it("gives one spelling to an order name", () => {
    expect(normalizeOrderName("8101")).toBe("#8101");
    expect(normalizeOrderName("#8101")).toBe("#8101");
    expect(normalizeOrderName("81")).toBeNull();
    expect(normalizeOrderName("8101; drop")).toBeNull();
  });
});

describe("where a line stands", () => {
  it("the shop's quantities win over our purchase link", () => {
    expect(lineStage({ currentQuantity: 0, unfulfilledQuantity: 0 }, match({ stockxStatus: "DELIVERED" }))).toBe("REMOVED");
    expect(lineStage({ currentQuantity: 1, unfulfilledQuantity: 0 }, null)).toBe("SHIPPED");
  });
  it("no purchase link: nothing is bought", () => {
    expect(lineStage(open, null)).toBe("NOT_BOUGHT");
  });
  it("served from our own stock", () => {
    expect(lineStage(open, match({ stockxStatus: "PHYSICAL_STOCK" }))).toBe("IN_STOCK");
    expect(lineStage(open, match({ localStockLotId: "lot" }))).toBe("IN_STOCK");
    expect(lineStage(open, match({ stockxOrderNumber: "LOCAL-STOCK-12" }))).toBe("IN_STOCK");
  });
  it("reads the values found in real purchase links", () => {
    expect(lineStage(open, match({ stockxStatus: "BUYER_RECEIVED", lastMilestoneKey: "EXPRESS_CONFIRMED" }))).toBe("ARRIVED");
    expect(lineStage(open, match({ stockxStatus: "AC_SHIPPED", lastMilestoneKey: "DELIVERED_TO_SWISS_DISTRIBUTOR" }))).toBe("ARRIVED");
    expect(lineStage(open, match({ stockxStatus: "AC_SHIPPED", lastMilestoneKey: "EXPRESS_DELIVERED_TO_SWISS" }))).toBe("ARRIVED");
    for (const s of ["ORDER_CREATED", "SELLER_GENERATED_LABEL", "SELLER_SHIPPED", "SELLER_SHIPPED_DFS", "AC_RECEIVED", "AC_STAGED_TO_SHIP", "AC_SHIPPED", "LINKED_ORDER", "GOAT_MANUAL", "MANUAL_COST_ONLY"]) {
      expect(lineStage(open, match({ stockxStatus: s, lastMilestoneKey: "STOCKX_VERIFIED_AND_SHIPPED" })), s).toBe("BOUGHT");
    }
    expect(lineStage(open, match({ stockxStatus: "FIXED_PRICE_COST", matchType: "fixed_price_cost" }))).toBe("IN_STOCK");
    expect(lineStage(open, match({ stockxStatus: "MONEY_KICKZ_COST", matchType: "money_kickz_cost" }))).toBe("IN_STOCK");
    expect(lineStage(open, match({ stockxStatus: "CANCELLED", lastMilestoneKey: "SELLER_SHIPPED_TO_STOCKX" }))).toBe("SUPPLIER_CANCELLED");
  });
  it("supplier leg: cancelled, arrived, on its way", () => {
    expect(lineStage(open, match({ stockxStatus: "CANCELED" }))).toBe("SUPPLIER_CANCELLED");
    expect(lineStage(open, match({ stockxStatus: "SHIPPED", lastMilestoneKey: "BUYER_RECEIVED" }))).toBe("ARRIVED");
    expect(lineStage(open, match({ stockxStatus: "SHIPPED" }))).toBe("BOUGHT");
  });
});

describe("service lines", () => {
  it("parcel protection is not an article", () => {
    expect(isServiceLine("Protection du colis", null)).toBe(true);
    expect(isServiceLine("Anything", match({ stockxStatus: "PACKAGE_PROTECTION" }))).toBe(true);
    expect(isServiceLine("Anything", match({ matchType: "package_protection" }))).toBe(true);
  });
  it("a shoe is an article", () => {
    expect(isServiceLine("Nike Dunk Low Panda", match({ stockxStatus: "SHIPPED" }))).toBe(false);
  });
});
