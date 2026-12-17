import { describe, expect, it } from "vitest";
import { rowOf } from "./galaxusCreditDue";
import { assessGalaxusOrder, type GalaxusFacts } from "./galaxusRules";
import type { GalaxusFile } from "./galaxusFile";

const NOW = new Date("2026-12-17T10:00:00Z");
const line = { id: "L1", lineNumber: 1, title: "Nike Dunk", size: "EU 42", gtin: "1", quantity: 1, vatRate: 8.1, unitNet: 100, unitVat: 8.1, unitGross: 108.1, promisedBy: null, closedAt: null, closedReason: null, shipped: 0, invoiced: 1, units: [] };
const base: GalaxusFacts = {
  id: "o1", orderNumber: "5001", galaxusOrderId: "214000001", direct: true, express: false, orderedAt: "2026-12-01T00:00:00Z", customer: "Zurich", language: "ger",
  cancelledAt: "2026-12-10T00:00:00Z", cancelReason: null, lines: [line], shipments: [], invoices: [{ number: "GINVO-1", at: "2026-12-05T00:00:00Z", lineIds: ["L1"], shipping: 0 }], invoicedShipping: 0,
  cancelRequests: [], supplierCancelsSentAt: [], returns: [], creditNotes: [],
};
const file = (over: Partial<GalaxusFacts>): GalaxusFile => {
  const facts = { ...base, ...over };
  return { ...facts, assessment: assessGalaxusOrder(facts, NOW), requests: [] };
};

describe("list of credit notes still owed", () => {
  it("one row for an order invoiced then cancelled, with the oldest invoice date", () => {
    const r = rowOf(file({}), false)!;
    expect(r).toMatchObject({ galaxusOrderId: "214000001", gross: 108.1, invoices: ["GINVO-1"], invoicedAt: "2026-12-05T00:00:00Z", cameBack: false, partial: false, waiting: false });
    expect(r.articles).toBe("1 × Nike Dunk (EU 42)");
  });
  it("nothing once the credit note is made or noted settled", () => {
    expect(rowOf(file({ creditNotes: [{ number: "GCN-1", at: "2026-12-16T00:00:00Z", amount: 108.1, lines: [{ lineId: "L1", quantity: 1 }], shipping: false, requestId: "r" }] }), false)).toBeNull();
    expect(rowOf(file({ creditNotes: [{ number: "", settled: true, at: "2026-12-16T00:00:00Z", amount: 108.1, lines: [{ lineId: "L1", quantity: 1 }], shipping: false, requestId: null }] }), false)).toBeNull();
  });
  it("a parcel that came back is flagged; a partly delivered order is flagged", () => {
    const back = rowOf(file({ cancelledAt: null, lines: [{ ...line, shipped: 1 }], returns: [{ kind: "UNDELIVERABLE", status: "received", at: "2026-12-15T00:00:00Z", parcel: null }] }), true)!;
    expect(back).toMatchObject({ cameBack: true, partial: false, waiting: true });
    const two = { ...line, id: "L2", lineNumber: 2, shipped: 1 };
    const part = rowOf(file({ lines: [{ ...line, closedAt: "2026-12-10T00:00:00Z" }, two], invoices: [{ number: "GINVO-1", at: "2026-12-05T00:00:00Z", lineIds: ["L1", "L2"], shipping: 0 }], cancelledAt: null }), false)!;
    expect(part).toMatchObject({ partial: true, gross: 108.1 });
  });
});
