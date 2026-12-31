import { describe, expect, it } from "vitest";
import { REQUEST_DATE_UNKNOWN, quoteReturnFile, returnCoverage, returnRequestDate, toReturnFile, wholeOrderWithdrawn, type ReturnRow } from "./returnFiles";
import type { SavLine } from "./rules";

const line = (over: Partial<SavLine> = {}): SavLine => ({
  id: "111",
  title: "Nike Dunk Low Panda",
  size: "42",
  quantity: 1,
  unitPrice: 135,
  stage: "SHIPPED",
  shippedAt: "2026-12-01T09:00:00Z",
  deliveredAt: "2026-12-04T09:00:00Z",
  trackingNumber: null,
  trackingUrl: null,
  etaEnd: null,
  returnStatus: null,
  sku: "DD1391-100-42",
  ...over,
});

const row = (over: Partial<ReturnRow> = {}): ReturnRow => ({
  id: "r1",
  externalOrderLineId: "gid://shopify/FulfillmentLineItem/999",
  productId: "gid://shopify/LineItem/111",
  productTitle: "Nike Dunk Low Panda",
  sku: "DD1391-100-42",
  quantity: 1,
  returnAmount: 150,
  currency: "CHF",
  localStatus: "inspected",
  createdAt: new Date("2026-12-08T10:00:00Z"),
  returnLabelNumber: "99.60.123456.12345678",
  returnReasonCode: "SIZE_CHANGE",
  returnReasonLabel: "Changement de taille",
  rawJson: {
    return: { name: "#8101-R1" },
    lineItems: [{ id: "gid://shopify/ReturnLineItem/1", title: "Nike Dunk Low Panda", sku: "DD1391-100-42", variantTitle: "42", quantity: 1, unitAmount: 150 }],
    opsInspection: { condition: "ok", restocked: true, note: null },
  },
  ...over,
});

describe("a parcel that came back undelivered, as a return file", () => {
  const back = () =>
    row({
      id: "u1",
      externalReturnId: "undeliverable:9960123456",
      returnReasonCode: "UNDELIVERABLE",
      returnReasonLabel: "Colis non livré, revenu à l'expéditeur",
      returnAmount: 0,
      rawJson: { kind: "UNDELIVERABLE", lineItems: [{ title: "Nike Dunk Low Panda", sku: "DD1391-100-42", variantTitle: "42", quantity: 1, unitAmount: null }], opsInspection: { condition: "ok", restocked: true, note: null } },
    });
  it("is marked undeliverable, by its return id or by the kind in its data, and priced at what was paid", () => {
    const f = toReturnFile(back(), [line()]);
    expect(f.undeliverable).toBe(true);
    expect(f.items[0]).toMatchObject({ lineId: "111", unitPrice: 135, priceFromOrder: true });
    expect(toReturnFile(row({ externalReturnId: "undeliverable:1", rawJson: {} }), [line()]).undeliverable).toBe(true);
    expect(toReturnFile(row(), [line()]).undeliverable).toBe(false);
  });
  it("is paid back in full: no fee on the card, no bonus as store credit", () => {
    const q = quoteReturnFile(toReturnFile(back(), [line()]), { currency: "CHF", countryCode: "CH" });
    expect(q).toMatchObject({ gross: 135, card: { amount: 135, fee: 0, feePercent: 0 }, storeCredit: { amount: 135, bonus: 0, bonusPercent: 0 } });
  });
  it("a defect takes no fee on the card and keeps the store credit bonus", () => {
    const q = quoteReturnFile(toReturnFile(row({ returnReasonCode: "DEFECTIVE_ITEM" }), [line()]), { currency: "CHF", countryCode: "CH" });
    expect(q).toMatchObject({ gross: 135, card: { amount: 135, fee: 0, feePercent: 0 }, storeCredit: { amount: 145, bonus: 10, bonusPercent: 0 } });
  });
});

