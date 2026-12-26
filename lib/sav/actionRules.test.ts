import { describe, expect, it } from "vitest";
import { agreementTerms, authorizeAction, authorizeReturnRefund, authorizeReturnRefuse, cancelMode, checkAddress, overSelfDecideCap, returnFileKey, returnRefundAction, returnRefundAgreementMethod, savDecidesAloneNow, splitRefund, type Agreement } from "./actionRules";
import type { SavReturnFile } from "./returnFiles";
import type { Decision, SavLine } from "./rules";

const decision = (over: Partial<Decision>): Decision => ({ action: "CANCEL", lineId: "L1", verdict: "OK", title: "t", reason: "raison", amount: 150, steps: [], ...over });
const ask = (over: Partial<Parameters<typeof authorizeAction>[0]>) =>
  authorizeAction({ kind: "CANCEL", lineId: "L1", amount: null, role: "sav", decisions: [decision({})], agreements: [], gesturesDone: 0, currency: "CHF", savDecidesAlone: false, ...over });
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
  it("above 1000 CHF refunded on the order (what the shop refunded plus this action), the SAV asks Théo; his agreement opens it; Théo never asks", () => {
    expect(overSelfDecideCap({ role: "sav", amount: 150, totalRefunded: 0, currency: "CHF" })).toBeNull();
    expect(overSelfDecideCap({ role: "sav", amount: 150, totalRefunded: 850, currency: "CHF" })).toBeNull();
    expect(overSelfDecideCap({ role: "sav", amount: 150.01, totalRefunded: 850, currency: "CHF" })).toMatch(/Au-delà de 1000 CHF.*1000\.01 CHF au total.*déjà remboursé sur cette commande : 850\.00 CHF/);
    expect(overSelfDecideCap({ role: "admin", amount: 5000, totalRefunded: 0, currency: "CHF" })).toBeNull();
    // A cancellation worth 1200 (the shop's quote, given once known).
    expect(ask({ amount: 1200 })).toEqual({ ok: false, reason: expect.stringMatching(/c'est Théo qui décide.*Demander l'accord de Théo\.$/), ask: "AGREEMENT" });
    expect(ask({ amount: 1200, agreements: [agreement()] })).toEqual({ ok: true, requestId: "R1" });
    expect(ask({ amount: 1200, role: "admin" })).toEqual({ ok: true, requestId: null });
    expect(ask({ amount: 200, totalRefunded: 900 }).ok).toBe(false);
    expect(ask({ amount: null, totalRefunded: 900 })).toEqual({ ok: true, requestId: null });
    // A gesture within its own ceiling still counts against the order's.
    const gesture = [decision({ action: "GESTURE", lineId: null, amount: 20 })];
    expect(ask({ kind: "GESTURE", lineId: null, amount: 15, decisions: gesture, totalRefunded: 990 })).toMatchObject({ ok: false, ask: "AGREEMENT" });
    // An address change moves no money.
    expect(ask({ kind: "ADDRESS_CHANGE", lineId: null, amount: 1200, decisions: [decision({ action: "ADDRESS_CHANGE", lineId: null })], totalRefunded: 900 })).toEqual({ ok: true, requestId: null });
  });
});

