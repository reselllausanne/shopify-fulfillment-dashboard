import { describe, expect, it } from "vitest";
import { foreignLanguage } from "./language";

describe("foreignLanguage", () => {
  it("keeps French titles and titles too short to tell", () => {
    for (const t of ["Bottes hautes", "Manteau beige Zara", "T-shirt Calvin Klein Jeans en", "Cardigan long Claudie Pierlot", "ugg 41", "Jersey Calvin Klein", "Boots style Ugg", "Manteau  rouge en laine, chic, féminine"]) {
      expect(foreignLanguage(t), t).toBeNull();
    }
  });
  it("spots sellers abroad by their title", () => {
    expect(foreignLanguage("Bellissimi stivali caldi donna")).toBe("it");
    expect(foreignLanguage("Casco esqui")).toBe("es");
    expect(foreignLanguage("Casaco comprido")).toBe("pt");
    expect(foreignLanguage("Lammfellhandschuhe")).toBe("de");
    expect(foreignLanguage("Furla Geldbörse")).toBe("de");
    expect(foreignLanguage("UGG winterlaarsjes")).toBe("nl");
  });
  it("English needs three words: French sellers title branded pieces in English too", () => {
    expect(foreignLanguage("North face puffer jacket")).toBeNull();
    expect(foreignLanguage("Polo Ralph Lauren Shiny Black Puffer Jacket", ["Ralph Lauren"])).toBeNull();
    expect(foreignLanguage("Dust bag Calvin Klein")).toBeNull();
    expect(foreignLanguage("Black leather ankle boots size 39")).toBe("en");
  });
  it("two French words win over a foreign one", () => {
    expect(foreignLanguage("Vintage leather jacket Veste Cuir Vintage brown Marron Size L")).toBeNull();
  });
  it("ignores the brand and her own search words", () => {
    expect(foreignLanguage("The North Face 700", ["The North Face"])).toBeNull();
    expect(foreignLanguage("Stivali", ["Nero Giardini"])).toBe("it");
    expect(foreignLanguage("Nero Giardini", ["Nero Giardini"])).toBeNull();
  });
});
