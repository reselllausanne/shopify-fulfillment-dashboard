import { describe, expect, it } from "vitest";
import { businessDaysBetween, parseStockxEtaText } from "./etaText";

const now = new Date("2026-12-06T21:00:00Z");
const d = (iso: string) => new Date(iso).toISOString().slice(0, 10);

describe("parseStockxEtaText", () => {
  it("reads a single English date", () => {
    const w = parseStockxEtaText("by Dec 12", now)!;
    expect(d(w.min)).toBe("2026-12-12");
    expect(d(w.max)).toBe("2026-12-12");
  });

  it("reads an English range with two months", () => {
    const w = parseStockxEtaText("Arrives Dec 30 – Jan 5", now)!;
    expect(d(w.min)).toBe("2026-12-30");
    expect(d(w.max)).toBe("2027-01-05");
  });

  it("reads a same-month day range", () => {
    const w = parseStockxEtaText("Dec 12-15", now)!;
    expect(d(w.min)).toBe("2026-12-12");
    expect(d(w.max)).toBe("2026-12-15");
  });

  it("reads French text", () => {
    const w = parseStockxEtaText("Recevez votre commande d’ici le 15 déc.", now)!;
    expect(d(w.min)).toBe("2026-12-15");
  });

  it("rolls into next year in late December", () => {
    const w = parseStockxEtaText("by Jan 8", new Date("2026-12-28T10:00:00Z"))!;
    expect(d(w.min)).toBe("2027-01-08");
  });

  it("rejects junk instead of inventing a date", () => {
    expect(parseStockxEtaText("12", now)).toBeNull();
    expect(parseStockxEtaText("Express", now)).toBeNull();
    expect(parseStockxEtaText(null, now)).toBeNull();
    // `new Date("12")` used to give year 2001; we never do that.
    expect(parseStockxEtaText("by 12", now)).toBeNull();
  });
});

describe("businessDaysBetween", () => {
  it("counts Mon–Fri only", () => {
    // Fri 2026-12-04 → Mon 2026-12-07: 1 business day (the Monday).
    expect(businessDaysBetween(new Date("2026-12-04T08:00:00Z"), new Date("2026-12-07T08:00:00Z"))).toBe(1);
    // Mon 2026-12-07 → Mon 2026-12-14: 5.
    expect(businessDaysBetween(new Date("2026-12-07T08:00:00Z"), new Date("2026-12-14T08:00:00Z"))).toBe(5);
    expect(businessDaysBetween(new Date("2026-12-07T08:00:00Z"), new Date("2026-12-07T20:00:00Z"))).toBe(0);
  });
});
