import { describe, expect, it } from "vitest";
import { normalizeStyleCode, pickExactGoatHit, styleCodeFromRaw } from "@/scripts/lib/goatHeroCandidate";

describe("goatHeroCandidate", () => {
  it("normalizes style codes", () => {
    expect(normalizeStyleCode(" dd1391 100 ")).toBe("DD1391-100");
    expect(normalizeStyleCode("FV3767")).toBe("FV3767");
  });
  it("reads the style code from StockX raw json", () => {
    expect(styleCodeFromRaw({ sku: "dd1391-100" })).toBe("DD1391-100");
    expect(styleCodeFromRaw({})).toBeNull();
    expect(styleCodeFromRaw(null)).toBeNull();
  });
  it("only accepts an exact style code match", () => {
    const rows = [{ id: 1, sku: "DD1391-100X" }, { id: 2, sku: "dd1391 100" }];
    expect(pickExactGoatHit(rows, "DD1391-100")?.id).toBe(2);
    expect(pickExactGoatHit([{ id: 3, sku: "DD1391-101" }], "DD1391-100")).toBeNull();
  });
});
