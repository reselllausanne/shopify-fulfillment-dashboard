import { describe, expect, it } from "vitest";
import { IBAN_LENGTHS, checkIban, formatIban, iban97, isQrIban, isValidBic, isValidIban, maskIban, normalizeIban } from "../iban";

// Examples published in the ISO 13616 registry / by the national banks.
const VALID = [
  "CH93 0076 2011 6238 5295 7",
  "DE89 3704 0044 0532 0130 00",
  "FR14 2004 1010 0505 0001 3M02 606",
  "GB82 WEST 1234 5698 7654 32",
  "IT60 X054 2811 1010 0000 0123 456",
  "LI21 0881 0000 2324 013A A",
  "ES91 2100 0418 4502 0005 1332",
  "NL91 ABNA 0417 1643 00",
  "BE68 5390 0754 7034",
  "AT61 1904 3002 3457 3201",
];

describe("IBAN (ISO 13616, mod 97)", () => {
  it.each(VALID)("accepts %s", (iban) => {
    const r = checkIban(iban);
    expect(r.ok).toBe(true);
    expect(iban97(normalizeIban(iban))).toBe(1);
  });

  it("normalises case and separators", () => {
    expect(normalizeIban(" ch93-0076.2011 6238 5295 7 ")).toBe("CH9300762011623852957");
    expect(formatIban("CH9300762011623852957")).toBe("CH93 0076 2011 6238 5295 7");
  });

  it("rejects a wrong check digit (one digit changed)", () => {
    const r = checkIban("CH94 0076 2011 6238 5295 7");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/clé de contrôle/);
  });

  it("rejects two swapped digits and a wrong length", () => {
    expect(isValidIban("CH93 0076 2011 6238 5259 7")).toBe(false);
    const short = checkIban("CH93 0076 2011 6238 529");
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error).toMatch(/21 caractères/);
  });

  it("rejects empty, malformed and unknown countries", () => {
    expect(checkIban("").ok).toBe(false);
    expect(checkIban("1234").ok).toBe(false);
    expect(checkIban("XX00 1234").ok).toBe(false);
    expect(checkIban("CH93 0076 2011 6238 5295 !").ok).toBe(false);
  });

  it("refuses a QR-IBAN (institution 30000-31999) for a plain transfer", () => {
    // CH44 3199 9123 0008 8901 2 is the QR-IBAN example of the Swiss QR-bill documentation.
    expect(isQrIban("CH4431999123000889012")).toBe(true);
    const r = checkIban("CH4431999123000889012");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/QR-IBAN/);
    expect(isQrIban("CH9300762011623852957")).toBe(false);
  });

  it("knows the length of the usual countries", () => {
    expect(IBAN_LENGTHS.CH).toBe(21);
    expect(IBAN_LENGTHS.DE).toBe(22);
    expect(IBAN_LENGTHS.FR).toBe(27);
  });

  it("masks all but the start and the end", () => {
    const masked = maskIban("CH9300762011623852957");
    expect(masked.startsWith("CH93")).toBe(true);
    expect(masked.endsWith("2957".slice(-4)) || masked.endsWith("5295 7")).toBe(true);
    expect(masked).toContain("*");
    expect(masked.replace(/[\s*]/g, "").length).toBe(9);
    expect(maskIban("")).toBe("");
  });

  it("validates a BIC", () => {
    expect(isValidBic("BCVLCH2LXXX")).toBe(true);
    expect(isValidBic("bcvlch2l")).toBe(true);
    expect(isValidBic("BCVL")).toBe(false);
    expect(isValidBic("BCVLCH2LXX")).toBe(false);
  });
});
