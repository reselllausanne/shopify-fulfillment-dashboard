import { describe, expect, it } from "vitest";
import { closuresOf, lineVerdict, readPositions, type LineRow, type Reconcile } from "../portalReconcile";
import { closeAllowed, summarize } from "../portalReports";

const HEADER = "Provider product key,Gtin,Product,Manufacturer key,Quantity,Order,Order date,Initial delivery date,Current delivery date,Dispatch notification date,Delivery type,Delivery state";

const line = (over: Partial<LineRow>): LineRow => ({
  galaxusOrderId: "1001", orderNumber: null, orderDbId: "o1", orderDate: "2026-12-01", galaxusOrderDate: "2026-12-01", deliveryType: "direct_delivery",
  lineId: "l1", productName: "Nike Dunk", gtin: "123", ordered: 1, shipped: 0, reserved: 0, galaxusOpen: 1, galaxusNotSent: 1, galaxusCurrentDelivery: "",
  verdict: "OK", purchase: null, purchaseStatus: null, purchaseAwb: null, purchaseSeenAt: "", stockxShippedNoDelr: false, ...over,
});

const report = (over: Partial<Reconcile>): Reconcile => ({
  at: "2026-12-12T22:00:00.000Z", notSent: 1, notDelivered: 1, csvOrders: 1, openOrders: 1, notSentMissing: 0, rows: [], unknownOrders: [], galaxusOpenWeClosed: [],
  unknownLines: [], orderDateMismatch: [], toCancel: [], toArchive: [], mixed: [], stockxNoDelr: [], ...over,
});

describe("readPositions", () => {
  it("reads the portal export, BOM and quoted cells included, GTIN without leading zeros", () => {
    const rows = readPositions(`﻿${HEADER}\nSTX_1,"0123",9,M1,2,1001,2026-12-01,2026-12-05,2026-12-06,,Direct delivery,Open\n`, "test");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ order: "1001", gtin: "123", qty: 2, deliveryType: "Direct delivery" });
  });
  it("names the missing column", () => {
    expect(() => readPositions("Order,Gtin\n1,2\n", "l'export test")).toThrow(/Colonne absente dans l'export test/);
  });
});

describe("summarize", () => {
  it("zero difference when every line matches", () => {
    const s = summarize(report({ rows: [line({})] }), { source: "upload", by: null, day: "2026-12-12" });
    expect(s.differences).toBe(0);
    expect(s.ok).toBe(1);
    expect(s.groups).toEqual([]);
  });
  it("groups what differs, a StockX parcel without DELR counted once", () => {
    const noDelr = line({ lineId: "l2", verdict: "WE_SHIPPED_GALAXUS_NOT_SENT", stockxShippedNoDelr: true, purchaseAwb: "1Z" });
    const s = summarize(
      report({
        rows: [line({}), line({ lineId: "l3", verdict: "CLOSED_NEVER_SHIPPED", purchase: "03-AAA" }), noDelr, line({ lineId: "l4", verdict: "PARTIAL_CLOSED" })],
        stockxNoDelr: [noDelr],
        unknownOrders: [{ order: "2002", gtin: "9", qty: 1 } as never],
      }),
      { source: "upload", by: "admin", day: "2026-12-12" }
    );
    expect(s.groups.map((g) => [g.key, g.diffs.length])).toEqual([
      ["UNKNOWN_ORDER", 1],
      ["CLOSED_NEVER_SHIPPED", 1],
      ["STOCKX_SHIPPED_NO_DELR", 1],
      ["QTY", 1],
    ]);
    expect(s.differences).toBe(4);
    expect(s.groups[1].diffs[0].note).toMatch(/achetée/);
  });
});

describe("lineVerdict", () => {
  const v = (listed: boolean, ordered: number, shipped: number, galaxusNotSent: number, galaxusOpen: number) => lineVerdict({ listed, ordered, shipped, galaxusNotSent, galaxusOpen });
  it("agrees when Galaxus waits for exactly what we still owe, pairs in transit included", () => {
    expect(v(true, 3, 2, 1, 1)).toBe("OK");
    expect(v(true, 5, 5, 0, 2)).toBe("OK");
    expect(v(true, 1, 0, 1, 1)).toBe("OK");
  });
  it("flags a pair we marked shipped that Galaxus never got notice of", () => {
    expect(v(true, 1, 1, 1, 1)).toBe("WE_SHIPPED_GALAXUS_NOT_SENT");
  });
  it("splits lines Galaxus no longer lists into delivered and never shipped", () => {
    expect(v(false, 8, 5, 0, 0)).toBe("CLOSED_NEVER_SHIPPED");
    expect(v(false, 2, 2, 0, 0)).toBe("CLOSED_DELIVERED");
  });
  it("flags Galaxus waiting for more than ordered", () => {
    expect(v(true, 1, 0, 2, 2)).toBe("GALAXUS_MORE");
  });
});

describe("closuresOf / closeAllowed", () => {
  const rows = [
    line({ lineId: "a", verdict: "CLOSED_NEVER_SHIPPED" }),
    line({ lineId: "b", verdict: "CLOSED_NEVER_SHIPPED", shipped: 1, ordered: 2 }),
    line({ lineId: "c", verdict: "OK" }),
  ];
  it("closes only lines never fully shipped, and cancels only the listed orders", () => {
    const r = report({ rows, toCancel: [{ galaxusOrderId: "1001", orderNumber: null, orderDbId: "o1", lines: 1 } as never] });
    expect(closuresOf(r)).toEqual({ lineIds: ["a", "b"], orderIds: ["o1"] });
  });
  it("holds back when the list looks incomplete", () => {
    expect(closeAllowed(report({ rows, notDelivered: 600 }), 2)).toBeNull();
    expect(closeAllowed(report({ rows, notDelivered: 0 }), 2)).toMatch(/vide/);
    const many = Array.from({ length: 300 }, (_, i) => line({ lineId: String(i) }));
    expect(closeAllowed(report({ rows: many, notDelivered: 600 }), 30)).toBeNull();
    expect(closeAllowed(report({ rows: many, notDelivered: 600 }), 31)).toMatch(/incomplète/);
    expect(closeAllowed(report({ rows: many, notDelivered: 0 }), 0)).toBeNull();
  });
});
