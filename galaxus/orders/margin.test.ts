import { describe, expect, it } from "vitest";
import { galaxusLineNetRevenueChf, galaxusUnitNetRevenueChf } from "@/galaxus/orders/margin";

describe("galaxusUnitNetRevenueChf", () => {
  it("12 pieces at 192.43: one piece is worth 192.43, not 2309.16", () => {
    const line = { quantity: 12, unitNetPrice: "192.43", lineNetAmount: "2309.16" };
    expect(galaxusUnitNetRevenueChf(line)).toBe(192.43);
    expect(galaxusLineNetRevenueChf(line)).toBe(2309.16);
  });
  it("without a unit price, divides the line total by the quantity", () => {
    expect(galaxusUnitNetRevenueChf({ quantity: 8, lineNetAmount: "1388.16" })).toBe(173.52);
    expect(galaxusUnitNetRevenueChf({ quantity: 2, unitNetPrice: "0", priceLineAmount: 100 })).toBe(50);
  });
  it("one piece or no quantity: the line total", () => {
    expect(galaxusUnitNetRevenueChf({ quantity: 1, lineNetAmount: "150.00" })).toBe(150);
    expect(galaxusUnitNetRevenueChf({ lineNetAmount: "150.00" })).toBe(150);
  });
  it("no amount: null", () => {
    expect(galaxusUnitNetRevenueChf({ quantity: 3 })).toBeNull();
  });
});
