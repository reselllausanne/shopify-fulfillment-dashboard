import { describe, expect, it } from "vitest";
import { normalizeEuLabel } from "./kickdbSizeUs";
import { stockxSizeQueryFromKickdbLabel } from "./sizeUsFallback";

describe("kickdb size fallback", () => {
  it("normalizes EU labels", () => {
    expect(normalizeEuLabel("EU 38")).toBe("38");
    expect(normalizeEuLabel("36,5")).toBe("36.5");
  });
  it("turns KickDB women's label into the StockX token (McQueen EU 38 = US W 8)", () => {
    expect(stockxSizeQueryFromKickdbLabel("US W 8")).toBe("8W");
  });
});
