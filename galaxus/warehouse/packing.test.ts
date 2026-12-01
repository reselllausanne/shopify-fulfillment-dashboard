import { describe, expect, it } from "vitest";
import { packOrderLines } from "./packing";
import type { GalaxusOrderLine } from "@prisma/client";

function line(quantity: number): GalaxusOrderLine {
  return { id: `l${quantity}`, lineNumber: 1, quantity } as GalaxusOrderLine;
}

describe("packOrderLines", () => {
  it("does not invent a parcel for a cancelled line with quantity 0", () => {
    expect(packOrderLines([line(0), line(2)])).toEqual([
      { items: [{ line: line(2), quantity: 2 }], totalQuantity: 2 },
    ]);
  });
});
