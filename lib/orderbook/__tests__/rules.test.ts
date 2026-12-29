import { describe, expect, it } from "vitest";
import { codesFor, decideState, gtinCodeKey, leavingOrder, lookupCodes, plainRef, relinkDecision, relinkMark, stockxOrderNumberOf, targetState } from "../rules";
import { NO_SUPPLY, type StateSource, type UnitState } from "../types";

describe("which units of a line left", () => {
  it("the ones the desk saw first, in their order, then the first of the line", () => {
    expect(leavingOrder(3)).toEqual([0, 1, 2]);
    expect(leavingOrder(4, [2, 0])).toEqual([2, 0, 1, 3]);
    // Twice in a carton, or a unit the line no longer has: no effect.
    expect(leavingOrder(2, [1, 1, 5])).toEqual([1, 0]);
    expect(leavingOrder(0, [0])).toEqual([]);
  });
  it("a unit counted as left by mistake opens again", () => {
    expect(decideState({ state: "CONFIRMED", stateSource: "CHANNEL" }, "IN_STOCK")).toMatchObject({ state: "IN_STOCK", changed: true });
  });
});

describe("the state a channel reading proposes", () => {
  it("reads what the channel says about the unit before what the purchase says", () => {
    expect(targetState({ channelState: "CANCELLED", supply: { ...NO_SUPPLY, stage: "ARRIVED" } }).state).toBe("CANCELLED");
    expect(targetState({ channelState: "CONFIRMED", supply: NO_SUPPLY }).state).toBe("CONFIRMED");
    expect(targetState({ channelState: "LABELLED", supply: NO_SUPPLY }).state).toBe("LABELLED");
  });
  it("follows the purchase of an open unit", () => {
    expect(targetState({ channelState: "OPEN", supply: NO_SUPPLY })).toEqual({ state: "ORDERED", supplyCancelled: false });
    expect(targetState({ channelState: "OPEN", supply: { ...NO_SUPPLY, stage: "CANCELLED" } })).toEqual({ state: "ORDERED", supplyCancelled: true });
    const cases = [
      ["BOUGHT", "BOUGHT"],
      ["IN_TRANSIT", "IN_TRANSIT"],
      ["ARRIVED", "ARRIVED"],
      ["IN_STOCK", "IN_STOCK"],
      ["OTHER_SUPPLIER", "BOUGHT"],
    ] as const;
    for (const [stage, state] of cases) expect(targetState({ channelState: "OPEN", supply: { ...NO_SUPPLY, stage } }).state).toBe(state);
  });
});

describe("whether a channel reading moves a unit", () => {
  const by = (source: StateSource) => (state: UnitState) => ({ state, stateSource: source });
  const channel = by("CHANNEL");
  const scan = by("SCAN");
  const operator = by("OPERATOR");

  it("follows the channel forwards and backwards on its own facts", () => {
    expect(decideState(channel("ORDERED"), "BOUGHT")).toMatchObject({ state: "BOUGHT", changed: true, note: null });
    expect(decideState(channel("IN_TRANSIT"), "ORDERED")).toMatchObject({ state: "ORDERED", changed: true });
    expect(decideState(channel("BOUGHT"), "BOUGHT").changed).toBe(false);
  });
  it("never undoes what a scan saw, but lets the channel confirm or cancel", () => {
    expect(decideState(scan("PICKED"), "BOUGHT").changed).toBe(false);
    expect(decideState(scan("PICKED"), "ORDERED").changed).toBe(false);
    expect(decideState(scan("HANDED_OVER"), "LABELLED").changed).toBe(false);
    expect(decideState(scan("PICKED"), "CONFIRMED")).toMatchObject({ state: "CONFIRMED", changed: true });
    expect(decideState(scan("PICKED"), "CANCELLED")).toMatchObject({ state: "CANCELLED", changed: true });
  });
  it("keeps an arrival the supplier's mail said, while the channel still reads the parcel as in transit", () => {
    const mail = by("SYSTEM");
    expect(decideState(mail("ARRIVED"), "IN_TRANSIT").changed).toBe(false);
    expect(decideState(mail("ARRIVED"), "BOUGHT").changed).toBe(false);
    expect(decideState(mail("IN_TRANSIT"), "BOUGHT").changed).toBe(false);
    expect(decideState(mail("ARRIVED"), "LABELLED")).toMatchObject({ state: "LABELLED", changed: true });
    expect(decideState(mail("ARRIVED"), "CANCELLED")).toMatchObject({ state: "CANCELLED", changed: true });
  });
  it("keeps a confirmed shipment: a late cancellation is a return, written as a note", () => {
    const d = decideState(channel("CONFIRMED"), "CANCELLED");
    expect(d.changed).toBe(false);
    expect(d.note).toContain("retour");
    expect(decideState(channel("CONFIRMED"), "LABELLED").changed).toBe(false);
    expect(decideState(channel("CONFIRMED"), "DELIVERED")).toMatchObject({ state: "DELIVERED", changed: true });
  });
  it("reopens a unit the channel shows open again, and says so", () => {
    expect(decideState(channel("CONFIRMED"), "BOUGHT")).toMatchObject({ state: "BOUGHT", changed: true, note: expect.stringContaining("Rouverte") });
    expect(decideState(channel("LABELLED"), "ORDERED")).toMatchObject({ state: "ORDERED", changed: true, note: expect.stringContaining("Rouverte") });
    expect(decideState(channel("CANCELLED"), "ORDERED")).toMatchObject({ state: "ORDERED", changed: true });
    // A person's cancellation stands.
    expect(decideState(operator("CANCELLED"), "ORDERED").changed).toBe(false);
  });
});

