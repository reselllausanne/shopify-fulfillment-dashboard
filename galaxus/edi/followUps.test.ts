import { describe, expect, it } from "vitest";
import { arrivalChanges, arrivalDays, countPostponements, eolnEligible, eolnLineServedByStockxBuyer, flag, isPostponement, receivedGtins } from "./followUpRules";

const h = 3_600_000;
const now = new Date("2026-12-15T12:00:00Z");
const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * h);

describe("eolnEligible", () => {
  it("needs an unbroken run of unbuyable verdicts, at least two, old enough", () => {
    expect(eolnEligible([{ status: "no_sellers", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(50) }], now, 48 * h)).toBe(true);
    expect(eolnEligible([{ status: "too_expensive", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(30) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([{ status: "no_sellers", decidedAt: at(60) }], now, 48 * h)).toBe(false);
  });
  it("stops at a verdict that is not unbuyable: a buy, a hold or a review resets the clock", () => {
    expect(eolnEligible([{ status: "no_sellers", decidedAt: at(1) }, { status: "retry", decidedAt: at(10) }, { status: "no_sellers", decidedAt: at(70) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([{ status: "held", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(70) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([{ status: "needs_review", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(70) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([], now, 48 * h)).toBe(false);
  });
  it("never reads \"not bought on StockX\" as undeliverable: partner and shelf lines are delivered another way", () => {
    expect(eolnEligible([{ status: "not_stockx", decidedAt: at(1) }, { status: "not_stockx", decidedAt: at(70) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([{ status: "not_stockx", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(70) }], now, 48 * h)).toBe(false);
  });
});

describe("eolnLineServedByStockxBuyer", () => {
  it("lets only StockX lines be cancelled on the buyer's verdicts", () => {
    expect(eolnLineServedByStockxBuyer({ supplierPid: "STX_193151663511", providerKey: "STX_193151663511", gtin: "193151663511" })).toBe(true);
    expect(eolnLineServedByStockxBuyer({ supplierPid: "NER_196565669568", providerKey: "NER_196565669568", gtin: "196565669568" })).toBe(false);
    expect(eolnLineServedByStockxBuyer({ supplierPid: "WHS_196565669568", providerKey: "WHS_196565669568" })).toBe(false);
    expect(eolnLineServedByStockxBuyer({ supplierPid: "GLD_123", providerKey: "GLD_123" })).toBe(false);
    expect(eolnLineServedByStockxBuyer({ supplierPid: "THE_889645123456", providerKey: "THE_889645123456" })).toBe(false);
    expect(eolnLineServedByStockxBuyer({ supplierPid: null, providerKey: null })).toBe(false);
  });
});

describe("ORDR date updates", () => {
  it("keys by GTIN-14, drops past dates and reports only what changed", () => {
    const next = arrivalDays(
      { "195751853606": { start: new Date("2026-12-20"), end: new Date("2026-12-22") }, "00000000000001": { start: new Date("2026-12-01"), end: new Date("2026-12-10") } },
      now
    );
    expect(next).toEqual({ "00195751853606": "2026-12-22" });
    expect(arrivalChanges(null, next)).toEqual([{ gtin: "00195751853606", from: null, to: "2026-12-22" }]);
    expect(arrivalChanges({ "00195751853606": "2026-12-22" }, next)).toEqual([]);
    expect(arrivalChanges({ "00195751853606": "2026-12-19" }, next)).toEqual([{ gtin: "00195751853606", from: "2026-12-19", to: "2026-12-22" }]);
  });
});

describe("ORDR dates shown to the customer", () => {
  const g = "00195751853606";
  it("counts how often a date was pushed back; a first date or an earlier one is not a push back", () => {
    expect(countPostponements([])).toBe(0);
    expect(countPostponements([{}, { [g]: "2027-01-05" }])).toBe(0);
    expect(countPostponements([{}, { [g]: "2027-01-05" }, { [g]: "2027-01-03" }])).toBe(0);
    expect(countPostponements([{}, { [g]: "2027-01-05" }, { [g]: "2027-01-08" }, { [g]: "2027-01-12" }])).toBe(2);
    expect(countPostponements([{ [g]: "2027-01-05" }, {}, { [g]: "2027-01-08" }])).toBe(1);
  });
  it("tells a push back from a first or an earlier date", () => {
    expect(isPostponement([{ from: null, to: "2027-01-05" }])).toBe(false);
    expect(isPostponement([{ from: "2027-01-05", to: "2027-01-03" }])).toBe(false);
    expect(isPostponement([{ from: "2027-01-05", to: "2027-01-06" }])).toBe(true);
  });
  it("sends no date for a pair that has already reached us", () => {
    expect([...receivedGtins([{ gtin: "195751853606", stockxStatus: "BUYER_RECEIVED" }])]).toEqual([g]);
    expect([...receivedGtins([{ gtin: g, stockxStatus: "AC_SHIPPED" }])]).toEqual([]);
    // Two units of the same size: one arrived, one on its way: the date still matters.
    expect([...receivedGtins([{ gtin: g, stockxStatus: "BUYER_RECEIVED" }, { gtin: g, stockxStatus: "SELLER_SHIPPED" }])]).toEqual([]);
    // A cancelled purchase beside the pair that arrived does not bring the date back.
    expect([...receivedGtins([{ gtin: g, stockxStatus: "BUYER_RECEIVED" }, { gtin: g, stockxStatus: "CANCELED" }])]).toEqual([g]);
    expect([...receivedGtins([{ gtin: null, stockxStatus: "BUYER_RECEIVED" }])]).toEqual([]);
  });
});

describe("flags", () => {
  it("defaults as documented and reads 0/false/off as off", () => {
    expect(flag("X", true, {})).toBe(true);
    expect(flag("X", false, {})).toBe(false);
    expect(flag("X", true, { X: "0" })).toBe(false);
    expect(flag("X", false, { X: "1" })).toBe(true);
    expect(flag("X", true, { X: "off" })).toBe(false);
  });
});
