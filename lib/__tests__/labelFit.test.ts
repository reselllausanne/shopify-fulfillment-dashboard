import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { cropEurosenderLabel, eurosenderLabelBox, fitLabelPdf, fitPlan } from "@/lib/labelFit";

const MM = 72 / 25.4;
async function pdfOf(w: number, h: number) {
  const d = await PDFDocument.create();
  d.addPage([w, h]).drawText("label", { x: 40, y: h - 60, size: 20 });
  return d.save();
}
async function sizeOf(bytes: Uint8Array) {
  return (await PDFDocument.load(bytes)).getPage(0).getSize();
}

describe("labels sized to the roll", () => {
  it("turns La Poste's landscape label along a 4×6 roll", () => {
    expect(fitPlan(297, 209, 102 * MM, 152 * MM).rotate).toBe(true);
  });
  it("keeps a portrait 4×6 label straight", () => {
    expect(fitPlan(312, 460, 102 * MM, 152 * MM).rotate).toBe(false);
  });
  it("cuts the label out of Eurosender's Letter page", async () => {
    expect(eurosenderLabelBox(612, 792)).not.toBeNull();
    expect(eurosenderLabelBox(297, 209)).toBeNull();
    const s = await sizeOf(await cropEurosenderLabel(await pdfOf(612, 792)));
    expect(Math.round(s.width)).toBe(312);
    expect(Math.round(s.height)).toBe(460);
  });
  it("every label comes out at the roll's exact size", async () => {
    for (const src of [await pdfOf(297, 209), await pdfOf(612, 792)]) {
      const s = await sizeOf(await fitLabelPdf(src, { widthMm: 102, heightMm: 152 }));
      expect(s.width).toBeCloseTo(102 * MM, 1);
      expect(s.height).toBeCloseTo(152 * MM, 1);
    }
  });
});
