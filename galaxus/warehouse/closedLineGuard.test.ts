import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/app/lib/prisma", () => ({ prisma: { galaxusOrder: { findUnique } } }));

import { NO_OPEN_LINE_SHIP_MESSAGE, createManualShipmentsForOrder, createShipmentsForOrder } from "./shipments";

/** A line Galaxus closed (CANR accepted, EOLN, portal) must never reach a parcel, a label or a DELR. */
describe("closed lines never ship", () => {
  beforeEach(() => findUnique.mockReset());

  it("loads the order with its open lines only", async () => {
    findUnique.mockResolvedValue({ id: "o1", galaxusOrderId: "214000001", cancelledAt: null, lines: [] });
    await createShipmentsForOrder({ orderId: "o1" } as never);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: "o1" }, include: { lines: { where: { closedAt: null } } } });
  });

  it("an order whose every line is closed has nothing to ship, automatic or manual", async () => {
    findUnique.mockResolvedValue({ id: "o1", galaxusOrderId: "214000001", cancelledAt: null, lines: [] });
    expect(await createShipmentsForOrder({ orderId: "o1" } as never)).toEqual({ status: "error", shipments: [], message: NO_OPEN_LINE_SHIP_MESSAGE });
    expect(await createManualShipmentsForOrder({ orderId: "o1", parcels: [] } as never)).toEqual({ status: "error", shipments: [], message: NO_OPEN_LINE_SHIP_MESSAGE });
  });
});
