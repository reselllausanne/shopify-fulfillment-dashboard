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
