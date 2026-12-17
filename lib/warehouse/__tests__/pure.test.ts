import { BinaryBitmap, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from "@zxing/library";
import { describe, expect, it } from "vitest";
import { buildLevelCode, buildLevelShortCode, buildUnitLabelCode, classifyScan, isValidGtinChecksum, stripScannerTransport, toCsv, unitShortRef } from "../codes";
import { parseCsv } from "../imports";
import { LABEL_PROFILES, layoutLabel, locationReadingLines, qrMatrix, renderLabelSvg, renderLabelsPdf, type PairLabelPayload } from "../labels";
import { assertValidOpKey, hashRequest } from "../operations";
import { computeBreakdown, computeStockxProposal, effectiveCommissionRate, priceForMode } from "../pricing";

const UUID = "2f6c1a7e-9b3d-4c21-8e5f-0a1b2c3d4e5f";

describe("codes — scan classification (A16–A30, C01)", () => {
  it("recognises our unit label and normalises case", () => {
    const c = classifyScan(`${UUID.toUpperCase()}-ch01`);
    expect(c).toEqual({ kind: "UNIT_LABEL", code: `${UUID}-CH01`, unitId: UUID, issuingSiteCode: "CH01" });
  });

  it("strips scanner transport (CR/LF, AIM prefix) without altering the code", () => {
    expect(stripScannerTransport(`]Q1${UUID}-CH01\r\n`)).toBe(`${UUID}-CH01`);
    expect(classifyScan(`\t${UUID}-CH01\r`).kind).toBe("UNIT_LABEL");
  });

  it("treats a foreign UUID-shaped code as an external reference, never as our identity", () => {
    expect(classifyScan(UUID).kind).toBe("EXTERNAL_UUID_REF");
    // version nibble 1 → not a v4 → not ours even with a site-like suffix
    expect(classifyScan("2f6c1a7e-9b3d-1c21-8e5f-0a1b2c3d4e5f-CH01").kind).toBe("EXTERNAL_UUID_REF");
    expect(classifyScan(`${UUID}-OLDSYS`).kind).toBe("EXTERNAL_UUID_REF");
  });

  it("classifies locations, GTIN and refuses a spreadsheet-mangled number", () => {
    expect(classifyScan("ch01-a-r03-t02-n04")).toEqual({ kind: "LOCATION", code: "CH01-A-R03-T02-N04", siteCode: "CH01" });
    expect(classifyScan("CH01-CART-01").kind).toBe("LOCATION");
    expect(classifyScan("0198480965312")).toMatchObject({ kind: "GTIN", gtin: "0198480965312" });
    expect(classifyScan("1.98481E+11")).toEqual({ kind: "MANGLED_NUMBER", raw: "1.98481E+11" });
    expect(classifyScan("   ").kind).toBe("EMPTY");
    expect(classifyScan("hello world").kind).toBe("UNKNOWN");
  });

  it("keeps GTIN leading zeros and checks the GS1 check digit", () => {
    expect(isValidGtinChecksum("4006381333931")).toBe(true);
    expect(isValidGtinChecksum("4006381333932")).toBe(false);
    expect(isValidGtinChecksum("036000291452")).toBe(true); // UPC-A with leading zero
    const c = classifyScan("036000291452");
    expect(c).toMatchObject({ kind: "GTIN", gtin: "036000291452", checksumValid: true });
  });

  it("builds label, short reference and location codes deterministically", () => {
    expect(buildUnitLabelCode(UUID.toUpperCase(), "ch01")).toBe(`${UUID}-CH01`);
    expect(() => buildUnitLabelCode("not-a-uuid", "CH01")).toThrow();
    expect(() => buildUnitLabelCode(UUID, "SWISS")).toThrow();
    expect(unitShortRef(UUID)).toBe("2F6C-1A7E");
    expect(buildLevelCode({ siteCode: "CH01", sector: "A", rowNo: 3, rackNo: 2, levelNo: 4 })).toBe("CH01-A-R03-T02-N04");
    expect(buildLevelShortCode({ sector: "A", rowNo: 3, rackNo: 2, levelNo: 4 })).toBe("A-03-02-4");
  });

  it("CSV export neutralises formula injection and quotes separators", () => {
    const csv = toCsv(["a", "b"], [["=SUM(A1)", 'x;"y"']]);
    expect(csv).toContain("'=SUM(A1)");
    expect(csv).toContain('"x;""y"""');
  });
});

describe("idempotency keys (C06–C09)", () => {
  it("accepts 8–120 safe characters only", () => {
    expect(() => assertValidOpKey("rcv-12345678")).not.toThrow();
    expect(() => assertValidOpKey("short")).toThrow();
    expect(() => assertValidOpKey("has space 12345")).toThrow();
    expect(() => assertValidOpKey(undefined)).toThrow();
    expect(() => assertValidOpKey("x".repeat(121))).toThrow();
  });

  it("request hash is stable across key order and ignores undefined", () => {
    expect(hashRequest({ a: 1, b: [1, { c: 2, d: undefined }] })).toBe(hashRequest({ b: [1, { c: 2 }], a: 1 }));
    expect(hashRequest({ a: 1 })).not.toBe(hashRequest({ a: 2 }));
  });
});

describe("labels (A31–A40)", () => {
  const payload: PairLabelPayload = { kind: "PAIR", code: `${UUID}-CH01`, unitId: UUID, title: "Nike Air Force 1 '07", sizeLabel: "EU 42.5", styleCode: "CW2288-111", isReprint: false };

  it("QR matrix is square, deterministic and large enough for 41 characters at level Q", () => {
    const a = qrMatrix(payload.code);
    const b = qrMatrix(payload.code);
    expect(a.size).toBe(b.size);
    expect(a.dark).toEqual(b.dark);
    expect(a.size).toBeGreaterThanOrEqual(29);
    expect(a.dark.length).toBe(a.size * a.size);
    expect(qrMatrix(`${UUID}-DE01`).dark).not.toEqual(a.dark);
  });

  it("pair label fits 50 × 30 mm with a quiet zone and modules ≥ 0.33 mm (300 dpi ≥ 4 dots)", () => {
    const { widthMm, heightMm } = LABEL_PROFILES.PAIR;
    const layout = layoutLabel(payload, widthMm, heightMm);
    expect(layout.widthMm).toBe(50);
    expect(layout.heightMm).toBe(30);
    for (const r of layout.rects) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(widthMm + 1e-6);
      expect(r.y + r.h).toBeLessThanOrEqual(heightMm + 1e-6);
    }
    const moduleMm = Math.min(...layout.rects.map((r) => r.h));
    expect(moduleMm).toBeGreaterThanOrEqual(0.33);
    const texts = layout.texts.map((t) => t.text).join(" ");
  });

  /** Paint the label rects (that is all a QR is) and decode with zxing: proves the QR text on the printed label. */
  const decodeQr = (layout: ReturnType<typeof layoutLabel>) => {
    const px = 10;
    const W = Math.ceil(layout.widthMm * px);
    const H = Math.ceil(layout.heightMm * px);
    const lum = new Uint8ClampedArray(W * H).fill(255);
    for (const r of layout.rects)
      for (let y = Math.round(r.y * px); y < Math.round((r.y + r.h) * px); y += 1)
        for (let x = Math.round(r.x * px); x < Math.round((r.x + r.w) * px); x += 1) lum[y * W + x] = 0;
    return new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, W, H)))).getText();
  };
  const boldMm = (t: { text: string; sizePt: number }) => t.text.length * t.sizePt * 0.5 * (25.4 / 72); // lower bound only

  it("pair label (W-45): QR + FULL code like StockX, 3 bold lines, QR content unchanged and decodable", () => {
    const l = layoutLabel(payload, 50, 30);
    const [g1, g2, g3, g4, g5] = UUID.toUpperCase().split("-");
    expect(l.texts.map((t) => t.text)).toEqual([`${g1}-`, `${g2}-${g3}-${g4}-`, `${g5}-CH01`]);
    expect(l.texts.every((t) => t.bold)).toBe(true);
    expect(l.texts[0].sizePt).toBeGreaterThanOrEqual(12);
    expect(l.texts[0].sizePt).toBeGreaterThan(l.texts[1].sizePt * 1.5);
    for (const t of l.texts.slice(1)) expect(t.sizePt).toBeGreaterThanOrEqual(6.5);
    const all = l.texts.map((t) => t.text).join(" ");
    expect(all).not.toMatch(/Nike|42|CW2288|EU/);
    // QR: modules >= 0.5 mm, decodes to EXACTLY the registered code, whole drawing inside the label
    expect(Math.min(...l.rects.map((r) => r.h))).toBeGreaterThanOrEqual(0.5);
    expect(decodeQr(l)).toBe(`${UUID}-CH01`);
    const qrRight = Math.max(...l.rects.map((r) => r.x + r.w));
    for (const r of l.rects) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.y + r.h).toBeLessThanOrEqual(30);
    }
    expect(qrRight).toBeLessThanOrEqual(26);
    for (const t of l.texts) {
      expect(t.x).toBeGreaterThan(qrRight);
      expect(t.y).toBeLessThanOrEqual(30);
      expect(boldMm(t) + t.x).toBeLessThanOrEqual(50);
    }
    expect(layoutLabel({ ...payload, title: "", sizeLabel: null, styleCode: null }, 50, 30)).toEqual(l);
  });

  describe("location labels (W-43, 50 x 30 since W-45)", () => {
    const lvl = { kind: "LOCATION" as const, code: "CH01-A-R01-T01-N01", shortCode: "A-01-01-1", locationKind: "Niveau" };
    const { widthMm, heightMm } = LABEL_PROFILES.LOCATION;
    const texts = (p: Parameters<typeof layoutLabel>[0]) => layoutLabel(p, widthMm, heightMm).texts;

    it("level 50 x 30: big short code, bold reading lines >= 7 pt, full code small, QR decodes to the code", () => {
      expect({ widthMm, heightMm }).toEqual({ widthMm: 50, heightMm: 30 });
      const l = layoutLabel(lvl, widthMm, heightMm);
      const t = l.texts;
      expect(t.map((x) => x.text)).toEqual(["A-01-01-1", "Secteur A \u00b7 Rang\u00e9e 1", "Rack 1 \u00b7 \u00c9tage 1", "CH01-A-R01-T01-N01"]);
      expect(t[0].sizePt).toBeGreaterThanOrEqual(12);
      for (const x of t.slice(1, 3)) {
        expect(x.bold).toBe(true);
        expect(x.sizePt).toBeGreaterThanOrEqual(7);
        expect(x.sizePt).toBeLessThan(t[0].sizePt);
      }
      expect(t[3].sizePt).toBeGreaterThanOrEqual(5.5);
      expect(t.some((x) => x.text === "Niveau")).toBe(false);
      for (const x of t) {
        expect(x.y).toBeLessThanOrEqual(heightMm);
        expect(x.y).toBeGreaterThan(0);
      }
      expect(Math.min(...l.rects.map((r) => r.h))).toBeGreaterThanOrEqual(0.5);
      for (const r of l.rects) {
        expect(r.x).toBeGreaterThanOrEqual(0);
        expect(r.x + r.w).toBeLessThanOrEqual(widthMm);
        expect(r.y).toBeGreaterThanOrEqual(0);
        expect(r.y + r.h).toBeLessThanOrEqual(heightMm);
      }
      expect(decodeQr(l)).toBe("CH01-A-R01-T01-N01");
      expect(l.rects).toEqual(layoutLabel({ ...lvl, shortCode: "ZZ", locationKind: "Niveau" }, widthMm, heightMm).rects);
      expect(renderLabelsPdf([{ payload: lvl, widthMm, heightMm }]).toString("latin1")).toContain("(Secteur A \\267 Rang\\351e 1)");
    });

    it("parses leading zeros and falls back to the short code", () => {
      expect(locationReadingLines({ code: "CH01-B-R12-T03-N10", shortCode: "B-12-03-10", locationKind: "LEVEL" })).toEqual(["Secteur B \u00b7 Rang\u00e9e 12", "Rack 3 \u00b7 \u00c9tage 10"]);
      expect(locationReadingLines({ code: "LEGACY", shortCode: "C-02-07-4", locationKind: "Niveau" })).toEqual(["Secteur C \u00b7 Rang\u00e9e 2", "Rack 7 \u00b7 \u00c9tage 4"]);
    });

    it("rack label: sector, row, rack", () => {
      expect(locationReadingLines({ code: "CH01-A-R01-T02", shortCode: "A-01-02", locationKind: "Rack" })).toEqual(["Secteur A \u00b7 Rang\u00e9e 1", "Rack 2"]);
    });

    it("non-matching / other kinds fall back to the kind word and never break", () => {
      expect(locationReadingLines({ code: "X", shortCode: "weird code", locationKind: "Niveau" })).toEqual([]);
      const t = texts({ kind: "LOCATION", code: "CH01-REC-01", shortCode: "REC-01", locationKind: "R\u00e9ception" });
      expect(t.map((x) => x.text)).toEqual(["REC-01", "R\u00e9ception", "CH01-REC-01"]);
      expect(t[1].sizePt).toBeGreaterThanOrEqual(8);
      const odd = texts({ kind: "LOCATION", code: "CH01-A-R01-T01-N01", shortCode: "level-x", locationKind: "Niveau" });
      expect(odd[1].text).toBe("Secteur A \u00b7 Rang\u00e9e 1");
    });

    it("long sector name is truncated, not overflowing", () => {
      const t = texts({ kind: "LOCATION", code: "CH01-ABCDEF-R01-T01-N01", shortCode: "ABCDEF-01-01-1", locationKind: "Niveau" });
      const tx = t[1].x;
      for (const x of t.slice(0, 3)) expect(tx + x.text.length * x.sizePt * 0.55 * (25.4 / 72)).toBeLessThanOrEqual(widthMm);
    });

    it("PAIR label unaffected by location logic", () => {
      expect(layoutLabel(payload, 50, 30).texts.some((x) => x.text.includes("Secteur"))).toBe(false);
    });
  });

  it("SVG and PDF render; a reprint is marked; one page per label", () => {
    const svg = renderLabelSvg(payload, 50, 30);
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain('width="50mm"');
    const pdf = renderLabelsPdf([
      { payload, widthMm: 50, heightMm: 30 },
      { payload: { ...payload, isReprint: true }, widthMm: 50, heightMm: 30 },
      { payload: { kind: "LOCATION", code: "CH01-A-R01-T01-N01", shortCode: "A-01-01-1", locationKind: "LEVEL" }, widthMm: 50, heightMm: 30 },
    ]);
    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-1.")).toBe(true);
    expect(text).toContain("/Count 3");
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    // 50 mm = 141.73 pt, 30 mm = 85.04 pt
    expect(text).toMatch(/MediaBox \[0 0 141\.7\d* 85\.0\d*\]/);
  });
});

