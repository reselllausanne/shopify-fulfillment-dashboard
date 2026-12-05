import { describe, expect, it } from "vitest";
import { readLastPushedExpress, sameShopifyPush } from "./lastPushed";

describe("sameShopifyPush", () => {
  const next = { normalSell: 200, expressSell: 240 };

  it("skips only when price and express both match", () => {
    expect(sameShopifyPush({ price: 200, express: 240 }, next)).toBe(true);
    expect(sameShopifyPush({ price: 200, express: 230 }, next)).toBe(false);
  });

  it("pushes when the express lane disappeared or came back", () => {
    expect(sameShopifyPush({ price: 200, express: 240 }, { ...next, expressSell: null })).toBe(false);
    expect(sameShopifyPush({ price: 200, express: null }, next)).toBe(false);
    expect(sameShopifyPush({ price: 200, express: null }, { ...next, expressSell: null })).toBe(true);
  });

  it("pushes again when express was never recorded", () => {
    expect(readLastPushedExpress({ source: "restock" })).toBeUndefined();
    expect(sameShopifyPush({ price: 200, express: undefined }, next)).toBe(false);
  });
});
