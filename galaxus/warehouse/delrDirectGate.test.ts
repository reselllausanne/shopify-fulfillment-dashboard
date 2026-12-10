import { describe, expect, it } from "vitest";
import { directDelrWaitsForStockxLink } from "./delrDirectGate";

describe("direct-delivery DELR: when the StockX link is still needed", () => {
  const base = { isDirect: true, force: false, allowDelrByMatch: false };

  it("a parcel the warehouse shipped itself goes out, link or no link (orders 211034545 / 212077487)", () => {
    expect(directDelrWaitsForStockxLink({ ...base, trackingNumber: "996015781700010312" })).toBe(false);
  });

  it("without any parcel number, the StockX order is the only source of one: wait", () => {
    expect(directDelrWaitsForStockxLink({ ...base, trackingNumber: null })).toBe(true);
    expect(directDelrWaitsForStockxLink({ ...base, trackingNumber: "   " })).toBe(true);
  });

  it("a matched StockX order or force never waits", () => {
    expect(directDelrWaitsForStockxLink({ ...base, allowDelrByMatch: true, trackingNumber: null })).toBe(false);
    expect(directDelrWaitsForStockxLink({ ...base, force: true, trackingNumber: null })).toBe(false);
  });

  it("warehouse deliveries are not this gate's business", () => {
    expect(directDelrWaitsForStockxLink({ ...base, isDirect: false, trackingNumber: null })).toBe(false);
  });
});
