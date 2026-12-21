import { describe, expect, it } from "vitest";
import { REPLY_LABELS, draftReply, suggestedReply, type Lang, type ReplyKind } from "./replies";
import type { SavLine, SavOrder } from "./rules";

const line = (over: Partial<SavLine> = {}): SavLine => ({
  id: "L1",
  title: "Nike Dunk Low Panda",
  size: "42",
  quantity: 1,
  unitPrice: 150,
  stage: "BOUGHT",
  shippedAt: null,
  deliveredAt: null,
  trackingNumber: null,
  trackingUrl: null,
  etaEnd: "2026-12-15T00:00:00Z",
  returnStatus: null,
  ...over,
});
const order = (lines: SavLine[] = [line()]): SavOrder => ({
  name: "#8101",
  createdAt: "2026-12-01T10:00:00Z",
  currency: "CHF",
  totalPaid: 158,
  totalRefunded: 0,
  shippingPaid: 8,
  express: false,
  cancelledAt: null,
  financialStatus: "PAID",
  lines,
});

const KINDS = Object.keys(REPLY_LABELS) as ReplyKind[];
const LANGS: Lang[] = ["fr", "de", "en"];

describe("reply drafts", () => {
  it("never names a supplier, in any model or language", () => {
    for (const kind of KINDS) {
      for (const lang of LANGS) {
        const text = draftReply({ kind, lang, order: order([line(), line({ id: "L2", stage: "SUPPLIER_CANCELLED" }), line({ id: "L3", stage: "SHIPPED", shippedAt: "2026-12-03T10:00:00Z", trackingNumber: "99.00.1" })]), customerFirstName: "Ana" });
        expect(text, `${kind}/${lang}`).not.toMatch(/stockx|goat|kickdb|pckt|alias/i);
        expect(text, `${kind}/${lang}`).not.toMatch(/undefined|null|NaN|\[object/);
        if (kind !== "RETURN_HOW") expect(text, `${kind}/${lang}`).toContain("#8101");
      }
    }
  });
  it("greets by first name and signs", () => {
    const text = draftReply({ kind: "STATUS", lang: "fr", order: order(), customerFirstName: "Ana" });
    expect(text.startsWith("Bonjour Ana,")).toBe(true);
    expect(text).toContain("L'équipe Resell Lausanne");
    expect(draftReply({ kind: "STATUS", lang: "de", order: order() }).startsWith("Guten Tag,")).toBe(true);
  });
  it("a refund reply carries the amount, the date and the bank delay", () => {
    const text = draftReply({ kind: "REFUND_DONE", lang: "fr", order: order(), amount: 20, refundDate: "2026-12-08T09:00:00Z" });
    expect(text).toContain("20.00 CHF");
    expect(text).toContain("08.12.2026");
    expect(text).toContain("3 à 5 jours ouvrés");
  });
  it("a cancellation of one line refunds that line, not the whole order", () => {
    const text = draftReply({ kind: "CANCEL_CONFIRMED", lang: "fr", order: order(), lineId: "L1" });
    expect(text).toContain("150.00 CHF");
  });
  it("the status of a shipped line gives its tracking", () => {
    const text = draftReply({ kind: "STATUS", lang: "en", order: order([line({ stage: "SHIPPED", shippedAt: "2026-12-03T10:00:00Z", trackingNumber: "99.00.1" })]) });
    expect(text).toContain("tracking: 99.00.1");
  });
});

describe("return replies (rule of 2026-12-09)", () => {
  it("explains both choices, and the full refund for an EU customer", () => {
    const ch = draftReply({ kind: "RETURN_HOW", lang: "fr", order: order() });
    expect(ch).toContain("14 jours");
    expect(ch).toContain("remboursement intégral");
    expect(ch).toContain("10 CHF offerts en plus");
    const eu = draftReply({ kind: "RETURN_HOW", lang: "de", order: { ...order(), shippingCountry: "DE" } });
    expect(eu).toContain("volle Rückerstattung");
    expect(eu).not.toContain("Rücksendegebühr");
  });
  it("a refunded return gives the amount, the date and where the money went", () => {
    const card = draftReply({ kind: "RETURN_REFUNDED", lang: "fr", order: order(), amount: 142.5, refundDate: "2026-12-10T09:00:00Z" });
    expect(card).toContain("142.50 CHF");
    expect(card).toContain("10.12.2026");
    expect(card).not.toContain("frais de retour");
    expect(card).toContain("3 à 5 jours ouvrés");
    expect(draftReply({ kind: "RETURN_REFUNDED", lang: "en", order: { ...order(), shippingCountry: "IT" }, amount: 150 })).not.toContain("fee");
    const credit = draftReply({ kind: "RETURN_STORE_CREDIT", lang: "en", order: order(), amount: 157.5 });
    expect(credit).toContain("157.50 CHF");
    expect(credit).toContain("including the bonus");
  });
});

describe("the reply that goes with a decision", () => {
  it("follows the verdict", () => {
    expect(suggestedReply({ action: "CANCEL", verdict: "OK" })).toBe("CANCEL_CONFIRMED");
    expect(suggestedReply({ action: "CANCEL", verdict: "ASK" })).toBe("CHECKING");
    expect(suggestedReply({ action: "CANCEL", verdict: "NO" }, "SHIPPED")).toBe("RETURN_HOW");
    expect(suggestedReply({ action: "CANCEL", verdict: "NO" }, "REMOVED")).toBe("REFUND_DONE");
    expect(suggestedReply({ action: "RETURN", verdict: "OK" })).toBe("RETURN_HOW");
    expect(suggestedReply({ action: "ADDRESS_CHANGE", verdict: "NO" })).toBe("ADDRESS_TOO_LATE");
    expect(suggestedReply({ action: "REBUY", verdict: "ASK" })).toBe("SUPPLY_PROBLEM");
    expect(suggestedReply({ action: "GESTURE", verdict: "OK" })).toBe("REFUND_DONE");
    expect(suggestedReply({ action: "LOST_PARCEL", verdict: "ASK" })).toBe("CHECKING");
  });
});

describe("supplier-cancelled line ordered before the automatic refund", () => {
  it("promises no refund date", () => {
    for (const lang of ["fr", "de", "en"] as Lang[]) {
      const text = draftReply({ kind: "STATUS", lang, order: order([line({ stage: "SUPPLIER_CANCELLED", noAutoRefund: true })]), customerFirstName: "Ana" });
      expect(text).not.toMatch(/5 jours|5 Tagen|5 days|automatiquement|automatisch|automatically/);
      expect(text).toMatch(/autre vendeur|anderen Verkäufer|another seller/);
    }
  });
});
