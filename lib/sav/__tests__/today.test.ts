import { describe, expect, it } from "vitest";
import { LATE_SUPPLY_AFTER_DAYS, NOT_BOUGHT_AFTER_DAYS, lateOf, sortLate, type LateUnit } from "../today";

const now = new Date("2026-12-10T09:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
const base = { orderedAt: daysAgo(20), eta: null, purchasedAt: null, supplierName: null, tracking: null };

describe("why the customer waits", () => {
  it("names a promise that passed, with the days of delay", () => {
    const r = lateOf({ ...base, state: "IN_TRANSIT", eta: daysAgo(3), purchasedAt: daysAgo(5), supplierName: "STOCKX", tracking: "1Z" }, now);
    expect(r?.kind).toBe("ETA_PASSED");
    expect(r?.daysLate).toBe(3);
    expect(r?.text).toContain("pas arrivée");
  });

  it("does not call a promise late on its own day", () => {
    expect(lateOf({ ...base, state: "IN_TRANSIT", eta: new Date(now.getTime() - 3_600_000), purchasedAt: daysAgo(2) }, now)).toBeNull();
  });

  it(`names a purchase not here after ${LATE_SUPPLY_AFTER_DAYS} days, from the purchase date`, () => {
    expect(lateOf({ ...base, state: "BOUGHT", purchasedAt: daysAgo(LATE_SUPPLY_AFTER_DAYS) }, now)).toBeNull();
    const r = lateOf({ ...base, state: "BOUGHT", purchasedAt: daysAgo(LATE_SUPPLY_AFTER_DAYS + 4), supplierName: "STOCKX" }, now);
    expect(r).toMatchObject({ kind: "NO_ARRIVAL", daysLate: 4 });
    expect(r?.text).toContain("sans numéro de colis");
  });

  it(`names a pair nobody bought after ${NOT_BOUGHT_AFTER_DAYS} days`, () => {
    expect(lateOf({ ...base, state: "ORDERED", orderedAt: daysAgo(NOT_BOUGHT_AFTER_DAYS) }, now)).toBeNull();
    expect(lateOf({ ...base, state: "ORDERED", orderedAt: daysAgo(NOT_BOUGHT_AFTER_DAYS + 2) }, now)).toMatchObject({ kind: "NOT_BOUGHT", daysLate: 2 });
  });

  it("leaves alone what is on time, in stock, or already gone", () => {
    expect(lateOf({ ...base, state: "BOUGHT", purchasedAt: daysAgo(2) }, now)).toBeNull();
    expect(lateOf({ ...base, state: "IN_STOCK" }, now)).toBeNull();
    expect(lateOf({ ...base, state: "HANDED_OVER", eta: daysAgo(9) }, now)).toBeNull();
    expect(lateOf({ ...base, state: "DELIVERED" }, now)).toBeNull();
  });
});

describe("the order of the list", () => {
  const unit = (id: string, daysLate: number, express = false, orderedAt = "2026-12-01T00:00:00.000Z"): LateUnit =>
    ({ id, daysLate, express, orderedAt }) as unknown as LateUnit;

  it("puts the longest wait first, express before the rest at equal wait", () => {
    expect(sortLate([unit("a", 1), unit("b", 5), unit("c", 5, true), unit("d", 2)]).map((u) => u.id)).toEqual(["c", "b", "d", "a"]);
  });
});
