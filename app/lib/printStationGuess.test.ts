import { describe, expect, it } from "vitest";
import { guessPrinters, looksLikeLabelPrinter } from "./printStationClient";

describe("guessPrinters", () => {
  it("picks the thermal printer for labels and the default office printer for A4", () => {
    const g = guessPrinters(["HP LaserJet Pro M404", "Zebra ZD421", "Save as PDF"], "HP LaserJet Pro M404");
    expect(g).toEqual({ label: "Zebra ZD421", a4: "HP LaserJet Pro M404" });
  });
  it("never takes the label printer or a PDF writer as A4", () => {
    const g = guessPrinters(["Microsoft Print to PDF", "Rollo_Printer", "Brother_HL_L2350DW"], "Rollo_Printer");
    expect(g).toEqual({ label: "Rollo_Printer", a4: "Brother_HL_L2350DW" });
  });
  it("the Canon is the A4 printer, whatever the default is; never its fax", () => {
    expect(guessPrinters(["BIXOLON SLP-DX420 label", "HP LaserJet", "Canon Fax", "Canon TS5300 series"], "HP LaserJet").a4).toBe("Canon TS5300 series");
    expect(guessPrinters(["BIXOLON SRP-770III", "Canon TS5300 series"], "BIXOLON SRP-770III").a4).toBe("Canon TS5300 series");
  });
  it("leaves a choice empty when nothing fits", () => {
    expect(guessPrinters(["Canon_TS5300"], null)).toEqual({ label: null, a4: "Canon_TS5300" });
    expect(guessPrinters([], null)).toEqual({ label: null, a4: null });
  });
  it("recognises common label printers", () => {
    for (const n of ["BIXOLON SLP-DX420", "Inateck_PR40", "Brother QL-820NWB", "DYMO LabelWriter 4XL", "Xprinter XP-420B", "MUNBYN ITPP941"]) expect(looksLikeLabelPrinter(n)).toBe(true);
    expect(looksLikeLabelPrinter("HP_OfficeJet_Pro_9010")).toBe(false);
  });
});
