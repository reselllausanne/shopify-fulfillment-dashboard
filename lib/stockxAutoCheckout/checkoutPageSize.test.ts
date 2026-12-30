import { describe, expect, it } from "vitest";
import { checkoutPageSizeEu, euSizeNumber, euSizesDiffer } from "@/lib/stockxAutoCheckout/kickdbSizeUs";

describe("size printed on the StockX /buy page", () => {
  it("reads the French and English pages, thirds and no-break space included", () => {
    expect(checkoutPageSizeEu("Retour\n\nHoka Bondi 9\n\nTaille\u00a0:\n\nEU 41 1/3\n\nNouveautés vérifiées")).toBe("41 1/3");
    expect(checkoutPageSizeEu("Back\nNike Dunk\nSize:\nEU 42.5\nVerified")).toBe("42.5");
  });
  it("no EU shoe size on the page: nothing to compare", () => {
    expect(checkoutPageSizeEu("Taille :\nUS M\n")).toBeNull();
    expect(checkoutPageSizeEu("Size: US W | Lowest Asks\nUS W 5")).toBeNull();
    expect(checkoutPageSizeEu("Taille :\nEU 39-40\n")).toBeNull();
    expect(checkoutPageSizeEu("")).toBeNull();
  });
  it("another size is refused, the same size in any spelling is not", () => {
    expect(euSizesDiffer("43 1/3", "41 1/3")).toBe(true);
    expect(euSizesDiffer("44.5", "EU 44,5")).toBe(false);
    expect(euSizesDiffer("41 1/3", "41⅓")).toBe(false);
    expect(euSizesDiffer("41", "OS")).toBe(false);
    expect(euSizesDiffer("41", "9.5W")).toBe(false);
  });
  it("US numbers and letters are not EU sizes", () => {
    expect(euSizeNumber("9")).toBeNull();
    expect(euSizeNumber("XL")).toBeNull();
    expect(euSizeNumber("40 2/3")).toBeCloseTo(40.667, 2);
  });
});
