import { describe, expect, it } from "vitest";
import { parseTagText, readStyleCode } from "../tagText";

const LINES = ["Cu1924-001", "NIKE AIR MAX INVIGOR", "Prix De Vente Conseillé", "- CHF 125,00", "_ Prix Le Plus Bas Des 30 Derniers Jours", "G&HI—166;660— -23%"];

describe("shelf tag text", () => {
  it("reads code, name, recommended price and the big price", () => {
    expect(parseTagText(LINES, "CGiF77.00\n")).toEqual({ styleColor: "CU1924-001", name: "NIKE AIR MAX INVIGOR", priceChf: 77, retailChf: 125 });
  });

  it("never guesses a price: unreadable or above the recommended one gives null", () => {
    expect(parseTagText(LINES, "]] y")?.priceChf).toBeNull();
    expect(parseTagText(LINES, "177.00")?.priceChf).toBeNull();
  });

  it("repairs letter/digit mix-ups by position, keeps old six-digit codes, ignores other text", () => {
    expect(readStyleCode("HF7O52-OIO")).toBe("HF7052-010");
    expect(readStyleCode("687977-020")).toBe("687977-020");
    expect(readStyleCode("CHF 75 d'achat")).toBeNull();
    expect(parseTagText(["CHF 75 d'achat"], "75.00")).toBeNull();
  });
});