describe("a return file on the order file", () => {
  it("prices the article at what was paid on the order, not the catalogue price", () => {
    const f = toReturnFile(row(), [line()]);
    expect(f).toMatchObject({ id: "r1", name: "#8101-R1", localStatus: "inspected", status: "contrôlé, remboursement à faire", lineIds: ["111"], deliveredAt: "2026-12-04T09:00:00Z", inspection: { condition: "ok", restocked: true } });
    expect(f.items).toEqual([{ title: "Nike Dunk Low Panda", size: "42", sku: "DD1391-100-42", quantity: 1, unitPrice: 135, lineId: "111", priceFromOrder: true }]);
    expect(f.refund).toBeNull();
  });
  it("finds each line of a partial return by its reference, and keeps the earliest delivery", () => {
    const lines = [line(), line({ id: "222", title: "adidas Samba OG", size: "40", sku: "B75806-40", unitPrice: 110, deliveredAt: "2026-12-02T09:00:00Z" }), line({ id: "333", title: "New Balance 550", sku: "BB550-41", unitPrice: 99 })];
    const f = toReturnFile(row({ productId: null, rawJson: { lineItems: [{ title: "adidas Samba OG", sku: "B75806-40", variantTitle: "40", quantity: 1, unitAmount: 120 }] } }), lines);
    expect(f.lineIds).toEqual(["222"]);
    expect(f.items[0]).toMatchObject({ unitPrice: 110, priceFromOrder: true });
    expect(f.deliveredAt).toBe("2026-12-02T09:00:00Z");
  });
  it("never sends back more units than the line had", () => {
    const f = toReturnFile(row({ rawJson: { lineItems: [{ title: "Nike Dunk Low Panda", sku: "DD1391-100-42", quantity: 3, unitAmount: 150 }] } }), [line({ quantity: 2 })]);
    expect(f.items[0].quantity).toBe(2);
  });
  it("falls back to the catalogue price when no order line matches, and says so", () => {
    const f = toReturnFile(row({ productId: null, rawJson: { lineItems: [{ title: "Yeezy Slide", sku: "X-1", quantity: 1, unitAmount: 90 }] } }), [line(), line({ id: "222", title: "adidas Samba OG", sku: "B75806-40" })]);
    expect(f.items[0]).toMatchObject({ unitPrice: 90, lineId: null, priceFromOrder: false });
    expect(f.lineIds).toEqual([]);
    expect(f.deliveredAt).toBeNull();
  });
  it("reads an old file without line details, and the refund already made", () => {
    const f = toReturnFile(row({ localStatus: "completed", rawJson: { opsRefund: { method: "store_credit", amount: "157.50" } } }), [line()]);
    expect(f.items).toEqual([{ title: "Nike Dunk Low Panda", size: "42", sku: "DD1391-100-42", quantity: 1, unitPrice: 135, lineId: "111", priceFromOrder: true }]);
    expect(f.refund).toEqual({ method: "store_credit", amount: 157.5 });
    expect(f.status).toBe("terminé, remboursé");
  });
});

describe("the request date the 14 days are counted to", () => {
  it("is the date of the return in Shopify (written by the return sync), when it is there and readable", () => {
    const f = toReturnFile(row({ rawJson: { return: { id: "gid://shopify/Return/1", name: "#8101-R1", status: "OPEN", createdAt: "2026-12-05T08:30:00Z" } } }), [line()]);
    expect(f.requestedAt).toBe("2026-12-05T08:30:00.000Z");
    expect(f.createdAt).toBe("2026-12-08T10:00:00.000Z");
    expect(returnRequestDate(f)).toEqual({ at: "2026-12-05T08:30:00.000Z", known: true });
    for (const createdAt of [undefined, null, "", "pas une date", 42]) {
      expect(toReturnFile(row({ rawJson: { return: { name: "#8101-R1", createdAt } } }), [line()]).requestedAt, String(createdAt)).toBeNull();
    }
    expect(toReturnFile(row({ rawJson: null }), [line()]).requestedAt).toBeNull();
  });
  it("a request accepted late is counted from the customer's request, not from the day the file was opened", () => {
    // Delivered on the 4th; asked in Shopify on the 10th (day 6); accepted and filed on the 20th (day 16).
    const raw = { return: { name: "#8101-R1", createdAt: "2026-12-10T09:00:00Z" }, lineItems: [{ title: "Nike Dunk Low Panda", sku: "DD1391-100-42", quantity: 1, unitAmount: 150 }] };
    const f = toReturnFile(row({ createdAt: new Date("2026-12-20T10:00:00Z"), rawJson: raw }), [line()]);
    expect(quoteReturnFile(f, { currency: "CHF", countryCode: "CH" })).toMatchObject({ days: 6, withinWindow: true, gross: 135, card: { amount: 135 } });
  });
  it("unknown: the file date stands in, and the words to say so are fixed", () => {
    const f = toReturnFile(row({ createdAt: new Date("2026-12-20T10:00:00Z") }), [line()]);
    expect(returnRequestDate(f)).toEqual({ at: "2026-12-20T10:00:00.000Z", known: false });
    expect(quoteReturnFile(f, { currency: "CHF", countryCode: "CH" })).toMatchObject({ days: 16, withinWindow: false });
    expect(REQUEST_DATE_UNKNOWN).toBe("date de demande inconnue, date du dossier utilisée");
  });
  it("an unknown delivery date leaves the days unknown", () => {
    const f = toReturnFile(row(), [line({ deliveredAt: null })]);
    expect(f.deliveredAt).toBeNull();
    expect(quoteReturnFile(f, { currency: "CHF", countryCode: "CH" })).toMatchObject({ days: null, lastDay: null });
  });
});

