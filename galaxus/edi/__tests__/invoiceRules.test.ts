import { describe, expect, it } from "vitest";
import { creditDue, type CreditLine, type SentInvoice } from "../creditNoteRules";
import { invoicableQty, priceBlocker } from "../invoiceHoldRules";

describe("invoice hold", () => {
  it("leaves off only what we do not have and cannot buy", () => {
    expect(invoicableQty(3, 0, { secured: 1, blocker: null })).toBe(3);
    expect(invoicableQty(3, 0, { secured: 1, blocker: "NO_SELLER" })).toBe(1);
    expect(invoicableQty(2, 1, { secured: 1, blocker: "TOO_EXPENSIVE" })).toBe(0);
    expect(invoicableQty(1, 0, { secured: 1, blocker: "CANCELLED" })).toBe(1);
  });

  it("calls a price far too high above the buyer's own loss limit", () => {
    expect(priceBlocker(null, 100, 0.1)).toBe("NO_SELLER");
    expect(priceBlocker(109, 100, 0.1)).toBeNull();
    expect(priceBlocker(130, 100, 0.1)).toBe("TOO_EXPENSIVE");
  });
});

describe("credit note", () => {
  const line = (over: Partial<CreditLine> = {}): CreditLine => ({ id: "a", productName: "Shoe", sku: "STX_1", gtin: "1", vatRate: 8.1, unitNetPrice: 100, dead: true, gone: 0, ...over });
  const invoice: SentInvoice = { number: "GINVO-1", date: new Date("2026-12-11"), deliveryCharge: 6, items: [{ orderLineId: "a", quantity: 2 }] };

  it("credits a cancelled, invoiced position with its freight, once", () => {
    const due = creditDue([line()], [invoice], new Map())!;
    expect([due.net, due.vat, due.gross]).toEqual([206, 16.69, 222.69]);
    expect(creditDue([line()], [invoice], new Map([["a", 2]]))).toBeNull();
  });

  it("never credits what left or a living position, and keeps the freight then", () => {
    expect(creditDue([line({ dead: false })], [invoice], new Map())).toBeNull();
    expect(creditDue([line({ gone: 2 })], [invoice], new Map())).toBeNull();
    const half = creditDue([line({ gone: 1 })], [invoice], new Map())!;
    expect([half.items[0].quantity, half.freight.length, half.net]).toEqual([1, 0, 100]);
  });
});
