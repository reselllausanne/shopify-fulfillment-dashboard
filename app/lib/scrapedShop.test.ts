import { describe, expect, it } from "vitest";
import { germanText } from "./scrapedShop";

describe("germanText: what a German page can carry of a shop's text", () => {
  it("drops the size the model wears, in any language", () => {
    for (const s of [
      "Das Model ist 177 cm groß und trägt Größe S/36.",
      "Das Model isch 175 cm gross und trägt d Grössi 36.",
      "Our model is 189 cm/6,2 inches and is wearing size L.",
      "Our model (178 cm.) is wearing a size M.",
      "Our model (1,73 m) is wearing size 26.",
      "Johanne is 176 cm and wears a size M",
      "Das Model trägt Größe M und ist 180 cm groß.",
    ]) expect(germanText(s)).toBeNull();
    expect(germanText("Unser Modell ist 187 cm groß und trägt Größe L. Gerade geschnittener Cardigan mit Knopfleiste.")).toBe("Gerade geschnittener Cardigan mit Knopfleiste.");
  });

  it("drops the sentences in Swiss German, English and Danish, keeps the German ones", () => {
    expect(germanText("Erleb enkli Stil in dere trendige Oversize-Blazer, wo eifach über jede Look stylt chasch. Diese Bluse ist feminin und elegant.")).toBe("Diese Bluse ist feminin und elegant.");
    expect(germanText("This high-quality knitted t-shirt is both comfortable and stylish. Made with a blend of viscose and elastane, it will flatter your body.")).toBeNull();
    expect(germanText("Perfekt, um sowoh d’Alldags- wie au d’Abigoutfits schtilvoll z’vervollständige. Levi's Jeans, zeitlos und bequem.")).toBe("Levi's Jeans, zeitlos und bequem.");
    expect(germanText("Langarmet skjorte i flott grafisk trykk med 3/4 ermer og knappelukking.")).toBeNull();
    expect(germanText("Experience ultimate comfort with these high-waisted, loose-fit shorts. Du denim, mais avec du peps.")).toBeNull();
  });

  it("leaves a German text alone, its English fashion words, its lengths and its lines too", () => {
    const text = "Lässige Mom Fit Jeans im Used Look mit High Waist und Five Pocket Style. Die Länge beträgt 105 cm. Ideal für jeden Tag!";
    expect(germanText(text)).toBe(text);
    expect(germanText("Weicher Strick\nmit V-Ausschnitt")).toBe("Weicher Strick mit V-Ausschnitt");
    expect(germanText(null)).toBeNull();
    expect(germanText(" . ")).toBeNull();
  });
});
