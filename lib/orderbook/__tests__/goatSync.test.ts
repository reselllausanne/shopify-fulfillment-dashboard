import { describe, expect, it, vi } from "vitest";

const cancelUnitSupply = vi.fn();
const setUnitSupply = vi.fn();
vi.mock("../book", () => ({ cancelUnitSupply, setUnitSupply }));
const { applyGoatOrders } = await import("../goatSync");

const unit = (id: string, supplierRef: string) => ({ id, supplierRef, orderRef: id, productName: "x", state: "BOUGHT", tracking: null, eta: null });
const order = (orderNumber: string, statusKey: string, awb: string | null = null) => ({ orderNumber, statusKey, statusTitle: null, awb, estimatedDeliveryDate: null, latestEstimatedDeliveryDate: null });

describe("applyGoatOrders", () => {
  it("sends a cancelled order back to buy and writes a parcel number", async () => {
    const db = { orderBookUnit: { findMany: async () => [unit("a", "111"), unit("b", "#222"), unit("c", "333")] } };
    const r = await applyGoatOrders(db as never, [order("GOAT-111", "canceled"), order("222", "shipped", "1Z999")]);
    expect(r.matched).toBe(2);
    expect(cancelUnitSupply).toHaveBeenCalledTimes(1);
    expect(setUnitSupply.mock.calls[0][1]).toMatchObject({ unitId: "b", source: "GOAT", tracking: "1Z999" });
  });
});