describe("codes", () => {
  it("normalises references and barcodes", () => {
    expect(plainRef(" #8101 ")).toBe("8101");
    expect(gtinCodeKey("0195866123456")).toBe("195866123456");
    expect(gtinCodeKey("DZ5485-612")).toBeNull();
  });
  it("registers every form of every code of a unit, and finds them back", () => {
    const codes = codesFor({ orderRef: "#8101", supplierRef: "03-abc", tracking: "JJD005551234567", outTracking: "99.00.123456.78901234", gtin: "0195866123456" });
    expect(codes).toContainEqual({ code: "8101", kind: "ORDER" });
    expect(codes).toContainEqual({ code: "03-ABC", kind: "SUPPLIER" });
    expect(codes).toContainEqual({ code: "195866123456", kind: "GTIN" });
    const tracking = codes.filter((c) => c.kind === "TRACKING").map((c) => c.code);
    expect(tracking.length).toBeGreaterThan(0);
    expect(codes.some((c) => c.kind === "OUT_TRACKING")).toBe(true);
    // Whatever form the scanner gives, one of the registered forms matches.
    expect(lookupCodes("#8101")).toContain("8101");
    expect(lookupCodes("0195866123456")).toContain("195866123456");
    expect(lookupCodes("JJD005551234567").some((k) => tracking.includes(k))).toBe(true);
    expect(codesFor({ orderRef: "#1", supplierRef: null, tracking: null, outTracking: null, gtin: null })).toEqual([]);
  });
});

describe("a StockX order number typed by a person", () => {
  it("accepts the real shape, whatever the case and the spaces around", () => {
    expect(stockxOrderNumberOf(" 03-h9w5kxz25d ")).toBe("03-H9W5KXZ25D");
    expect(stockxOrderNumberOf("01-DXFQQNEK0V")).toBe("01-DXFQQNEK0V");
  });
  it("refuses our own placeholders, links, other suppliers' references and nothing at all", () => {
    for (const bad of ["", null, undefined, "LOCAL-STOCK-214530478-1", "MANUAL-7", "https://stockx.com/buying/03-H9W5KXZ25D", "03 H9W5KXZ25D", "133741925", "03-", "03-H9W5;DROP", "3-H9W5KXZ25D"]) {
      expect(stockxOrderNumberOf(bad)).toBeNull();
    }
  });
});

describe("a corrected purchase link against what the channel keeps saying", () => {
  it("is no business of a unit nobody corrected", () => {
    expect(relinkMark(null)).toBeNull();
    expect(relinkMark("OPERATOR")).toBeNull();
    expect(relinkDecision("MAIL", "03-A", "03-B")).toEqual({ keep: false });
  });
  it("notes what the channel says at its first reading, and stands", () => {
    expect(relinkDecision("RELINK:?", "03-NEW", "03-old")).toEqual({ keep: true, source: "RELINK:03-OLD" });
    expect(relinkDecision("RELINK:?", "03-NEW", null)).toEqual({ keep: true, source: "RELINK:" });
    // The unit the purchase was taken from: it has none, the channel still names the old one.
    expect(relinkDecision("RELINK:?", null, "03-NEW")).toEqual({ keep: true, source: "RELINK:03-NEW" });
  });
  it("stands while the channel repeats the overruled link or says nothing", () => {
    expect(relinkDecision("RELINK:03-OLD", "03-NEW", "03-OLD")).toEqual({ keep: true });
    expect(relinkDecision("RELINK:03-OLD", "03-NEW", null)).toEqual({ keep: true });
    expect(relinkDecision("RELINK:", "03-NEW", "")).toEqual({ keep: true });
  });
  it("hands the unit back to the channel when it names the same purchase, or a new one", () => {
    expect(relinkDecision("RELINK:03-OLD", "03-NEW", "03-new")).toEqual({ keep: false, source: null });
    expect(relinkDecision("RELINK:?", "03-NEW", "03-NEW")).toEqual({ keep: false, source: null });
    expect(relinkDecision("RELINK:03-OLD", "03-NEW", "03-REBUY")).toEqual({ keep: false, source: null });
    expect(relinkDecision("RELINK:", null, "03-REBUY")).toEqual({ keep: false, source: null });
  });
});
