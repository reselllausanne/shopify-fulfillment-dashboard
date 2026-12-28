import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { standInsAllowed } from "@/galaxus/jobs/physicalStockRecovery";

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
