import { describe, expect, it } from "vitest";
import {
  SupplierOrderError,
  editableHeaderFields,
  editableLineFields,
  isLate,
  lineActionError,
  lineReceived,
  nextReference,
  nextSteps,
  orderTotals,
  planTransition,
  referenceDay,
  settledStatus,
  transitionError,
  type LineFacts,
  type OrderFacts,
} from "../status";
import { PO_STATUSES, type PoStatus } from "../types";

const NOW = new Date("2026-12-10T15:00:00Z");
const DAY = 86_400_000;

const line = (id: string, patch: Partial<LineFacts> = {}): LineFacts => ({ id, status: "OPEN", quantity: 1, productName: "Nike Dunk Low Panda", ...patch });
const order = (status: PoStatus, lines: LineFacts[] = [line("a"), line("b")], patch: Partial<OrderFacts> = {}): OrderFacts => ({ status, paidAt: null, expectedAt: null, lines, ...patch });

describe("supplier order steps", () => {
  it("goes forward one step at a time, or skips ahead", () => {
    expect(nextSteps({ status: "DRAFT", paidAt: null })).toEqual(["ORDERED", "CANCELLED"]);
    expect(nextSteps({ status: "ORDERED", paidAt: null })).toEqual(["PAID", "SHIPPED", "RECEIVED", "CANCELLED"]);
    expect(nextSteps({ status: "PAID", paidAt: NOW })).toEqual(["SHIPPED", "RECEIVED", "CANCELLED"]);
    expect(transitionError(order("DRAFT"), "ORDERED")).toBeNull();
    expect(transitionError(order("ORDERED"), "SHIPPED")).toBeNull();
    expect(transitionError(order("ORDERED"), "RECEIVED")).toBeNull();
    expect(transitionError(order("PAID"), "SHIPPED")).toBeNull();
    expect(transitionError(order("SHIPPED"), "RECEIVED")).toBeNull();
  });

  it("never goes back, and a settled order stays settled", () => {
    expect(transitionError(order("ORDERED"), "DRAFT")).toMatch(/Impossible de passer de « Commandée » à « Brouillon »/);
    expect(transitionError(order("SHIPPED"), "ORDERED")).toMatch(/Impossible/);
    expect(transitionError(order("DRAFT"), "SHIPPED")).toMatch(/Impossible/);
    expect(transitionError(order("DRAFT"), "RECEIVED")).toMatch(/Impossible/);
    for (const to of PO_STATUSES) {
      if (to === "PAID") continue;
      expect(transitionError(order("CANCELLED"), to)).not.toBeNull();
      expect(transitionError(order("RECEIVED"), to)).not.toBeNull();
    }
    expect(transitionError(order("CANCELLED"), "RECEIVED")).toMatch(/son étape ne change plus/);
    expect(transitionError(order("ORDERED"), "ORDERED")).toMatch(/déjà « Commandée »/);
  });

  it("sends an order only with at least one complete line", () => {
    expect(transitionError(order("DRAFT", []), "ORDERED")).toMatch(/au moins une ligne/);
    expect(transitionError(order("DRAFT", [line("a", { status: "CANCELLED" })]), "ORDERED")).toMatch(/au moins une ligne/);
    expect(transitionError(order("DRAFT", [line("a", { productName: "  " })]), "ORDERED")).toMatch(/modèle et d'une quantité/);
    expect(transitionError(order("DRAFT", [line("a", { quantity: 0 })]), "ORDERED")).toMatch(/modèle et d'une quantité/);
  });

  it("stamps the date of each step and dates the arrival from the supplier's delay", () => {
    const sent = planTransition(order("DRAFT"), "ORDERED", NOW, { leadTimeDays: 14 });
    expect(sent.order).toEqual({ status: "ORDERED", orderedAt: NOW, expectedAt: new Date(NOW.getTime() + 14 * DAY) });
    expect(sent.lines).toEqual([]);
    // A date typed by a person is kept.
    const typed = new Date("2026-12-20T00:00:00Z");
    expect(planTransition(order("DRAFT", undefined, { expectedAt: typed }), "ORDERED", NOW, { leadTimeDays: 14 }).order.expectedAt).toBeUndefined();
    expect(planTransition(order("ORDERED"), "PAID", NOW).order).toEqual({ status: "PAID", paidAt: NOW });
    expect(planTransition(order("PAID"), "SHIPPED", NOW, { trackingNumber: " LP123456789CN ", carrier: "China Post" }).order).toEqual({
      status: "SHIPPED",
      shippedAt: NOW,
      trackingNumber: "LP123456789CN",
      carrier: "China Post",
    });
    expect(planTransition(order("PAID"), "SHIPPED", NOW).order).toEqual({ status: "SHIPPED", shippedAt: NOW });
  });

  it("receives every line still expected, and leaves cancelled ones alone", () => {
    const plan = planTransition(order("SHIPPED", [line("a"), line("b", { status: "CANCELLED" }), line("c", { status: "RECEIVED" })]), "RECEIVED", NOW);
    expect(plan.order).toEqual({ status: "RECEIVED", receivedAt: NOW });
    expect(plan.lines).toEqual([{ id: "a", status: "RECEIVED", at: NOW }]);
    expect(transitionError(order("SHIPPED", [line("a", { status: "CANCELLED" })]), "RECEIVED")).toMatch(/annuler la commande/);
  });

  it("cancels with a reason once sent, never after something arrived", () => {
    expect(transitionError(order("DRAFT"), "CANCELLED")).toBeNull();
    expect(transitionError(order("ORDERED"), "CANCELLED")).toMatch(/Dire pourquoi/);
    expect(transitionError(order("ORDERED"), "CANCELLED", { reason: "   " })).toMatch(/Dire pourquoi/);
    const plan = planTransition(order("SHIPPED"), "CANCELLED", NOW, { reason: "Colis saisi à la douane" });
    expect(plan.order).toEqual({ status: "CANCELLED", cancelledAt: NOW, cancelReason: "Colis saisi à la douane" });
    expect(plan.lines.map((l) => [l.id, l.status])).toEqual([
      ["a", "CANCELLED"],
      ["b", "CANCELLED"],
    ]);
    expect(transitionError(order("SHIPPED", [line("a", { status: "RECEIVED" }), line("b")]), "CANCELLED", { reason: "x" })).toMatch(/déjà reçues/);
    // A pair already scanned at the warehouse on a line still expected counts as arrived too.
    expect(transitionError(order("SHIPPED", [line("a", { quantity: 2, scanned: 1 }), line("b")]), "CANCELLED", { reason: "x" })).toMatch(/déjà reçues/);
  });

  it("notes a payment made after the parcel left without moving the order back", () => {
    expect(nextSteps({ status: "SHIPPED", paidAt: null })).toEqual(["PAID", "RECEIVED", "CANCELLED"]);
    expect(nextSteps({ status: "RECEIVED", paidAt: null })).toEqual(["PAID"]);
    expect(nextSteps({ status: "RECEIVED", paidAt: NOW })).toEqual([]);
    expect(planTransition(order("SHIPPED"), "PAID", NOW)).toEqual({ order: { paidAt: NOW }, lines: [] });
    expect(planTransition(order("RECEIVED", [line("a", { status: "RECEIVED" })]), "PAID", NOW)).toEqual({ order: { paidAt: NOW }, lines: [] });
    expect(transitionError(order("SHIPPED", undefined, { paidAt: NOW }), "PAID")).toMatch(/déjà noté/);
    expect(transitionError(order("PAID"), "PAID")).toMatch(/déjà « Payée »/);
  });

  it("throws a 409 refusal the routes can show as is", () => {
    try {
      planTransition(order("CANCELLED"), "ORDERED", NOW);
      throw new Error("not refused");
    } catch (err) {
      expect(err).toBeInstanceOf(SupplierOrderError);
      expect((err as SupplierOrderError).status).toBe(409);
    }
  });
});

describe("lines of an order on its way", () => {
  it("are received or cancelled only while the order is on its way", () => {
    expect(lineActionError("DRAFT", { status: "OPEN" }, "receive")).toMatch(/« Commandée »/);
    expect(lineActionError("DRAFT", { status: "OPEN" }, "cancel")).toMatch(/retirer la ligne/);
    for (const s of ["ORDERED", "PAID", "SHIPPED"] as const) {
      expect(lineActionError(s, { status: "OPEN" }, "receive")).toBeNull();
      expect(lineActionError(s, { status: "OPEN" }, "cancel")).toBeNull();
    }
    expect(lineActionError("SHIPPED", { status: "RECEIVED" }, "receive")).toMatch(/déjà reçue/);
    expect(lineActionError("SHIPPED", { status: "CANCELLED" }, "cancel")).toMatch(/déjà annulée/);
    expect(lineActionError("RECEIVED", { status: "OPEN" }, "cancel")).toMatch(/ne changent plus/);
  });

  it("settle the order once nothing is expected", () => {
    expect(settledStatus("SHIPPED", [{ status: "RECEIVED" }, { status: "OPEN" }])).toBe("SHIPPED");
    expect(settledStatus("SHIPPED", [{ status: "RECEIVED" }, { status: "CANCELLED" }])).toBe("RECEIVED");
    expect(settledStatus("ORDERED", [{ status: "CANCELLED" }, { status: "CANCELLED" }])).toBe("CANCELLED");
    expect(settledStatus("DRAFT", [{ status: "CANCELLED" }])).toBe("DRAFT");
    expect(settledStatus("PAID", [])).toBe("PAID");
    expect(settledStatus("RECEIVED", [{ status: "RECEIVED" }])).toBe("RECEIVED");
  });
});

describe("what may still change", () => {
  it("frees a draft, then keeps the supplier, the currency and the pairs", () => {
    expect(editableHeaderFields("DRAFT")).toContain("supplierId");
    expect(editableHeaderFields("ORDERED")).not.toContain("supplierId");
    expect(editableHeaderFields("ORDERED")).not.toContain("currency");
    expect(editableHeaderFields("SHIPPED")).toContain("trackingNumber");
    expect(editableHeaderFields("RECEIVED")).toEqual(["shippingFee", "supplierRef", "notes"]);
    expect(editableLineFields("DRAFT")).toContain("quantity");
    expect(editableLineFields("ORDERED")).toEqual(["unitPrice", "sku", "note"]);
  });
});

describe("money", () => {
  it("adds the priced lines and the shipping fee, and counts what has no price yet", () => {
    const t = orderTotals(
      [
        { status: "OPEN", quantity: 2, unitPrice: 45.5 },
        { status: "RECEIVED", quantity: 1, unitPrice: 60 },
        { status: "OPEN", quantity: 3, unitPrice: null },
        { status: "CANCELLED", quantity: 5, unitPrice: 100 },
      ],
      25
    );
    expect(t).toEqual({ pairs: 6, received: 1, goods: 151, missingPrices: 1, total: 176 });
    expect(orderTotals([{ status: "OPEN", quantity: 1, unitPrice: null }], null)).toEqual({ pairs: 1, received: 0, goods: null, missingPrices: 1, total: null });
    expect(orderTotals([{ status: "OPEN", quantity: 3, unitPrice: 0.1 }], null).goods).toBe(0.3);
  });

  it("counts as received the pairs already scanned at the warehouse on lines still expected", () => {
    const t = orderTotals(
      [
        { status: "OPEN", quantity: 3, unitPrice: null, scanned: 2 },
        { status: "RECEIVED", quantity: 1, unitPrice: null, scanned: 1 },
        { status: "OPEN", quantity: 1, unitPrice: null, scanned: 4 },
        { status: "CANCELLED", quantity: 2, unitPrice: null, scanned: 1 },
      ],
      null
    );
    expect(t).toMatchObject({ pairs: 5, received: 4 });
    expect(lineReceived({ status: "OPEN", quantity: 2 })).toBe(0);
    expect(lineReceived({ status: "RECEIVED", quantity: 2 })).toBe(2);
    expect(lineReceived({ status: "CANCELLED", quantity: 2, scanned: 1 })).toBe(0);
  });

  it("calls an order late a day after its promised date", () => {
    const expectedAt = new Date(NOW.getTime() - 2 * DAY);
    expect(isLate({ status: "SHIPPED", expectedAt }, NOW)).toBe(true);
    expect(isLate({ status: "SHIPPED", expectedAt: new Date(NOW.getTime() - DAY / 2) }, NOW)).toBe(false);
    expect(isLate({ status: "RECEIVED", expectedAt }, NOW)).toBe(false);
    expect(isLate({ status: "DRAFT", expectedAt }, NOW)).toBe(false);
  });
});

describe("references", () => {
  it("numbers the orders of the Zurich day", () => {
    expect(referenceDay(new Date("2026-12-10T22:30:00Z"))).toBe("20261210");
    // 23:30 UTC on the 10th is already the 11th in Zurich.
    expect(referenceDay(new Date("2026-12-10T23:30:00Z"))).toBe("20261211");
    expect(nextReference([], NOW)).toBe("CF-20261210-01");
    expect(nextReference(["CF-20261210-01", "CF-20261210-02", "CF-20261209-07"], NOW)).toBe("CF-20261210-03");
    expect(nextReference(["CF-20261210-99", "CF-20261210-100"], NOW)).toBe("CF-20261210-101");
  });
});
