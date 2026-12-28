import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { standInsAllowed } from "@/galaxus/jobs/physicalStockRecovery";
import { isStandIn } from "@/galaxus/supplier/standIn";

describe("telling our copies from the partner's offers", () => {
  it("a price with centimes under a `ner:` id is ours (101.95 / 1.081), a whole price is NER's own", () => {
    expect(isStandIn({ supplierVariantId: "ner:DO6485-600-37.5-37.5", price: "94.31" })).toBe(true);
    expect(isStandIn({ supplierVariantId: "ner:BQ6472-202-37.5-37.5", price: 157 })).toBe(false);
    expect(isStandIn({ supplierVariantId: "stx_1", price: 94.31 })).toBe(false);
    expect(isStandIn({ supplierVariantId: null, price: 94.31 })).toBe(false);
  });
});

describe("stand-in rows made from the shop's stock", () => {
  it("none once the warehouse is the only source of pairs on hand", () => {
    expect(standInsAllowed({ WAREHOUSE_GALAXUS_MIRROR: "live", WAREHOUSE_SHIP_LIVE: "1" })).toBe(false);
  });

  it("as before when the warehouse does not feed Galaxus, or is only laid over the shop's copy", () => {
    expect(standInsAllowed({})).toBe(true);
    expect(standInsAllowed({ WAREHOUSE_GALAXUS_MIRROR: "shadow", WAREHOUSE_SHIP_LIVE: "1" })).toBe(true);
    expect(standInsAllowed({ WAREHOUSE_GALAXUS_MIRROR: "live", WAREHOUSE_SHIP_LIVE: "1", WAREHOUSE_GALAXUS_MIRROR_COMBINE: "max" })).toBe(true);
  });
});
