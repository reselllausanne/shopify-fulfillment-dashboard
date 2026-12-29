import { describe, expect, it, vi } from "vitest";

const cancelUnitSupply = vi.fn();
const setUnitSupply = vi.fn();
vi.mock("../book", () => ({ cancelUnitSupply, setUnitSupply }));
const { applyGoatOrders, goatEta, goatNumber, goatWord } = await import("../goatSync");

const unit = (id: string, supplierRef: string) => ({ id, supplierRef, orderRef: id, productName: "x", state: "BOUGHT", tracking: null, eta: null });
const order = (orderNumber: string, statusKey: string, awb: string | null = null) => ({ number: null as string | null, orderNumber, statusKey, statusTitle: null, awb, estimatedDeliveryDate: null, latestEstimatedDeliveryDate: null });

describe("applyGoatOrders", () => {
  it("sends a cancelled order back to buy and writes a parcel number", async () => {
    const db = { orderBookUnit: { findMany: async () => [unit("a", "111"), unit("b", "#222"), unit("c", "333")] } };
    const r = await applyGoatOrders(db as never, [order("GOAT-111", "canceled"), order("222", "shipped", "1Z999")]);
    expect(r.matched).toBe(2);
    expect(cancelUnitSupply).toHaveBeenCalledTimes(1);
    expect(setUnitSupply.mock.calls[0][1]).toMatchObject({ unitId: "b", source: "GOAT", tracking: "1Z999" });
  });
});

describe("GOAT statuses, as read in the account", () => {
  it("knows delivered, on the way, refunded and cancelled", () => {
    expect(goatWord("buyer_confirmed", "Completed")).toBe("DELIVERED");
    expect(goatWord("shipped_buyer", "Shipped to You")).toBe("SHIPPED");
    expect(goatWord("shipped_goat", "Shipped to GOAT")).toBeNull();
    expect(goatWord("goat_issue_resolved", "Refund Issued")).toBe("CANCELLED");
    expect(goatWord("goat_acquired", "Canceled")).toBe("CANCELLED");
  });

  it("finds the order by the number the buyer sees", async () => {
    cancelUnitSupply.mockClear();
    const db = { orderBookUnit: { findMany: async () => [unit("d", "242145835")] } };
    const r = await applyGoatOrders(db as never, [{ ...order("GOAT-665495251", "canceled_by_seller"), number: "242145835" }]);
    expect(r.matched).toBe(1);
    expect(cancelUnitSupply).toHaveBeenCalledTimes(1);
  });
});

describe("the channel's record of the purchase", () => {
  const db = (u: object) => ({ orderBookUnit: { findMany: async () => [u] } }) as never;

  it("is written for every purchase GOAT still lists, cancelled or not; its failure never stops the book", async () => {
    cancelUnitSupply.mockClear();
    const link = vi.fn(async () => { throw new Error("shop down"); });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await applyGoatOrders(db(unit("e", "GOAT-77")), [{ ...order("GOAT-1", "canceled_by_seller"), number: "77" }], new Date(), link);
    expect(link).toHaveBeenCalledTimes(1);
    expect(r.cancelled).toHaveLength(1);
    expect(cancelUnitSupply).toHaveBeenCalledTimes(1);
    quiet.mockRestore();
  });

  it("keeps the parcel number of a pair GOAT delivered, for the scan, without moving the pair", async () => {
    setUnitSupply.mockClear();
    cancelUnitSupply.mockClear();
    const link = vi.fn(async () => "créée");
    await applyGoatOrders(db({ ...unit("g", "99"), state: "ARRIVED" }), [{ ...order("GOAT-3", "buyer_confirmed", "1883895716"), number: "99" }], new Date(), link);
    expect(link).toHaveBeenCalledTimes(1);
    expect(setUnitSupply).not.toHaveBeenCalled();
    expect(cancelUnitSupply).not.toHaveBeenCalled();
  });

  it("gives an expected date, 15 days after the purchase, since GOAT gives none", async () => {
    setUnitSupply.mockClear();
    const purchasedAt = new Date("2026-12-17T12:00:00Z");
    await applyGoatOrders(db({ ...unit("f", "88"), purchasedAt }), [{ ...order("GOAT-2", "shipped_goat"), number: "88" }]);
    expect(setUnitSupply.mock.calls[0][1]).toMatchObject({ unitId: "f", eta: goatEta(purchasedAt) });
    expect(goatEta(purchasedAt).toISOString()).toBe("2027-01-01T12:00:00.000Z");
    expect([goatNumber("GOAT-88"), goatNumber("#88"), goatNumber("88")]).toEqual(["88", "88", "88"]);
  });
});
