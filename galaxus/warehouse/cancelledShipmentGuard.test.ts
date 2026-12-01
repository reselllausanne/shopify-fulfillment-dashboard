import { describe, expect, it } from "vitest";
import { shipmentBlockedByCancelledOrder } from "./cancelledShipmentGuard";

describe("shipmentBlockedByCancelledOrder", () => {
  it("blocks when any order is cancelled", () => {
    expect(shipmentBlockedByCancelledOrder([{ cancelledAt: null }, { cancelledAt: new Date() }])).toBe(true);
    expect(shipmentBlockedByCancelledOrder([{ cancelledAt: "2026-12-01T10:34:00.000Z" }])).toBe(true);
  });

  it("allows live orders", () => {
    expect(shipmentBlockedByCancelledOrder([{ cancelledAt: null }, undefined])).toBe(false);
  });
});
