import { describe, expect, it } from "vitest";
import { isNerPartnerKey } from "./alternativeProducts";

describe("isNerPartnerKey", () => {
  it("accepts the canonical key only", () => {
    expect(isNerPartnerKey("NER")).toBe(true);
    for (const k of ["ner", "Ner", "nER", " NER", "NER ", "NER_2", "NERD", "", null, undefined]) {
      expect(isNerPartnerKey(k as string | null | undefined)).toBe(false);
    }
  });
});
