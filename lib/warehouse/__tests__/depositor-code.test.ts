import { BinaryBitmap, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from "@zxing/library";
import { describe, expect, it } from "vitest";
import { ownDepositorCode } from "../config";
import { candidateCodeAt, depositorCodeBase, lettersOf, normalizeDepositorCode, reservedDepositorCodes, suggestDepositorCode } from "../depositorCodes";
import { DEPOSITOR_CODE_PT, LABEL_PROFILES, layoutLabel, renderLabelsPdf, type PairLabelPayload } from "../labels";

// Same UUID as the existing pair-label tests (zxing-js decodes it; it misses ~5 % of valid symbols of this size).
const UUID = "2f6c1a7e-9b3d-4c21-8e5f-0a1b2c3d4e5f";

describe("W-52 depositor code — generation and validation (pure)", () => {
  it("accepts 3 letters A-Z only, uppercased", () => {
    expect(normalizeDepositorCode(" ton ")).toEqual({ ok: true, code: "TON" });
    for (const bad of ["", "TO", "TONY", "T0N", "TÖN", "T N", "T-N", null, undefined, 123]) {
      const r = normalizeDepositorCode(bad as any);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toMatch(/3 lettres/);
    }
  });

  it("derives the base from the key, completed with the name, accents folded, padded with X", () => {
    expect(depositorCodeBase({ key: "TONY", name: "Tony" })).toBe("TONY");
    expect(lettersOf("Étienne-Müller 2")).toBe("ETIENNEMULLER");
    expect(depositorCodeBase({ key: "A1", name: "Zoé Shop" })).toBe("AZOESHOP");
    expect(depositorCodeBase({ key: "Q", name: "" })).toBe("QXX");
  });

  it("suggests TONY → TON, then resolves collisions deterministically", () => {
    const p = { key: "TONY", name: "Tony" };
    expect(suggestDepositorCode(p, [])).toBe("TON");
    expect(suggestDepositorCode(p, ["TON"])).toBe("TOA");
    expect(suggestDepositorCode(p, ["TON", "TOA", "TOB"])).toBe("TOC");
    // the 26 two-letter variants gone: first letter + AA, AB…
    const all26 = Array.from({ length: 26 }, (_, i) => `TO${String.fromCharCode(65 + i)}`);
    expect(suggestDepositorCode(p, all26)).toBe("TAA");
    // same input, same answer
    expect(suggestDepositorCode(p, ["TON"])).toBe(suggestDepositorCode(p, ["TON"]));
  });

  it("never suggests a reserved code (own stock STX, supplier NER)", () => {
    expect(reservedDepositorCodes()).toEqual(expect.arrayContaining(["STX", "NER"]));
    expect(suggestDepositorCode({ key: "STXSHOP", name: "x" }, [])).toBe("STA");
    expect(suggestDepositorCode({ key: "NERO", name: "Nero" }, [])).toBe("NEA");
  });

  it("gives NER to Nerny, the partner whose key is exactly NER, and to no one else", () => {
    expect(suggestDepositorCode({ key: "NER", name: "new_sole" }, [])).toBe("NER");
    expect(suggestDepositorCode({ key: "ner", name: "new_sole" }, [])).toBe("NEA");
    expect(reservedDepositorCodes()).toContain("NER");
  });

  it("candidate sequence covers every 3-letter code exactly once from n = 703 on, and starts with the base", () => {
    expect(candidateCodeAt("ABC", 0)).toBe("ABC");
    expect(candidateCodeAt("ABC", 1)).toBe("ABA");
    expect(candidateCodeAt("ABC", 26)).toBe("ABZ");
    expect(candidateCodeAt("ABC", 27)).toBe("AAA");
    expect(candidateCodeAt("ABC", 702)).toBe("AZZ");
    expect(candidateCodeAt("ABC", 703)).toBe("AAA");
    const tail = new Set<string>();
    for (let n = 703; n < 703 + 17576; n += 1) tail.add(candidateCodeAt("ABC", n));
    expect(tail.size).toBe(17576);
  });

  it("owner code is STX by default and configurable (3 letters only)", () => {
    const before = process.env.WAREHOUSE_OWN_CODE;
    try {
      delete process.env.WAREHOUSE_OWN_CODE;
      expect(ownDepositorCode()).toBe("STX");
      process.env.WAREHOUSE_OWN_CODE = "rls";
      expect(ownDepositorCode()).toBe("RLS");
      expect(reservedDepositorCodes()).toContain("RLS");
      process.env.WAREHOUSE_OWN_CODE = "R1";
      expect(ownDepositorCode()).toBe("STX");
    } finally {
      if (before === undefined) delete process.env.WAREHOUSE_OWN_CODE;
      else process.env.WAREHOUSE_OWN_CODE = before;
    }
  });
});

describe("W-52 depositor code — pair label layout", () => {
  const base: PairLabelPayload = { kind: "PAIR", code: `${UUID}-CH01`, unitId: UUID, title: "Nike Air Force 1 '07", sizeLabel: "EU 42.5", styleCode: "CW2288-111" };
  const { widthMm, heightMm } = LABEL_PROFILES.PAIR;
  const without = layoutLabel(base, widthMm, heightMm);
  const withCode = layoutLabel({ ...base, depositorCode: "TON" }, widthMm, heightMm);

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

  it("adds exactly one small bold text (the code); the three code lines and the QR are untouched", () => {
    expect(without.texts).toHaveLength(3);
    expect(withCode.texts).toHaveLength(4);
    // same code lines, same positions, same sizes: legibility of the code lines is not touched
    expect(withCode.texts.slice(0, 3)).toEqual(without.texts);
    // QR modules identical, QR content unchanged (scan compat)
    expect(withCode.rects).toEqual(without.rects);
    expect(decodeQr(withCode)).toBe(`${UUID}-CH01`);
  });

  it("the code is small (smaller than the first code line, ≤ the small lines) but ≥ 6 pt, bold, inside the label, clear of the code block", () => {
    const t = withCode.texts[3];
    expect(t.text).toBe("TON");
    expect(t.bold).toBe(true);
    expect(t.sizePt).toBe(DEPOSITOR_CODE_PT);
    expect(t.sizePt).toBeGreaterThanOrEqual(6);
    expect(t.sizePt).toBeLessThan(withCode.texts[0].sizePt / 1.5);
    const mm = 25.4 / 72;
    const w = 3 * 0.75 * t.sizePt * mm; // upper bound of 3 bold capitals (< 0.75 em each)
    expect(t.x).toBeGreaterThan(0);
    expect(t.x + w).toBeLessThanOrEqual(widthMm + 1e-6);
    expect(t.y).toBeLessThanOrEqual(heightMm);
    // no overlap with the last code line (baseline of line 3 + 1 mm margin above the code's cap height)
    const lastBaseline = withCode.texts[2].y;
    expect(t.y - t.sizePt * mm * 0.72).toBeGreaterThan(lastBaseline + 1);
    // right of the QR
    const qrRight = Math.max(...withCode.rects.map((r) => r.x + r.w));
    expect(t.x).toBeGreaterThan(qrRight);
    // no name, no size, no model on the label
    expect(withCode.texts.map((x) => x.text).join(" ")).not.toMatch(/Nike|42|CW2288|EU/);
  });

  it("prints nothing when there is no code or the code is not 3 letters (never a broken label)", () => {
    for (const depositorCode of [null, undefined, "", "TO", "TONY", "T0N", "to1"]) {
      expect(layoutLabel({ ...base, depositorCode }, widthMm, heightMm).texts).toEqual(without.texts);
    }
    // lower case input is accepted as the same code
    expect(layoutLabel({ ...base, depositorCode: "ton" }, widthMm, heightMm).texts[3].text).toBe("TON");
  });

  it("hides the code instead of overlapping when the media is too short for both", () => {
    const small = layoutLabel({ ...base, depositorCode: "TON" }, 50, 14);
    const plain = layoutLabel(base, 50, 14);
    expect(small.texts.length === plain.texts.length || small.texts.length === plain.texts.length + 1).toBe(true);
    if (small.texts.length > plain.texts.length) {
      const mm = 25.4 / 72;
      expect(small.texts[3].y - small.texts[3].sizePt * mm * 0.72).toBeGreaterThan(small.texts[2].y);
    }
  });

  it("every sample owner code renders a valid single-page 50 × 30 mm PDF", () => {
    for (const depositorCode of ["TON", "STX", "NER", "WWW", "MMM", "IJL"]) {
      const l = layoutLabel({ ...base, depositorCode }, widthMm, heightMm);
      expect(l.texts[3].x).toBeGreaterThan(30);
      // right-aligned to the 1.5 mm margin: WWW (3 × 0.944 em, the widest capitals) ends exactly there
      if (depositorCode === "WWW") expect(l.texts[3].x + 3 * 0.944 * DEPOSITOR_CODE_PT * (25.4 / 72)).toBeCloseTo(widthMm - 1.5, 3);
      const pdf = renderLabelsPdf([{ payload: { ...base, depositorCode }, widthMm, heightMm }]).toString("latin1");
      expect(pdf).toContain(`(${depositorCode}) Tj`);
      expect(pdf).toMatch(/\/MediaBox \[0 0 141\.73\d* 85\.03\d*\]/);
    }
  });
});
