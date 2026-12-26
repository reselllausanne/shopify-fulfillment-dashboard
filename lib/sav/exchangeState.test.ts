import { describe, expect, it } from "vitest";
import { buyerExchangeView, exchangeOf, exchangeWord, lineBoughtByHand, lineLockedByExchange, releaseStep } from "./exchangeState";

const raw = (customerExchange: Record<string, unknown>) => ({ customerExchange: { intent: "exchange", lines: [{ replacementVariantId: "gid://shopify/ProductVariant/2", replacementSku: "FV2295-002-39", replacementTitle: "Vomero Roam - 39", unitPriceDelta: 0 }], ...customerExchange } });

describe("exchangeOf", () => {
  it("reads an exchange, and a plain return as none", () => {
    expect(exchangeOf({})).toBeNull();
    expect(exchangeOf({ customerExchange: { intent: "return" } })).toBeNull();
    const ex = exchangeOf(raw({ state: "waiting_return", priceDifferenceDue: 12.5 }))!;
    expect(ex).toMatchObject({ state: "waiting_return", priceDifferenceDue: 12.5, priceCreditDue: 0, releasedAt: null });
    expect(ex.lines[0]).toMatchObject({ replacementSku: "FV2295-002-39" });
  });

  it("an exchange opened before the rule (no state) was processed at once: released, without a release date", () => {
    expect(exchangeOf(raw({}))).toMatchObject({ state: "released", releasedAt: null });
  });
});

describe("releaseStep (the warehouse check is the lock)", () => {
  const ex = exchangeOf(raw({ state: "waiting_return" }));
  it("waits for the parcel, releases on ok, leaves a pair not ok to the SAV", () => {
    expect(releaseStep({ localStatus: "pending_receipt", inspectionCondition: null, exchange: ex })).toBe("wait_return");
    expect(releaseStep({ localStatus: "inspecting", inspectionCondition: null, exchange: ex })).toBe("wait_return");
    expect(releaseStep({ localStatus: "inspected", inspectionCondition: "ok", exchange: ex })).toBe("release");
    for (const c of ["worn", "damaged", "wrong_item"]) expect(releaseStep({ localStatus: "inspected", inspectionCondition: c, exchange: ex })).toBe("sav_decides");
  });
  it("does nothing on a plain return, a processed or a cancelled exchange", () => {
    expect(releaseStep({ localStatus: "inspected", inspectionCondition: "ok", exchange: null })).toBe("none");
    expect(releaseStep({ localStatus: "inspected", inspectionCondition: "ok", exchange: exchangeOf(raw({ state: "released", releasedAt: "2026-12-20T10:00:00Z" })) })).toBe("none");
    expect(releaseStep({ localStatus: "inspected", inspectionCondition: "ok", exchange: exchangeOf(raw({ state: "cancelled" })) })).toBe("none");
  });
});

describe("buyerExchangeView", () => {
  const rows = [
    { externalOrderId: "#7969", rawJson: raw({ state: "waiting_return" }) },
    { externalOrderId: "8001", rawJson: raw({ state: "awaiting_payment", newLineItemIds: ["gid://shopify/LineItem/555"] }) },
    { externalOrderId: "#8002", rawJson: raw({ state: "released", releasedAt: "2026-12-21T09:00:00Z" }) },
    { externalOrderId: "#8003", rawJson: raw({}) },
    { externalOrderId: "#8004", rawJson: raw({ state: "cancelled" }) },
    { externalOrderId: "#8005", rawJson: { order: {} } },
  ];
  const view = buyerExchangeView(rows);

  it("never buys the new size before the check (by SKU) nor before the difference is paid (by line)", () => {
    expect(lineLockedByExchange(view, "#7969", { lineItemId: "gid://shopify/LineItem/1", sku: "fv2295-002-39" })).toBe(true);
    expect(lineLockedByExchange(view, "7969", { lineItemId: null, sku: "FV2295-002-39" })).toBe(true);
    expect(lineLockedByExchange(view, "#8001", { lineItemId: "555", sku: "OTHER" })).toBe(true);
    expect(lineLockedByExchange(view, "#7969", { lineItemId: "gid://shopify/LineItem/1", sku: "OTHER-SKU" })).toBe(false);
  });

  it("hands over the released ones with their date; old, cancelled and plain files are not touched", () => {
    expect([...view.released.keys()]).toEqual(["#8002"]);
    expect(view.released.get("#8002")).toBe(Date.parse("2026-12-21T09:00:00Z"));
    expect(lineLockedByExchange(view, "#8002", { lineItemId: "1", sku: "FV2295-002-39" })).toBe(false);
    expect(lineLockedByExchange(view, "#8004", { lineItemId: "1", sku: "FV2295-002-39" })).toBe(false);
  });
});

describe("an exchange bought by hand", () => {
  const byHand = (state: string, extra: object = {}) => buyerExchangeView([{ externalOrderId: "#8010", rawJson: raw({ state, buyByHand: true, ...extra }) }]);
  it("locked like any other until the check, then said to be bought by hand, on that order and that article only", () => {
    const before = byHand("waiting_return");
    expect(lineLockedByExchange(before, "#8010", { lineItemId: "1", sku: "FV2295-002-39" })).toBe(true);
    expect(lineBoughtByHand(before, "#8010", { sku: "FV2295-002-39" })).toBeNull();
    const after = byHand("released", { releasedAt: "2026-12-27T09:00:00Z" });
    expect(lineLockedByExchange(after, "#8010", { lineItemId: "1", sku: "FV2295-002-39" })).toBe(false);
    expect(lineBoughtByHand(after, "8010", { sku: "fv2295-002-39" })).toEqual({ seenAt: null, url: null });
    expect(lineBoughtByHand(after, "#8010", { sku: "OTHER" })).toBeNull();
    expect(lineBoughtByHand(after, "#8011", { sku: "FV2295-002-39" })).toBeNull();
  });
  it("the file says it", () => {
    const at = { localStatus: "pending_receipt", inspectionCondition: null };
    expect(exchangeWord(exchangeOf(raw({ state: "waiting_return", buyByHand: true, priceDifferenceDue: 40, priceOffered: 242.6 }))!, at)).toMatch(/à acheter à la main dès que.*paiera 40\.00.*242\.60 offerte/);
    expect(exchangeWord(exchangeOf(raw({ state: "released", releasedAt: "2026-12-27T09:00:00Z", buyByHand: true }))!, at)).toMatch(/à acheter à la main\.$/);
  });
});

describe("exchangeWord", () => {
  it("says what happens next, in the SAV's words", () => {
    const waiting = exchangeOf(raw({ state: "waiting_return", priceDifferenceDue: 15 }))!;
    expect(exchangeWord(waiting, { localStatus: "pending_receipt", inspectionCondition: null })).toMatch(/acheté dès que la paire revenue est contrôlée ok.*paiera 15\.00/);
    expect(exchangeWord(waiting, { localStatus: "inspected", inspectionCondition: "worn" })).toMatch(/bloqué.*À la SAV de décider/);
    expect(exchangeWord(exchangeOf(raw({ state: "awaiting_payment", priceDifferenceDue: 15 }))!, { localStatus: "completed", inspectionCondition: "ok" })).toMatch(/attente du paiement/);
    expect(exchangeWord(exchangeOf(raw({ state: "released", releasedAt: "2026-12-21T09:00:00Z" }))!, { localStatus: "completed", inspectionCondition: "ok" })).toBe("Échange validé : Vomero Roam - 39 part à l'achat.");
  });
});
