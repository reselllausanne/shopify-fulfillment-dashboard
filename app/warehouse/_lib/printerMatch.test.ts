import { describe, expect, it } from "vitest";
import { matchPrinterName } from "./printerMatch";

describe("printer name on this computer", () => {
  it("takes the exact name first", () => {
    expect(matchPrinterName("Inateck PR40", ["HP LaserJet", "Inateck PR40"]).match).toBe("Inateck PR40");
  });
  it("finds the same model under the Windows name", () => {
    expect(matchPrinterName("Inateck PR40", ["Microsoft Print to PDF", "Inateck PR40 Label Printer"]).match).toBe("Inateck PR40 Label Printer");
    expect(matchPrinterName("Inateck PR40", ["Microsoft Print to PDF", "inateck-pr40 (USB001)"]).match).toBe("inateck-pr40 (USB001)");
    expect(matchPrinterName("Inateck PR40 Label Printer", ["PR40", "Fax"]).match).toBe("PR40");
  });
  it("never guesses between two", () => {
    const r = matchPrinterName("Inateck PR40", ["Inateck PR40 USB", "Inateck PR40 Bluetooth"]);
    expect(r.match).toBeNull();
    expect(r.error).toMatch(/Plusieurs/);
  });
  it("lists what the computer has when nothing fits", () => {
    const r = matchPrinterName("Inateck PR40", ["Microsoft Print to PDF", "OneNote"]);
    expect(r.match).toBeNull();
    expect(r.error).toContain("Microsoft Print to PDF, OneNote");
  });
});
