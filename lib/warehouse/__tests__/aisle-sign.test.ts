import { describe, expect, it } from "vitest";
import { layoutAisleSign, renderAisleSignPdf } from "../labels";

const input = {
  sector: "A",
  rowNo: 1,
  rowShortCode: "A-01",
  racks: [1, 2, 3].map((n) => ({ shortCode: `A-01-0${n}`, levels: [1, 2, 3, 4] })),
};

describe("aisle sign", () => {
  it("is A4 landscape with aisle, racks and levels, nothing off-page", () => {
    const l = layoutAisleSign(input);
    expect([l.widthMm, l.heightMm]).toEqual([297, 210]);
    const all = l.texts.map((t) => t.text);
    expect(all).toEqual(expect.arrayContaining(["A-01", "Rack 2", "A-01-03", "Étages 1 · 2 · 3 · 4"]));
    for (const r of l.rects) expect(r.x >= 0 && r.y >= 0 && r.x + r.w <= 297 && r.y + r.h <= 210).toBe(true);
    for (const t of l.texts) expect(t.x >= 0 && t.y <= 210).toBe(true);
  });
  it("renders a one-page PDF", () => {
    const pdf = renderAisleSignPdf(input).toString("latin1");
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf).toContain("/Count 1");
    expect(pdf).toContain("/MediaBox [0 0 841.89");
  });
});
