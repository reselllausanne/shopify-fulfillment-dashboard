import { describe, expect, it } from "vitest";
import { authorizeAction, cancelMode, checkAddress, splitRefund, type Agreement } from "./actionRules";
import type { Decision, SavLine } from "./rules";

const decision = (over: Partial<Decision>): Decision => ({ action: "CANCEL", lineId: "L1", verdict: "OK", title: "t", reason: "raison", amount: 150, steps: [], ...over });
const ask = (over: Partial<Parameters<typeof authorizeAction>[0]>) =>
  authorizeAction({ kind: "CANCEL", lineId: "L1", amount: null, role: "sav", decisions: [decision({})], agreements: [], gesturesDone: 0, currency: "CHF", ...over });
const agreement = (over: Partial<Agreement> = {}): Agreement => ({ id: "R1", action: "CANCEL", lineId: "L1", amount: null, ...over });

describe("who may press the button", () => {
  it("the SAV does what the rules allow, on the right line only", () => {
    expect(ask({})).toEqual({ ok: true, requestId: null });
    expect(ask({ lineId: "L2" }).ok).toBe(false);
    expect(ask({ role: "logistics" }).ok).toBe(false);
  });
  it("what is not possible stays closed for everyone, with the reason", () => {
    const no = [decision({ verdict: "NO", reason: "Le colis est déjà parti." })];
    expect(ask({ decisions: no })).toEqual({ ok: false, reason: "Le colis est déjà parti." });
    expect(ask({ decisions: no, role: "admin" }).ok).toBe(false);
  });
  it("an owner agreement opens what needs one, for that line and that action only", () => {
    const decisions = [decision({ verdict: "ASK" })];
    expect(ask({ decisions }).ok).toBe(false);
    expect(ask({ decisions, role: "admin" }).ok).toBe(true);
    expect(ask({ decisions, agreements: [agreement()] })).toEqual({ ok: true, requestId: "R1" });
    expect(ask({ decisions, agreements: [agreement({ lineId: "L2" })] }).ok).toBe(false);
    expect(ask({ decisions, agreements: [agreement({ action: "GESTURE" })] }).ok).toBe(false);
  });
  it("a goodwill refund is free up to the ceiling, counting what was already given", () => {
    const decisions = [decision({ action: "GESTURE", lineId: null, amount: 15 })];
    const gesture = (amount: number | null, over = {}) => ask({ kind: "GESTURE", lineId: null, amount, decisions, ...over });
    expect(gesture(15).ok).toBe(true);
    expect(gesture(15.01).ok).toBe(false);
    expect(gesture(10, { gesturesDone: 10 }).ok).toBe(false);
    expect(gesture(null).ok).toBe(false);
    expect(gesture(0).ok).toBe(false);
    expect(gesture(40, { role: "admin" }).ok).toBe(true);
  });
  it("above the ceiling, the agreement covers its own amount and no more", () => {
    const decisions = [decision({ action: "GESTURE", lineId: null, amount: 15 })];
    const agreements = [agreement({ action: "GESTURE", lineId: null, amount: 30 })];
    const gesture = (amount: number) => ask({ kind: "GESTURE", lineId: null, amount, decisions, agreements });
    expect(gesture(30)).toEqual({ ok: true, requestId: "R1" });
    expect(gesture(31).ok).toBe(false);
  });
});

const line = (id: string, stage: SavLine["stage"]): SavLine => ({ id, title: "Pair", size: "42", quantity: 1, unitPrice: 100, stage, shippedAt: null, deliveredAt: null, trackingNumber: null, trackingUrl: null, etaEnd: null, returnStatus: null });

describe("cancelling a line or the whole order", () => {
  it("the last article of an order that shipped nothing cancels the order", () => {
    expect(cancelMode({ lines: [line("L1", "NOT_BOUGHT")] }, "L1")).toBe("CANCEL_ORDER");
    expect(cancelMode({ lines: [line("L1", "NOT_BOUGHT"), line("L2", "REMOVED")] }, "L1")).toBe("CANCEL_ORDER");
  });
  it("otherwise only the line goes", () => {
    expect(cancelMode({ lines: [line("L1", "NOT_BOUGHT"), line("L2", "BOUGHT")] }, "L1")).toBe("CANCEL_LINE");
    expect(cancelMode({ lines: [line("L1", "NOT_BOUGHT"), line("L2", "SHIPPED")] }, "L1")).toBe("CANCEL_LINE");
  });
});

describe("laying a refund over the payments", () => {
  const sources = [
    { parentId: "T1", gateway: "shopify_payments", label: "Visa", max: 100 },
    { parentId: "T2", gateway: "gift_card", label: "Carte cadeau", max: 20 },
  ];
  it("takes from the first payment, then the next", () => {
    expect(splitRefund(15, sources)).toEqual([{ parentId: "T1", gateway: "shopify_payments", label: "Visa", amount: 15 }]);
    expect(splitRefund(110.5, sources)?.map((p) => p.amount)).toEqual([100, 10.5]);
  });
  it("refuses what does not fit, or nothing", () => {
    expect(splitRefund(120.01, sources)).toBeNull();
    expect(splitRefund(0, sources)).toBeNull();
    expect(splitRefund(Number.NaN, sources)).toBeNull();
    expect(splitRefund(5, [])).toBeNull();
  });
  it("does not drift on cents", () => {
    expect(splitRefund(0.1 + 0.2, sources)?.[0].amount).toBe(0.3);
  });
});

describe("a delivery address", () => {
  const good = { firstName: " Ana ", lastName: "Muster", address1: "Rue du Lac 1", zip: "1000", city: "Lausanne", countryCode: "ch" };
  it("is trimmed and accepted", () => {
    const r = checkAddress(good);
    expect(r.ok && r.address.firstName).toBe("Ana");
    expect(r.ok && r.address.countryCode).toBe("CH");
  });
  it("says what is missing", () => {
    expect(checkAddress({ ...good, lastName: "" }).ok).toBe(false);
    expect(checkAddress({ ...good, address1: "" }).ok).toBe(false);
    expect(checkAddress({ ...good, zip: "100" }).ok).toBe(false);
    expect(checkAddress({ ...good, countryCode: "Suisse" }).ok).toBe(false);
    expect(checkAddress(null).ok).toBe(false);
  });
  it("a company can stand for the name; a foreign postcode is not held to four digits", () => {
    expect(checkAddress({ ...good, lastName: "", company: "Atelier SA" }).ok).toBe(true);
    expect(checkAddress({ ...good, countryCode: "FR", zip: "74000" }).ok).toBe(true);
  });
});
