import { describe, expect, it } from "vitest";
import { buildWhatsAppMessage } from "../message";
import { MODELS_PER_PICTURE, photoUrlAllowed, pictureGroups, pictureLayout, picturePages, wrapText } from "../picture";

const lines = [
  { productName: "UGG Classic Short II", sku: "1016223-CHE", sizeLabel: "EU 40", quantity: 8, imageUrl: null },
  { productName: "UGG Classic Short II", sku: "1016223-CHE", sizeLabel: "EU 38", quantity: 7, imageUrl: "https://cdn.example.com/ugg.jpg" },
  { productName: "Crocs Classic Clog", sku: "205759-610", sizeLabel: "EU 38-39", quantity: 20, imageUrl: "https://cdn.example.com/crocs.jpg" },
  { productName: "Cancelled <b>", sku: null, sizeLabel: "M", quantity: 1, status: "CANCELLED", imageUrl: "https://cdn.example.com/x.jpg" },
  { productName: "Beanie & Co", sku: null, sizeLabel: null, quantity: 10 },
];

describe("order picture for WhatsApp (Théo 23.12)", () => {
  it("numbers the models like the WhatsApp text, with the first photo a line has", () => {
    const groups = pictureGroups(lines);
    const text = buildWhatsAppMessage({ reference: "PO-1", lines });
    expect(groups.map((g) => `${g.no}. ${g.productName}`)).toEqual(["1. Beanie & Co", "2. Crocs Classic Clog", "3. UGG Classic Short II"]);
    for (const g of groups) expect(text).toContain(`${g.no}. ${g.productName}`);
    expect(groups[2].imageUrl).toBe("https://cdn.example.com/ugg.jpg");
    expect(groups[2].sizes.map((s) => s.sizeLabel)).toEqual(["EU 38", "EU 40"]);
    expect(groups[0].imageUrl).toBeNull();
  });

  it("splits past six models", () => {
    expect(picturePages(0)).toBe(1);
    expect(picturePages(MODELS_PER_PICTURE)).toBe(1);
    expect(picturePages(MODELS_PER_PICTURE + 1)).toBe(2);
  });

  it("wraps long names and cuts the last line", () => {
    expect(wrapText("one two three", 7, 3)).toEqual(["one two", "three"]);
    const cut = wrapText("aaa bbb ccc ddd eee", 7, 2);
    expect(cut).toHaveLength(2);
    expect(cut[1].endsWith("…")).toBe(true);
  });

  it("draws a slot per model, escapes the text, writes the size in words", () => {
    const groups = pictureGroups(lines);
    const layout = pictureLayout({ reference: "PO-1", dateText: "23 Dec 2026", page: 1, pages: 1, groups, totalModels: groups.length, totalPairs: 45 });
    expect(layout.photos).toHaveLength(3);
    expect(layout.svg).toContain("Beanie &amp; Co");
    expect(layout.svg).not.toContain("<b>");
    expect(layout.svg).toContain("Size EU 38 · 7 pairs");
    expect(layout.svg).toContain("Size not specified · 10 pairs");
    expect(layout.svg).toContain("Total: 45 pairs");
    expect(layout.height).toBeGreaterThan(3 * 260);
  });

  it("fetches photos only from the web", () => {
    expect(photoUrlAllowed("https://images.stockx.com/images/a.jpg")).toBe(true);
    expect(photoUrlAllowed("http://images.stockx.com/a.jpg")).toBe(false);
    expect(photoUrlAllowed("https://localhost/a.jpg")).toBe(false);
    expect(photoUrlAllowed("https://127.0.0.1/a.jpg")).toBe(false);
    expect(photoUrlAllowed("https://[::1]/a.jpg")).toBe(false);
    expect(photoUrlAllowed("https://intranet/a.jpg")).toBe(false);
    expect(photoUrlAllowed("not a url")).toBe(false);
  });
});
