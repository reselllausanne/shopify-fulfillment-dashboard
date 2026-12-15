import { describe, expect, it, vi } from "vitest";

const cancelUnitSupply = vi.fn();
const setUnitSupply = vi.fn();
vi.mock("../book", () => ({ cancelUnitSupply, setUnitSupply }));
const { applyGoatOrders, goatWord } = await import("../goatSync");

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
