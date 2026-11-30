import { describe, expect, it } from "vitest";
import {
  styleCandidatesFromWarehouseSku,
  warehouseSkuMatchesSize,
} from "../warehouseOfferIdentity";

describe("warehouse offer identity", () => {
  it("peels a size off the warehouse SKU to the style code", () => {
    expect(styleCandidatesFromWarehouseSku("205759-610-37-38")).toContain("205759-610");
    expect(styleCandidatesFromWarehouseSku("0129421/0129423 -44")).toContain("0129421/0129423");
  });

  it("matches the size token at the end of the SKU", () => {
    expect(warehouseSkuMatchesSize("205759-610-37-38", "EU 37-38")).toBe(true);
    expect(warehouseSkuMatchesSize("205759-610-37-38", "EU 38-39")).toBe(false);
    expect(warehouseSkuMatchesSize("0129421/0129423 -44", "EU 44")).toBe(true);
    expect(warehouseSkuMatchesSize("0129421/0129423 -44", "EU 45")).toBe(false);
  });
});