describe("pricing math (B21–B30)", () => {
  const terms = { commissionRate: 0.1, fixedFee: 5 };

  it("public price → fees → net, rounded to the cent", () => {
    expect(computeBreakdown(200, terms)).toEqual({ publicPrice: 200, fees: 25, sellerNet: 175, margin: 25 });
    expect(computeBreakdown(129.99, terms)).toEqual({ publicPrice: 129.99, fees: 18, sellerNet: 111.99, margin: 18 });
  });

  it("never invents amounts when there is no agreement at all", () => {
    expect(computeBreakdown(200, null)).toEqual({ publicPrice: 200, fees: null, sellerNet: null, margin: null });
    expect(computeBreakdown(null, terms)).toEqual({ publicPrice: null, fees: null, sellerNet: null, margin: null });
  });

  it("an agreement without a stated commission applies the owner default of 10 % (as the settlement does)", () => {
    expect(effectiveCommissionRate({ commissionRate: null })).toBe(0.1);
    expect(effectiveCommissionRate({ commissionRate: 0.15 })).toBe(0.15);
    expect(effectiveCommissionRate(null)).toBeNull();
    expect(computeBreakdown(200, { commissionRate: null, fixedFee: null })).toEqual({ publicPrice: 200, fees: 20, sellerNet: 180, margin: 20 });
    expect(computeBreakdown(200, { commissionRate: null, fixedFee: 5 })).toEqual({ publicPrice: 200, fees: 25, sellerNet: 175, margin: 25 });
    // NET mode: the net the depositor wants, grossed up with the default commission.
    expect(priceForMode("NET", 90, { current: null, market: null, terms: { commissionRate: null, fixedFee: null } })).toEqual({ price: 100, skipped: null });
    expect(priceForMode("NET", 90, { current: null, market: null, terms: null }).price).toBeNull();
  });

  it("an explicit seller net wins and fees are the difference", () => {
    expect(computeBreakdown(200, terms, 150)).toEqual({ publicPrice: 200, fees: 50, sellerNet: 150, margin: 50 });
  });

  it("StockX 200 × 0.70 = 140, read as public price unless the agreement says seller net", () => {
    expect(computeStockxProposal({ basisAmount: 200, factor: 0.7, basisIs: "UNCONFIRMED", terms })).toMatchObject({ publicPrice: 140, sellerNet: 121, interpretedAs: "PUBLIC_PRICE" });
    expect(computeStockxProposal({ basisAmount: 200, factor: 0.7, basisIs: "PUBLIC_PRICE", terms })).toMatchObject({ publicPrice: 140 });
    expect(computeStockxProposal({ basisAmount: 200, factor: 0.7, basisIs: "SELLER_NET", terms })).toEqual({ publicPrice: null, fees: null, sellerNet: 140, margin: null, interpretedAs: "SELLER_NET" });
  });
});

