import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildUnpaidReturnLabelPdf } from "../label";

describe("buildUnpaidReturnLabelPdf", () => {
  it("makes a one-page A6 PDF with our address, accents and umlauts included", async () => {
    const bytes = await buildUnpaidReturnLabelPdf({
      reference: "#7994-R1",
      address: { name1: "Solutions Manzinali", name2: "Retours – Résell", street: "Chemin de bas de plan 6", zip: "1030", city: "Bussigny", country: "CH", phone: null, email: null },
    });
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect(Math.round(width)).toBe(298);
    expect(Math.round(height)).toBe(420);
  });

  it("drops characters the PDF font cannot draw instead of failing", async () => {
    const bytes = await buildUnpaidReturnLabelPdf({
      reference: "#8040-R1 ✓ 🎁",
      address: { name1: "Solutions Manzinali", name2: null, street: "Chemin de bas de plan 6", zip: "1030", city: "Bussigny", country: "CH", phone: null, email: null },
    });
    expect(bytes.length).toBeGreaterThan(1000);
  });
});
