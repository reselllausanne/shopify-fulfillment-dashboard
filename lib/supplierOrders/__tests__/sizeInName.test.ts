import { describe, expect, it } from "vitest";
import { buildWhatsAppMessage, groupForMessage } from "../message";
import { pictureGroups } from "../picture";
import { sizeAtEndOfName, splitSizeFromName } from "../sizeInName";

describe("size written in the name (Galaxus orders)", () => {
  it("reads the size in the last brackets", () => {
    expect(sizeAtEndOfName("Ugg Classic Ultra Mini (38)")).toBe("38");
    expect(sizeAtEndOfName("Puma Speedcat Wedge (Women's) (38.5)")).toBe("38.5");
    expect(sizeAtEndOfName("Nike Air (42 2/3)")).toBe("42 2/3");
    expect(sizeAtEndOfName("Crocs Classic (45-46)")).toBe("45-46");
    expect(sizeAtEndOfName("Hoodie (XL)")).toBe("XL");
    expect(sizeAtEndOfName("Boot (EU 39)")).toBe("EU 39");
  });

  it("leaves brackets that are not a size", () => {
    expect(sizeAtEndOfName("Ugg Tasman (Women's)")).toBeNull();
    expect(sizeAtEndOfName("Jordan 4 Retro (2023)")).toBeNull();
    expect(sizeAtEndOfName("Air Max (GS)")).toBeNull();
    expect(sizeAtEndOfName("Ugg Classic Ultra Mini")).toBeNull();
    expect(sizeAtEndOfName("Something (99)")).toBeNull();
  });

  it("moves the size out of the name, keeps a known size", () => {
    expect(splitSizeFromName("Ugg Classic Ultra Mini (38)", null)).toEqual({ productName: "Ugg Classic Ultra Mini", sizeLabel: "38" });
    expect(splitSizeFromName("Ugg Classic Ultra Mini (38)", "38")).toEqual({ productName: "Ugg Classic Ultra Mini", sizeLabel: "38" });
    expect(splitSizeFromName("Ugg Classic Ultra Mini (38)", "EU 38")).toEqual({ productName: "Ugg Classic Ultra Mini", sizeLabel: "EU 38" });
    expect(splitSizeFromName("Odd name (38)", "40")).toEqual({ productName: "Odd name (38)", sizeLabel: "40" });
    expect(splitSizeFromName("Nike Dunk", "42")).toEqual({ productName: "Nike Dunk", sizeLabel: "42" });
  });

  it("WhatsApp text: one model, its sizes, never 'size not specified' when the name says it", () => {
    const lines = [
      ...Array.from({ length: 3 }, () => ({ productName: "Ugg Classic Ultra Mini (38)", sku: "1116109-CHE", quantity: 1 })),
      { productName: "Ugg Classic Ultra Mini (37)", sku: "1116109-CHE", quantity: 2 },
      { productName: "Ugg Classic Ultra Mini Platform (36)", sku: "1135092-CHE", quantity: 1 },
    ];
    const groups = groupForMessage(lines);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ productName: "Ugg Classic Ultra Mini", quantity: 5, sizes: [{ sizeLabel: "37", quantity: 2 }, { sizeLabel: "38", quantity: 3 }] });
    const text = buildWhatsAppMessage({ reference: "CF-1", lines });
    expect(text).not.toContain("Size not specified");
    expect(text).toContain("Size 38: 3 pairs");
    const pics = pictureGroups(lines.map((l) => ({ ...l, imageUrl: "https://img.example.com/a.jpg" })));
    expect(pics[0].imageUrl).toBe("https://img.example.com/a.jpg");
  });
});

describe("size in the name: the other ways Galaxus writes it", () => {
  it("two sizes, notations, packs, trousers", () => {
    expect(splitSizeFromName("Crocs Classic Clog Lightning McQueen (45, 46)", null)).toEqual({ productName: "Crocs Classic Clog Lightning McQueen", sizeLabel: "45-46" });
    expect(splitSizeFromName("Hoka Speedgoat 6 GTX (42 2/3, 42.5)", null)).toEqual({ productName: "Hoka Speedgoat 6 GTX", sizeLabel: "42 2/3" });
    expect(splitSizeFromName("SAXX Boxer Vibe (Single pack, S)", null)).toEqual({ productName: "SAXX Boxer Vibe (Single pack)", sizeLabel: "S" });
    expect(splitSizeFromName("Supreme Hanes Crew Socks (4 Pack) Heather Grey (pack of 4, One size)", null)).toEqual({ productName: "Supreme Hanes Crew Socks (4 Pack) Heather Grey (pack of 4)", sizeLabel: "One size" });
    expect(splitSizeFromName("Under Armour UA Drive Tapered Pant (W32/L30)", null)).toEqual({ productName: "Under Armour UA Drive Tapered Pant", sizeLabel: "W32/L30" });
  });

  it("no size: volumes, sets, consoles, editions", () => {
    for (const n of [
      "North Face Base Camp (50 l)",
      "LEGO Disney 43222 - Disney Kasteel (4837 Parts, 18 years, LEGO Disney, LEGO Rare sets)",
      "Nintendo amiibo Wolf-Link (2DS, 2DS XL, 3DS, 3DS XL, Switch, Wii U)",
      "LEGO Duplo Steam Train Set 10874 (10874)",
      "LEGO Creator 3in1 Exotic Parrot Set 31136 (7 years, LEGO Creator 3in1)",
      "Supreme Washed Chino Twill Camp Cap (SS23) Black",
    ])
      expect(sizeAtEndOfName(n)).toBeNull();
  });

  it("the picture says it is a size", () => {
    const pics = pictureGroups([{ productName: "Ugg Classic Ultra Mini (38)", sku: "1116109-CHE", quantity: 24 }]);
    expect(pics[0].sizes).toEqual([{ sizeLabel: "38", quantity: 24 }]);
  });
});