describe("CSV parsing (A07, C28)", () => {
  it("handles BOM, semicolons, quotes and keeps values as text", () => {
    const { header, rows } = parseCsv('\uFEFFGTIN;Description;Quantité\r\n0198480965312;"Sac ""Elite""; blanc";2\r\n\r\n');
    expect(header).toEqual(["gtin", "description", "quantité"]);
    expect(rows).toEqual([["0198480965312", 'Sac "Elite"; blanc', "2"]]);
  });

  it("handles commas and embedded newlines", () => {
    const { rows } = parseCsv('a,b\n"line1\nline2",x\n');
    expect(rows).toEqual([["line1\nline2", "x"]]);
  });
});

describe("QZ options of a warehouse label (same builders as the /scan auto-print)", () => {
  const printer = { systemName: "Inateck PR40", mediaWidthMm: 50, mediaHeightMm: 30, dpi: 203, orientation: "landscape", marginMm: 0, useDriverPaperSize: false };
  const job = { widthMm: 50, heightMm: 30, printer };

  it("sends the media size, never rotated, even when the printer record says landscape", async () => {
    const { warehouseQzOptions } = await import("../qzPrintConfig");
    const { config, pdf } = warehouseQzOptions(job, "Inateck PR40");
    // The combination QZ's log shows on the Inateck as paper area 0,0:141,85 (50 x 30 mm).
    expect(config).toMatchObject({ units: "mm", orientation: "portrait", scaleContent: true, size: { width: 50, height: 30 }, margins: { top: 0, right: 0, bottom: 0, left: 0 } });
    expect(config.density as number).toBeCloseTo(203 / 25.4, 5);
    expect(pdf).toEqual({ pageWidth: 50, pageHeight: 30, ignoreTransparency: true });
    // Same result when the record already says portrait.
    expect(warehouseQzOptions({ ...job, printer: { ...printer, orientation: "portrait" } }, "x").config).toEqual(config);
  });

  it("a printer saved without dpi prints at 203 dpi, like the Inateck set-up that worked", async () => {
    const { warehouseQzOptions } = await import("../qzPrintConfig");
    const saved = warehouseQzOptions(job, "Inateck PR40").config;
    expect(warehouseQzOptions({ ...job, printer: { ...printer, dpi: null } }, "Inateck PR40").config).toEqual(saved);
  });

  it("matches the size of the PDF page it prints", () => {
    const pdf = renderLabelsPdf([{ payload: { kind: "TEST", text: "t", stationCode: "S", printerName: "P" }, widthMm: 50, heightMm: 30 }]).toString("latin1");
    const box = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf);
    expect(box).not.toBeNull();
    expect(Number(box![1]) * (25.4 / 72)).toBeCloseTo(50, 1);
    expect(Number(box![2]) * (25.4 / 72)).toBeCloseTo(30, 1);
  });

  it("keeps the driver-paper path as it was: no size, the stored orientation, the stored margin", async () => {
    const { warehouseQzOptions } = await import("../qzPrintConfig");
    const { config, pdf } = warehouseQzOptions({ ...job, printer: { ...printer, useDriverPaperSize: true, marginMm: 2 } }, "Brother QL");
    expect(config.size).toBeUndefined();
    expect(config.orientation).toBe("landscape");
    expect(config.margins).toEqual({ top: 2, right: 2, bottom: 2, left: 2 });
    expect(pdf).toBeUndefined();
  });
});
