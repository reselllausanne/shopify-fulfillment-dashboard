import { describe, expect, it } from "vitest";
import { galaxusLineVatRate } from "./vatRate";

describe("Galaxus line VAT rate", () => {
  it("takes the rate from the tax amount when the file gives none", () => {
    expect(galaxusLineVatRate(undefined, "13.54", "167.20")).toBe("8.1");
    expect(galaxusLineVatRate("0", "10.38", "128.09")).toBe("8.1");
    expect(galaxusLineVatRate(undefined, "0.65", "25.00")).toBe("2.6");
  });
  it("snaps rounding noise on cheap articles to the legal rate", () => {
    expect(galaxusLineVatRate(undefined, "0.41", "5.00")).toBe("8.1");
  });
  it("keeps a given rate, and 0 when nothing says otherwise", () => {
    expect(galaxusLineVatRate("8.10", "13.54", "167.20")).toBe("8.1");
    expect(galaxusLineVatRate(undefined, undefined, "167.20")).toBe("0");
    expect(galaxusLineVatRate(undefined, "0", "167.20")).toBe("0");
  });
});
