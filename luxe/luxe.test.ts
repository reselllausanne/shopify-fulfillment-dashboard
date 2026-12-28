import { describe, expect, it } from "vitest";
import { luxePrice, luxeRef, productSetInput, type Piece } from "./product";
import { parseDetail, titleMaterials, toFiche, yearLabel, type SupplierDetail } from "./supplier";

const detail: SupplierDetail = {
  condition: "Good",
  location: "Netherlands",
  ready: true,
  defects: "Corners Feature(s) Minor Wear. Handle/Strap Feature(s) Minor Stains. Corners Feature(s) Minor Scratches. Corners Feature(s) Minor Wear.",
  spec: { Color: "Red", "Product Materials": "Calf Leather", "Year of Manufacture": "2018-2023", Inclusions: "Dust bag, Box" },
  meas: { Width: "18.5 cm", Length: "13.5 cm", Depth: "7 cm" },
};

describe("parseDetail", () => {
  it("reads condition, stock, marks, facts and sizes from the product page", () => {
    const html = `<div class="condition-scale" data-condition="Excellent"></div>
      <p class="product__text inline-richtext caption " >Location: Netherlands</p><p class="product__text inline-richtext caption " >Ready to Ship<modal></modal></p>
      <p class="product__text inline-richtext subtitle">Condition details</p> <p class="product__text inline-richtext">Front Feature(s) Minor Wear.</p>
      <div class="label">Color</div> <div class="value">Black</div><span class="label">Width</span> <span class="value">27.5 cm</span>`;
    expect(parseDetail(html)).toEqual({ condition: "Excellent", location: "Netherlands", ready: true, defects: "Front Feature(s) Minor Wear.", spec: { Color: "Black" }, meas: { Width: "27.5 cm" } });
  });
  it("does not take the « Ready to Ship » of the help window for the piece's own", () => {
    expect(parseDetail(`<p class="product__text inline-richtext caption " >Location: Supplier</p><p class="x inline-richtext caption">Subject to Supply</p><h2>Ready to Ship</h2>`).ready).toBe(false);
  });
});

describe("toFiche", () => {
  it("groups marks by part, once each", () => {
    const r = toFiche(detail);
    expect("fiche" in r && r.fiche.defects).toEqual([["corners", ["wear", "scratches"]], ["handle", ["stains"]]]);
    expect("fiche" in r && r.fiche.dims).toEqual([["width", 18.5], ["height", 13.5], ["depth", 7]]);
  });
  it("uses the colour checked on the photo rather than the supplier's", () => {
    const r = toFiche(detail, { color: "burgundy" });
    expect("fiche" in r && r.fiche.color).toBe("burgundy");
  });
  it.each([
    ["a heavy mark", { defects: "Zipper Feature(s) Moderate Rust/Tarnish." }],
    ["a mark we have no word for", { defects: "Practical Attachment Missing." }],
    ["a worn piece", { condition: "Fair" }],
    ["a piece in Japan", { location: "Japan" }],
    ["a piece the supplier does not hold", { ready: false }],
    ["an unknown accessory", { spec: { ...detail.spec, Inclusions: "Mirror" } }],
  ])("keeps out %s", (_, change) => {
    expect(toFiche({ ...detail, ...change })).toHaveProperty("out");
  });
});

describe("yearLabel", () => {
  it.each([["2019", "2019"], ["2010-2011", "2010–2011"], ["2010-2026", null], ["", null], [undefined, null]])("%s → %s", (raw, label) => expect(yearLabel(raw)).toBe(label));
});

describe("titleMaterials", () => {
  it.each([
    ["LOEWE", "Small Raffia Anagram Basket Tote", ["raffia"]],
    ["Celine", "Small Triomphe Coated Canvas Bucket Bag", ["coated"]],
    ["Louis Vuitton", "Monogram Keepall Bandouliere 55", ["monogram"]],
    ["Louis Vuitton", "Damier Ebene Alma BB", ["damier"]],
    ["Saint Laurent", "Calfskin Monogram Blogger Bag", []],
    ["Dior", "Medium Woven Lambskin and Tweed Lady Dior", ["tweed"]],
  ])("%s %s", (house, title, codes) => expect(titleMaterials(house, title)).toEqual(codes));
});

describe("productSetInput", () => {
  const fiche = toFiche(detail);
  if (!("fiche" in fiche)) throw new Error("fiche attendue");
  const piece: Piece = {
    source: { id: 1, handle: "supplier-handle", sku: "ABCDEF1234567890", costEur: 1000, location: "Netherlands", checkedAt: "2026-12-29" },
    house: "Celine",
    name: { fr: "Sac Triomphe Teen, veau brillant", de: "", en: "" },
    type: "Sac bandoulière",
    photos: ["https://cdn.example/ABCDEF1234567890_1.jpg?v=1"],
    fiche: fiche.fiche,
  };
  const input = productSetInput(piece, { priceChf: luxePrice(1000, 0.9237), locationId: "loc" }) as any;
  it("prices at cost + 30 %, on a round ten", () => expect(input.variants[0].price).toBe("1200.00"));
  it("is a draft with one unit that cannot be oversold", () => {
    expect(input.status).toBe("DRAFT");
    expect(input.variants[0].inventoryPolicy).toBe("DENY");
    expect(input.variants[0].inventoryQuantities[0].quantity).toBe(1);
  });
  it("never shows the supplier's reference outside the private metafield", () => {
    const shown = JSON.stringify({ ...input, metafields: input.metafields.filter((m: any) => m.key !== "source"), files: input.files.map((f: any) => ({ ...f, originalSource: "" })) });
    expect(shown).not.toContain("ABCDEF1234567890");
    expect(shown).not.toContain("supplier-handle");
    expect(input.variants[0].inventoryItem.sku).toBe(`LUX-${luxeRef("ABCDEF1234567890")}`);
  });
});
