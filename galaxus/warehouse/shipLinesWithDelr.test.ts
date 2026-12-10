import { beforeEach, describe, expect, it, vi } from "vitest";

const { orderFindUnique, itemFindMany, shipmentFindUnique, shipmentUpdateMany, lineUpdate, lineUpdateMany, createComposite, requestLabel, applyLabel, uploadDelr } = vi.hoisted(() => ({
  orderFindUnique: vi.fn(),
  itemFindMany: vi.fn(),
  shipmentFindUnique: vi.fn(),
  shipmentUpdateMany: vi.fn(),
  lineUpdate: vi.fn(),
  lineUpdateMany: vi.fn(),
  createComposite: vi.fn(),
  requestLabel: vi.fn(),
  applyLabel: vi.fn(),
  uploadDelr: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusOrder: { findUnique: orderFindUnique },
    shipmentItem: { findMany: itemFindMany },
    shipment: { findUnique: shipmentFindUnique, updateMany: shipmentUpdateMany },
    galaxusOrderLine: { update: lineUpdate, updateMany: lineUpdateMany },
  },
}));
vi.mock("@/galaxus/warehouse/shipments", () => ({ createCompositeWarehouseShipment: createComposite }));
vi.mock("@/galaxus/directDelivery/swissPostLabelFlow", () => ({
  requestSwissPostLabelForOrderWithTrackingHint: requestLabel,
  applySuccessfulSwissPostLabelToShipment: applyLabel,
}));
vi.mock("@/galaxus/warehouse/delr", () => ({ uploadDelrForShipment: uploadDelr }));

import { planShipItems, shipWarehouseLinesWithDelr, uploadedQtyForLine } from "./shipLinesWithDelr";

const line = { id: "l1", quantity: 3, supplierPid: "STX_1", gtin: "g1" };
const uploaded = (q: number) => ({
  orderId: "o1",
  supplierPid: "STX_1",
  gtin14: "g1",
  quantity: q,
  shipment: { delrSentAt: new Date(), delrStatus: "UPLOADED" },
});
const pending = (q: number) => ({
  orderId: "o1",
  supplierPid: "STX_1",
  gtin14: "g1",
  quantity: q,
  shipment: { delrSentAt: null, delrStatus: "PENDING" },
});

describe("planShipItems", () => {
  it("counts only UPLOADED cover", () => {
    expect(uploadedQtyForLine(line, "o1", [uploaded(1), pending(2)])).toBe(1);
  });
  it("ships remaining qty only", () => {
    expect(planShipItems([line], "o1", [uploaded(2)])).toEqual([{ lineId: "l1", sourceOrderId: "o1", quantity: 1 }]);
  });
  it("drops fully covered lines", () => {
    expect(planShipItems([line], "o1", [uploaded(3)])).toEqual([]);
  });
});

describe("shipWarehouseLinesWithDelr", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orderFindUnique.mockResolvedValue({
      id: "o1",
      galaxusOrderId: "G1",
      deliveryType: "warehouse_delivery",
      cancelledAt: null,
      lines: [line],
    });
    itemFindMany.mockResolvedValue([]);
    shipmentUpdateMany.mockResolvedValue({ count: 1 });
    createComposite.mockResolvedValue({ status: "created", shipments: [{ id: "s1" }] });
    shipmentFindUnique.mockResolvedValue({ id: "s1", order: { galaxusOrderId: "G1" }, trackingNumber: null });
    requestLabel.mockResolvedValue({ ok: true, data: {} });
  });

  it("never writes warehouseMarkedShippedAt itself", async () => {
    applyLabel.mockResolvedValue({ delr: { status: "uploaded" }, trackingNumber: "T1", url: "/u" });
    const r = await shipWarehouseLinesWithDelr({ orderDbId: "o1", lineIds: ["l1"], actor: { type: "staff" } });
    expect(r.ok).toBe(true);
    expect(createComposite).toHaveBeenCalledWith(
      expect.objectContaining({ items: [{ lineId: "l1", sourceOrderId: "o1", quantity: 3 }] })
    );
    expect(lineUpdate).not.toHaveBeenCalled();
    expect(lineUpdateMany).not.toHaveBeenCalled();
  });

  it("DELR error keeps shipment visible, not ok", async () => {
    applyLabel.mockResolvedValue({ delr: { status: "error", message: "SFTP down" }, trackingNumber: "T1" });
    const r = await shipWarehouseLinesWithDelr({ orderDbId: "o1", lineIds: ["l1"], actor: { type: "staff" } });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("error");
    expect(r.shipmentId).toBe("s1");
  });

  it("DELR throw marks shipment ERROR for retry", async () => {
    applyLabel.mockRejectedValue(new Error("boom"));
    const r = await shipWarehouseLinesWithDelr({ orderDbId: "o1", lineIds: ["l1"], actor: { type: "staff" } });
    expect(r.ok).toBe(false);
    expect(shipmentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ delrStatus: "ERROR" }) })
    );
  });

  it("refuses when already covered by UPLOADED DELR", async () => {
    itemFindMany.mockResolvedValue([uploaded(3)]);
    const r = await shipWarehouseLinesWithDelr({ orderDbId: "o1", lineIds: ["l1"], actor: { type: "staff" } });
    expect(r.httpStatus).toBe(409);
    expect(createComposite).not.toHaveBeenCalled();
  });

  it("partner needs tracking + carrier", async () => {
    const r = await shipWarehouseLinesWithDelr({
      orderDbId: "o1",
      lineIds: ["l1"],
      actor: { type: "partner", partnerId: "p", partnerKey: "K" },
    });
    expect(r.httpStatus).toBe(400);
    expect(createComposite).not.toHaveBeenCalled();
  });

  it("partner path uploads DELR with partner actor", async () => {
    uploadDelr.mockResolvedValue({ shipmentId: "s1", status: "uploaded" });
    const actor = { type: "partner" as const, partnerId: "p", partnerKey: "K" };
    const r = await shipWarehouseLinesWithDelr({
      orderDbId: "o1",
      lineIds: ["l1"],
      actor,
      trackingNumber: "TRK",
      carrierFinal: "DHL",
    });
    expect(r.ok).toBe(true);
    expect(requestLabel).not.toHaveBeenCalled();
    expect(uploadDelr).toHaveBeenCalledWith("s1", { actor });
    expect(createComposite).toHaveBeenCalledWith(
      expect.objectContaining({ skipUnitScans: true, trackingNumbers: ["TRK"], carrierFinal: "DHL" })
    );
  });

  it("refuses direct delivery orders", async () => {
    orderFindUnique.mockResolvedValue({ id: "o1", deliveryType: "direct_delivery", lines: [line] });
    const r = await shipWarehouseLinesWithDelr({ orderDbId: "o1", lineIds: ["l1"], actor: { type: "staff" } });
    expect(r.httpStatus).toBe(400);
  });
});