describe("does a return bring the whole order back, before and after its refund", () => {
  const samba = line({ id: "222", title: "adidas Samba OG", size: "40", sku: "B75806-40" });
  const refunded = { opsRefund: { method: "original", amount: 135 } };
  it("gives the same answer once the file is refunded and the shop has taken its line off the order", () => {
    expect(returnCoverage(toReturnFile(row(), [line()]), [line()])).toBe("WHOLE");
    const gone = [line({ stage: "REMOVED" })];
    expect(returnCoverage(toReturnFile(row({ localStatus: "completed", rawJson: { ...(row().rawJson as object), ...refunded } }), gone), gone)).toBe("WHOLE");
    // Not refunded and nothing left on the order: the sheet cannot tell.
    expect(returnCoverage(toReturnFile(row(), gone), gone)).toBe("UNKNOWN");
  });
  it("a refunded file never counts what is still on the order as coming back", () => {
    // One unit of two sent back and refunded: the shop shows one unit left, the customer keeps it.
    const left = [line({ quantity: 1 })];
    expect(returnCoverage(toReturnFile(row({ localStatus: "completed", rawJson: { ...(row().rawJson as object), ...refunded } }), left), left)).toBe("PARTIAL");
    const kept = [line({ stage: "REMOVED" }), samba];
    expect(returnCoverage(toReturnFile(row({ localStatus: "completed", rawJson: { ...(row().rawJson as object), ...refunded } }), kept), kept)).toBe("PARTIAL");
  });
  it("wholeOrderWithdrawn: delivered in the EU, of the customer's own will, nothing kept, parcel back with us", () => {
    const file = (over: Partial<ReturnRow> = {}) => toReturnFile(row(over), [line()]);
    expect(wholeOrderWithdrawn({ shippingCountry: "FR", lines: [line()] }, [file()])).toBe(true);
    expect(wholeOrderWithdrawn({ shippingCountry: "fr", lines: [line()] }, [file({ localStatus: "inspecting" })])).toBe(true);
    expect(wholeOrderWithdrawn({ shippingCountry: "CH", lines: [line()] }, [file()])).toBe(false);
    expect(wholeOrderWithdrawn({ shippingCountry: "FR", lines: [line(), samba] }, [file()])).toBe(false);
    expect(wholeOrderWithdrawn({ shippingCountry: "FR", lines: [line()] }, [file({ returnReasonCode: "WRONG_ITEM" })])).toBe(false);
    expect(wholeOrderWithdrawn({ shippingCountry: "FR", lines: [line()] }, [file({ localStatus: "pending_receipt" })])).toBe(false);
    expect(wholeOrderWithdrawn({ shippingCountry: "FR", lines: [line()] }, [file({ externalReturnId: "undeliverable:8101" })])).toBe(false);
    expect(wholeOrderWithdrawn({ shippingCountry: "FR", lines: [line()] }, [])).toBe(false);
  });
});
