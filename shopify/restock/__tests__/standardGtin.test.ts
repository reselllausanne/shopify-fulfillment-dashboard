import { describe, expect, it } from "vitest";
import { standardGtin } from "@/shopify/restock/gtinNormalize";
import { skuReference } from "@/lib/warehouseChannelStock/createMissing";

describe("standardGtin: one written form per barcode", () => {
  it("drops leading zeros, keeps a UPC at 12 digits, keeps EAN-13 and EAN-8", () => {
    expect(standardGtin("0198605189425")).toBe("198605189425");
    expect(standardGtin("00193145977099")).toBe("193145977099");
    expect(standardGtin("198605189425")).toBe("198605189425");
    expect(standardGtin("012345678905")).toBe("012345678905");
    expect(standardGtin("4068812981234")).toBe("4068812981234");
    expect(standardGtin("0004068812981234")).toBe("4068812981234");
    expect(standardGtin("01234565")).toBe("01234565");
    expect(standardGtin("")).toBe("");
  });
});

describe("skuReference: the reference a page's size carries", () => {
  it("drops the size, a depositor prefix and separators", () => {
    expect(skuReference("ner:BQ5453-001-17")).toBe("BQ5453001");
    expect(skuReference("DD1503-801-38.5")).toBe("DD1503801");
    expect(skuReference("IG6184-?")).toBe("IG6184");
  });
});