describe("refunding a return file from the order file", () => {
  type Input = Parameters<typeof authorizeReturnRefund>[0];
  const paid = { title: "Nike Dunk Low Panda", size: "42", sku: "DD1391-100-42", quantity: 1, unitPrice: 150, lineId: "111", priceFromOrder: true };
  const file = (over: Partial<SavReturnFile> = {}): Input["file"] => ({
    id: "r1",
    localStatus: "inspected",
    reasonCode: "SIZE_CHANGE",
    reasonLabel: "Changement de taille",
    lineIds: ["111"],
    inspection: { condition: "ok", restocked: true, note: null },
    items: [paid],
    requestedAt: "2026-12-08T10:00:00Z",
    ...over,
  });
  const inTime: Input["quote"] = { withinWindow: true, days: 4, windowDays: 14, gross: 150 };
  const refund = (over: Partial<Input> = {}) => authorizeReturnRefund({ role: "sav", savDecidesAlone: false, file: file(), quote: inTime, agreements: [], method: "CARD", ...over });
  const agreed = (over: Partial<Agreement> = {}): Agreement => ({ id: "R1", action: "RETURN_REFUND", lineId: "111", amount: null, ...over });
  const unmatched = file({ items: [{ ...paid, unitPrice: 160, lineId: null, priceFromOrder: false }], lineIds: [] });
  const worn = file({ inspection: { condition: "worn", restocked: false, note: "semelle sale" } });
  const noDelivery: Input["quote"] = { withinWindow: true, days: null, windowDays: 14, gross: 150 };
  const late: Input["quote"] = { withinWindow: false, days: 15, windowDays: 14, gross: 150 };

  it("a checked return, in time and at the price paid, goes through without asking anyone", () => {
    expect(refund()).toEqual({ ok: true, requestId: null });
    expect(refund({ role: "logistics" }).ok).toBe(false);
  });
  it("a missing price: the SAV asks Théo for an amount, Théo types his own", () => {
    expect(refund({ quote: { ...inTime, gross: 0 } })).toEqual({ ok: false, reason: expect.stringMatching(/prix des articles retournés est introuvable.*Demander l'accord de Théo, avec le montant/), ask: "AMOUNT" });
    expect(refund({ quote: { ...inTime, gross: 0 }, role: "admin" })).toEqual({ ok: true, requestId: null });
    expect(refund({ quote: { ...inTime, gross: 0 }, agreements: [agreed({ amount: 100 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 100 });
  });
  it("no refusal ever sends anyone to « Suivi des retours »: the sheet is the only door", () => {
    for (const localStatus of ["pending_receipt", "failed", "canceled", "rejected", "completed", "refunding", "weird"]) {
      const r = refund({ file: file({ localStatus }) });
      expect(r.ok, localStatus).toBe(false);
      expect(!r.ok && r.reason, localStatus).not.toMatch(/Suivi des retours/);
    }
    expect(refund({ file: file({ localStatus: "pending_receipt" }) })).toEqual({ ok: false, reason: expect.stringMatching(/le remboursement se débloque ici après le contrôle/) });
  });
  it("a defect or a wrong article: no fee, Théo decides; his agreement on « Retour » opens it for the SAV", () => {
    const defect = file({ reasonCode: "DEFECTIVE_ITEM", reasonLabel: "Article reçu défectueux" });
    expect(refund({ file: defect })).toEqual({ ok: false, reason: "Motif « Article reçu défectueux » : défaut ou mauvais article, ce n'est pas un retour volontaire (remboursé sans frais de retour). Théo décide. Demander l'accord de Théo.", ask: "AGREEMENT" });
    expect(refund({ file: defect, role: "admin" })).toEqual({ ok: true, requestId: null });
    expect(refund({ file: defect, agreements: [agreed({ action: "RETURN" })] })).toEqual({ ok: true, requestId: "R1" });
    expect(refund({ file: defect, agreements: [agreed()] })).toEqual({ ok: true, requestId: "R1" });
    // The 14 days do not apply to our own fault.
    expect(refund({ file: defect, quote: late, agreements: [agreed()] })).toEqual({ ok: true, requestId: "R1" });
    // A defective pair found worn at the check still needs an amount.
    expect(refund({ file: { ...defect, inspection: { condition: "worn", restocked: false, note: null } } })).toMatchObject({ ok: false, ask: "AMOUNT" });
  });
  it("a parcel that came back undelivered: paid back in full on the card by the SAV alone, never as store credit", () => {
    const back = file({ reasonCode: "UNDELIVERABLE", reasonLabel: "Colis non livré, revenu à l'expéditeur", undeliverable: true });
    const full = { ...noDelivery, card: { amount: 150, fee: 0, feePercent: 0 }, storeCredit: { amount: 150, bonus: 0, bonusPercent: 0 } };
    expect(refund({ file: back, quote: full })).toEqual({ ok: true, requestId: null });
    expect(refund({ file: back, quote: { ...late, ...full } })).toEqual({ ok: true, requestId: null });
    expect(refund({ file: back, quote: full, method: "STORE_CREDIT" })).toEqual({ ok: false, reason: expect.stringMatching(/pas en avoir/) });
    expect(refund({ file: back, quote: { ...full, gross: 0 } })).toMatchObject({ ok: false, ask: "AMOUNT" });
    expect(refund({ file: back, quote: { ...full, gross: 0 }, role: "admin" })).toEqual({ ok: true, requestId: null });
    expect(refund({ file: back, quote: full, totalRefunded: 900 })).toMatchObject({ ok: false, ask: "AGREEMENT" });
    expect(refund({ file: { ...back, localStatus: "pending_receipt" }, quote: full }).ok).toBe(false);
  });
  it("above 1000 CHF refunded on the order, the SAV asks Théo; his agreement on the return opens it", () => {
    const dear = { ...inTime, gross: 1200, card: { amount: 1140, fee: 60, feePercent: 5 }, storeCredit: { amount: 1260, bonus: 60, bonusPercent: 5 } };
    expect(refund({ quote: dear })).toEqual({ ok: false, reason: expect.stringMatching(/^Au-delà de 1000 CHF remboursés sur une commande, c'est Théo qui décide : 1140\.00 CHF au total avec cette action\. Demander l'accord de Théo\.$/), ask: "AGREEMENT" });
    expect(refund({ quote: dear, role: "admin" })).toEqual({ ok: true, requestId: null });
    expect(refund({ quote: dear, agreements: [agreed()] })).toEqual({ ok: true, requestId: "R1" });
    expect(refund({ quote: dear, agreements: [agreed({ amount: 1000 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 1000 });
    expect(refund({ totalRefunded: 900 })).toMatchObject({ ok: false, ask: "AGREEMENT", reason: expect.stringMatching(/déjà remboursé sur cette commande : 900\.00 CHF/) });
    expect(refund({ totalRefunded: 850 })).toEqual({ ok: true, requestId: null });
    // Without the amounts of the quote, the gross counts.
    expect(refund({ quote: { ...inTime, gross: 1001 } })).toMatchObject({ ok: false, ask: "AGREEMENT" });
  });
  it("refusing a return: the SAV and Théo, once the parcel is checked; never an undelivered parcel", () => {
    expect(authorizeReturnRefuse({ role: "sav", file: file() })).toEqual({ ok: true, requestId: null });
    expect(authorizeReturnRefuse({ role: "admin", file: file() })).toEqual({ ok: true, requestId: null });
    expect(authorizeReturnRefuse({ role: "logistics", file: file() }).ok).toBe(false);
    expect(authorizeReturnRefuse({ role: "sav", file: file({ localStatus: "pending_receipt" }) })).toEqual({ ok: false, reason: expect.stringMatching(/le refus se débloque ici après le contrôle/) });
    expect(authorizeReturnRefuse({ role: "sav", file: file({ localStatus: "rejected" }) })).toEqual({ ok: false, reason: expect.stringMatching(/déjà été refusé/) });
    expect(authorizeReturnRefuse({ role: "sav", file: file({ undeliverable: true }) })).toEqual({ ok: false, reason: expect.stringMatching(/pas de retour Shopify à refuser/) });
  });
  it("an article not found on the order (catalogue price) waits for Théo's amount; Théo refunds it himself", () => {
    expect(refund({ file: unmatched })).toEqual({
      ok: false,
      reason: expect.stringMatching(/^Article pas retrouvé sur la commande : le prix payé n'est pas connu \(prix catalogue du dossier de retour\)\. Montant à confirmer par Théo\. Demander l'accord de Théo, avec le montant à rembourser\.$/),
      ask: "AMOUNT",
    });
    expect(refund({ file: unmatched, role: "admin" })).toEqual({ ok: true, requestId: null });
    // An agreement without an amount does not settle a price nobody knows. No line to name: the agreement names the file.
    expect(refund({ file: unmatched, agreements: [agreed({ lineId: returnFileKey("r1") })] })).toMatchObject({ ok: false, ask: "AMOUNT", reason: expect.stringMatching(/L'accord de Théo ne donne pas de montant\. Montant à confirmer par Théo/) });
    expect(refund({ file: unmatched, agreements: [agreed({ lineId: returnFileKey("r1"), amount: 120 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 120 });
    expect(refund({ file: unmatched, role: "admin", agreements: [agreed({ lineId: returnFileKey("r1"), amount: 120 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 120 });
  });
  it("an unknown delivery date: the SAV asks Théo's agreement; Théo refunds himself", () => {
    expect(refund({ quote: noDelivery })).toEqual({ ok: false, reason: "Date de livraison inconnue : le délai de 14 jours ne peut pas être vérifié. Demander l'accord de Théo.", ask: "AGREEMENT" });
    expect(refund({ quote: noDelivery, role: "admin" })).toEqual({ ok: true, requestId: null });
    expect(refund({ quote: noDelivery, agreements: [agreed({ action: "RETURN" })] })).toEqual({ ok: true, requestId: "R1" });
    expect(refund({ quote: noDelivery, agreements: [agreed()] })).toEqual({ ok: true, requestId: "R1" });
    expect(refund({ quote: noDelivery, agreements: [agreed({ lineId: "999" })] }).ok).toBe(false);
  });
  it("a worn pair: the amount is Théo's to confirm; his agreement without an amount does not do", () => {
    expect(refund({ file: worn })).toEqual({
      ok: false,
      reason: "Au contrôle, la paire est portée : retenue ou refus à décider. Montant à confirmer par Théo. Demander l'accord de Théo, avec le montant à rembourser.",
      ask: "AMOUNT",
    });
    expect(refund({ file: worn, agreements: [agreed()] })).toEqual({ ok: false, reason: expect.stringMatching(/portée.*L'accord de Théo ne donne pas de montant\. Montant à confirmer par Théo\./), ask: "AMOUNT" });
    // An agreement on « Retour » only opens the window, never the amount.
    expect(refund({ file: worn, agreements: [agreed({ action: "RETURN", amount: 100 })] }).ok).toBe(false);
    expect(refund({ file: worn, agreements: [agreed({ amount: 100 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 100 });
    // A newer agreement without an amount does not hide the amount Théo agreed to.
    expect(refund({ file: worn, agreements: [agreed({ id: "R2" }), agreed({ amount: 90 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 90 });
  });
  it("Théo refunds a worn pair himself, within the amount he agreed to if he gave one", () => {
    expect(refund({ file: worn, role: "admin" })).toEqual({ ok: true, requestId: null });
    expect(refund({ file: worn, role: "admin", agreements: [agreed({ amount: 100 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 100 });
  });
  it("asked after the 14 days: Théo's agreement, and the file date is said when the request date is unknown", () => {
    expect(refund({ quote: late })).toEqual({ ok: false, reason: "Retour demandé 15 jours après la livraison (délai : 14 jours). Demander l'accord de Théo.", ask: "AGREEMENT" });
    expect(refund({ quote: late, file: file({ requestedAt: null }) })).toEqual({
      ok: false,
      reason: "Dossier de retour ouvert 15 jours après la livraison (date de demande inconnue, date du dossier utilisée ; délai : 14 jours). Demander l'accord de Théo.",
      ask: "AGREEMENT",
    });
    expect(refund({ quote: late, agreements: [agreed({ action: "RETURN" })] })).toEqual({ ok: true, requestId: "R1" });
    expect(refund({ quote: late, role: "admin" })).toEqual({ ok: true, requestId: null });
  });
  it("every doubt is in the refusal, and one agreement on an amount settles them all", () => {
    const both = refund({ file: unmatched, quote: noDelivery });
    expect(both).toMatchObject({ ok: false, ask: "AMOUNT" });
    expect(!both.ok && both.reason).toMatch(/pas retrouvé sur la commande.*Date de livraison inconnue.*Montant à confirmer par Théo/);
    expect(refund({ file: unmatched, quote: noDelivery, agreements: [agreed({ lineId: returnFileKey("r1"), amount: 120 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 120 });
    expect(refund({ file: worn, quote: late, agreements: [agreed({ amount: 100 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 100 });
  });
  it("an agreement with an amount caps the refund even when it is given for the window", () => {
    expect(refund({ quote: late, agreements: [agreed({ amount: 130 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 130 });
  });
  it("an agreement asked from one return file never opens another file of the same order", () => {
    // File A: article not found on the order (no line to name), Théo agreed on 120 for it, asked from its window.
    const forA = agreed({ lineId: returnFileKey("rA"), amount: 120 });
    const fileA = { ...unmatched, id: "rA" };
    expect(refund({ file: fileA, agreements: [forA] })).toEqual({ ok: true, requestId: "R1", maxAmount: 120 });
    expect(refund({ file: fileA, quote: late, agreements: [forA] })).toEqual({ ok: true, requestId: "R1", maxAmount: 120 });
    // File B of the same order: a worn pair, then a late request, that nobody asked Théo about.
    expect(refund({ file: { ...worn, id: "rB" }, agreements: [forA] })).toMatchObject({ ok: false, ask: "AMOUNT" });
    expect(refund({ file: file({ id: "rB" }), quote: late, agreements: [forA] })).toMatchObject({ ok: false, ask: "AGREEMENT" });
    expect(refund({ file: { ...unmatched, id: "rB" }, agreements: [forA] })).toMatchObject({ ok: false, ask: "AMOUNT" });
    // An agreement that names neither a line nor a file opens no return refund.
    expect(refund({ file: worn, agreements: [agreed({ lineId: null, amount: 100 })] })).toMatchObject({ ok: false, ask: "AMOUNT" });
    expect(refund({ quote: late, agreements: [agreed({ lineId: null })] })).toMatchObject({ ok: false, ask: "AGREEMENT" });
  });
  it("an agreement that names a choice opens that choice only; one that names none opens both", () => {
    expect(returnRefundAction("STORE_CREDIT")).toBe("RETURN_REFUND:STORE_CREDIT");
    expect(returnRefundAction(null)).toBe("RETURN_REFUND");
    expect(returnRefundAgreementMethod("RETURN_REFUND:CARD")).toBe("CARD");
    expect(returnRefundAgreementMethod("RETURN_REFUND")).toBeNull();
    expect(returnRefundAgreementMethod("RETURN")).toBeUndefined();
    expect(returnRefundAgreementMethod("RETURN_REFUND:CASH")).toBeUndefined();
    // Théo agreed to a store credit of 120 for a worn pair: 120 in store credit, not 120 on the card.
    const credit120 = agreed({ action: returnRefundAction("STORE_CREDIT"), amount: 120 });
    expect(refund({ file: worn, method: "STORE_CREDIT", agreements: [credit120] })).toEqual({ ok: true, requestId: "R1", maxAmount: 120 });
    expect(refund({ file: worn, method: "CARD", agreements: [credit120] })).toEqual({
      ok: false,
      reason: "Au contrôle, la paire est portée : retenue ou refus à décider. L'accord de Théo vaut pour un avoir, pas pour un remboursement sur la carte. Montant à confirmer par Théo. Demander l'accord de Théo, avec le montant à rembourser.",
      ask: "AMOUNT",
    });
    // The window too: an agreement on a card refund after the 14 days does not open a store credit.
    const lateCard = agreed({ action: returnRefundAction("CARD") });
    expect(refund({ quote: late, method: "CARD", agreements: [lateCard] })).toEqual({ ok: true, requestId: "R1" });
    expect(refund({ quote: late, method: "STORE_CREDIT", agreements: [lateCard] })).toMatchObject({ ok: false, ask: "AGREEMENT", reason: expect.stringMatching(/L'accord de Théo vaut pour un remboursement sur la carte, pas pour un avoir\. Demander l'accord de Théo\.$/) });
    // Asked before the choice was recorded (or on « Retour »): both choices stay open.
    for (const method of ["CARD", "STORE_CREDIT"] as const) {
      expect(refund({ file: worn, method, agreements: [agreed({ amount: 100 })] })).toEqual({ ok: true, requestId: "R1", maxAmount: 100 });
      expect(refund({ quote: late, method, agreements: [agreed({ action: "RETURN" })] })).toEqual({ ok: true, requestId: "R1" });
    }
  });
  it("the agreement line says the amount with its currency, and the choice it opens", () => {
    expect(agreementTerms({ action: returnRefundAction("STORE_CREDIT"), amount: 120 })).toBe("Montant de l'accord : 120.00 CHF au plus, pour un avoir");
    expect(agreementTerms({ action: "GESTURE", amount: 40 }, "EUR")).toBe("Montant de l'accord : 40.00 EUR au plus");
    expect(agreementTerms({ action: returnRefundAction("CARD"), amount: null })).toBe("Pour un remboursement sur la carte");
    expect(agreementTerms({ action: "RETURN_REFUND", amount: null })).toBeNull();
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

describe("the SAV decides alone (decision of 2026-12-17)", () => {
  const alone = (over: Partial<Parameters<typeof authorizeAction>[0]>) =>
    authorizeAction({ kind: "CANCEL", lineId: "L1", amount: null, role: "sav", decisions: [decision({ verdict: "ASK" })], agreements: [], gesturesDone: 0, currency: "CHF", ...over });
  it("by default the SAV does what the rules marked « ask the owner »", () => {
    expect(savDecidesAloneNow({})).toBe(true);
    expect(savDecidesAloneNow({ SAV_DECIDES_ALONE: "0" })).toBe(false);
    expect(alone({})).toEqual({ ok: true, requestId: null });
    expect(alone({ kind: "GESTURE", amount: 90, decisions: [decision({ action: "GESTURE", verdict: "OK", amount: 20 })] }).ok).toBe(true);
  });
  it("what is not possible stays closed, and so does any other role", () => {
    expect(alone({ decisions: [decision({ verdict: "NO", reason: "Le colis est déjà parti." })] })).toEqual({ ok: false, reason: "Le colis est déjà parti." });
    expect(alone({ role: "logistics" }).ok).toBe(false);
  });
  it("switched off, the SAV is back to asking Théo", () => {
    expect(alone({ savDecidesAlone: false }).ok).toBe(false);
  });
  it("the 1000 CHF limit holds in every case while she decides alone (2026-12-26); Théo's agreement opens it, and he has none", () => {
    const over = { ok: false, reason: expect.stringMatching(/^Au-delà de 1000 CHF/), ask: "AGREEMENT" };
    const gesture = [decision({ action: "GESTURE", verdict: "OK", amount: 20 })];
    expect(alone({ amount: 1000 })).toEqual({ ok: true, requestId: null });
    expect(alone({ amount: 1200 })).toEqual(over);
    expect(alone({ amount: 1200, decisions: [decision({})] })).toEqual(over);
    expect(alone({ amount: 200, totalRefunded: 900, decisions: [decision({})] })).toEqual(over);
    expect(alone({ kind: "GESTURE", lineId: null, amount: 1200, decisions: [{ ...gesture[0], lineId: null }] })).toEqual(over);
    expect(alone({ amount: 1200, agreements: [{ id: "R1", action: "CANCEL", lineId: "L1", amount: null }] })).toEqual({ ok: true, requestId: "R1" });
    expect(alone({ amount: 1200, role: "admin" }).ok).toBe(true);
  });
  it("a defect, a worn pair and an unknown price are hers too, within the limit", () => {
    const paid = { title: "Nike Dunk Low Panda", size: "42", sku: "DD1391-100-42", quantity: 1, unitPrice: 150, lineId: "111", priceFromOrder: true };
    const file = (over: Partial<SavReturnFile> = {}): Parameters<typeof authorizeReturnRefund>[0]["file"] => ({ id: "r1", localStatus: "inspected", reasonCode: "SIZE_CHANGE", reasonLabel: null, lineIds: ["111"], inspection: { condition: "ok", restocked: true, note: null }, items: [paid], requestedAt: "2026-12-08T10:00:00Z", ...over });
    const hers = (over: Partial<Parameters<typeof authorizeReturnRefund>[0]> = {}) => authorizeReturnRefund({ role: "sav", file: file(), quote: { withinWindow: true, days: 4, windowDays: 14, gross: 150 }, agreements: [], method: "CARD", ...over });
    const over = { ok: false, reason: expect.stringMatching(/^Au-delà de 1000 CHF/), ask: "AGREEMENT" };
    expect(hers({ quote: { withinWindow: true, days: 4, windowDays: 14, gross: 1200 } })).toEqual(over);
    expect(hers({ totalRefunded: 900 })).toEqual(over);
    // The amount she types counts, not the rule's: 100 on top of 900 is within the limit.
    expect(hers({ totalRefunded: 900, typedAmount: 100 })).toEqual({ ok: true, requestId: null });
    expect(hers({ quote: { withinWindow: true, days: 4, windowDays: 14, gross: 0 }, typedAmount: 1100 })).toEqual(over);
    expect(hers({ role: "admin", totalRefunded: 900 }).ok).toBe(true);
    expect(hers({ file: file({ reasonCode: "DEFECTIVE_ITEM" }) })).toEqual({ ok: true, requestId: null });
    expect(hers({ file: file({ inspection: { condition: "worn", restocked: false, note: null } }) })).toEqual({ ok: true, requestId: null });
    expect(hers({ quote: { withinWindow: true, days: 4, windowDays: 14, gross: 0 } })).toEqual({ ok: true, requestId: null });
    expect(hers({ file: file({ undeliverable: true }) })).toEqual({ ok: true, requestId: null });
    expect(hers({ file: file({ undeliverable: true }), totalRefunded: 900 })).toEqual(over);
    // Still closed: a parcel not yet checked, the other role, the store credit of an undelivered parcel.
    expect(hers({ file: file({ localStatus: "pending_receipt" }) }).ok).toBe(false);
    expect(hers({ file: file({ undeliverable: true }), method: "STORE_CREDIT" }).ok).toBe(false);
    expect(hers({ role: "logistics" }).ok).toBe(false);
  });
});
