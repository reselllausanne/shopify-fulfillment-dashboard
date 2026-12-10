import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, mockShopifyGraphQL, mockRestock, mockApplyMatches, mockIntake } = vi.hoisted(() => ({
  prismaMock: {
    marketplaceReturn: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
  },
  mockShopifyGraphQL: vi.fn(),
  mockRestock: vi.fn(),
  mockApplyMatches: vi.fn(),
  mockIntake: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: (...a: any[]) => mockShopifyGraphQL(...a) }));
vi.mock("@/shopify/returns/restockOnReceipt", () => ({ restockShopifyReturnOnReceipt: (...a: any[]) => mockRestock(...a) }));
vi.mock("@/shopify/returns/applyReturnToOrderMatch", () => ({ applyShopifyReturnToOrderMatches: (...a: any[]) => mockApplyMatches(...a) }));
vi.mock("@/shopify/localStock/intakeFromReturnReceipt", () => ({ intakeLocalStockLotsFromReturnReceipt: (...a: any[]) => mockIntake(...a) }));

import { receiveShopifyReturnFromWarehouse, restockInspectedShopifyReturn, type WarehouseReturnReceiptInput } from "../opsReturnFlow";

const LINE = { id: "gid://shopify/ReturnLineItem/1", quantity: 1, sku: "SKU-1", unitAmount: 126 };

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "r1",
    platform: "shopify",
    externalReturnId: "gid://shopify/Return/9",
    externalOrderId: "#7965",
    returnLabelNumber: "99.00.123",
    quantity: 1,
    localStatus: "pending_receipt",
    rawJson: { lineItems: [LINE], return: { name: "#7965-R1" } },
    auditLogJson: [],
    createdAt: new Date("2026-12-01"),
    ...overrides,
  };
}

function scan(overrides: Partial<WarehouseReturnReceiptInput> = {}): WarehouseReturnReceiptInput {
  return {
    channel: "SHOPIFY",
    orderRef: "#7965",
    returnRef: null,
    returnKind: "CUSTOMER_RETURN",
    qcState: "PASSED",
    unitId: "u1",
    labelCode: "WH-AAA",
    boxCondition: "GOOD",
    note: null,
    by: "operator",
    ...overrides,
  };
}

const lastData = () => prismaMock.marketplaceReturn.updateMany.mock.calls.at(-1)![0].data;

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.marketplaceReturn.updateMany.mockResolvedValue({ count: 1 });
});

describe("receiveShopifyReturnFromWarehouse", () => {
  it("marks the return file checked: the SAV refund unlocks, nothing goes to Shopify, no stock moves", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([row()]);
    const res = await receiveShopifyReturnFromWarehouse(scan());
    expect(res).toMatchObject({ status: "unlocked", returnId: "r1" });
    const call = prismaMock.marketplaceReturn.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: "r1", platform: "shopify", localStatus: { in: ["pending_receipt", "failed"] } });
    expect(call.data).toMatchObject({ localStatus: "inspected", processStep: "awaiting_refund", failureMessage: null });
    expect(call.data.rawJson.opsInspection).toMatchObject({ condition: "ok", boxOk: true, restocked: true, stockBy: "warehouse", note: null });
    expect(call.data.rawJson.warehouseReceipts).toHaveLength(1);
    expect(call.data.rawJson.lineItems).toEqual([LINE]);
    expect(mockShopifyGraphQL).not.toHaveBeenCalled();
    expect(mockRestock).not.toHaveBeenCalled();
    expect(mockIntake).not.toHaveBeenCalled();
  });

  it("finds the file with or without # in the order number", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([row()]);
    await receiveShopifyReturnFromWarehouse(scan({ orderRef: "7965" }));
    expect(prismaMock.marketplaceReturn.findMany.mock.calls[0][0].where).toEqual({ platform: "shopify", externalOrderId: { in: ["7965", "#7965"] } });
  });

  it("a pair with a problem unlocks too, as « damaged » with the note (the refund then needs Théo's amount)", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([row()]);
    const res = await receiveShopifyReturnFromWarehouse(scan({ qcState: "QUARANTINE", note: "semelle tachée", boxCondition: "DAMAGED" }));
    expect(res.status).toBe("unlocked");
    expect(lastData().rawJson.opsInspection).toMatchObject({ condition: "damaged", note: "semelle tachée", restocked: false, boxOk: false });
  });

  it("a pair « à contrôler » keeps the refund blocked and writes nothing", async () => {
    const res = await receiveShopifyReturnFromWarehouse(scan({ qcState: "PENDING" }));
    expect(res.status).toBe("not_checked");
    expect(res.message).toMatch(/Suivi des retours/);
    expect(prismaMock.marketplaceReturn.findMany).not.toHaveBeenCalled();
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });

  it("is idempotent: the same pair scanned again changes nothing", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([
      row({ localStatus: "inspected", rawJson: { lineItems: [LINE], warehouseReceipts: [{ unitId: "u1" }] } }),
    ]);
    const res = await receiveShopifyReturnFromWarehouse(scan());
    expect(res.status).toBe("already");
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });

  it("leaves a file already checked by hand alone", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([row({ localStatus: "inspected" })]);
    const res = await receiveShopifyReturnFromWarehouse(scan());
    expect(res.status).toBe("already");
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });

  it("a return of two pairs opens at the second pair only", async () => {
    const two = { ...LINE, quantity: 2 };
    prismaMock.marketplaceReturn.findMany.mockResolvedValueOnce([row({ rawJson: { lineItems: [two] } })]);
    const first = await receiveShopifyReturnFromWarehouse(scan());
    expect(first.status).toBe("partial");
    expect(lastData().localStatus).toBeUndefined();
    const saved = lastData().rawJson;

    prismaMock.marketplaceReturn.findMany.mockResolvedValueOnce([row({ rawJson: saved })]);
    const second = await receiveShopifyReturnFromWarehouse(scan({ unitId: "u2" }));
    expect(second.status).toBe("unlocked");
    expect(lastData().localStatus).toBe("inspected");
    expect(lastData().rawJson.warehouseReceipts.map((r: any) => r.unitId)).toEqual(["u1", "u2"]);
  });

  it("several open returns on the order: the typed return number picks one, else the control stays manual", async () => {
    const files = [row(), row({ id: "r2", externalReturnId: "gid://shopify/Return/10", returnLabelNumber: "99.00.456", rawJson: { lineItems: [LINE] } })];
    prismaMock.marketplaceReturn.findMany.mockResolvedValue(files);
    expect((await receiveShopifyReturnFromWarehouse(scan())).status).toBe("ambiguous");
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();

    const picked = await receiveShopifyReturnFromWarehouse(scan({ returnRef: "99.00.456" }));
    expect(picked).toMatchObject({ status: "unlocked", returnId: "r2" });
  });

  it("no return file on the order: says so, writes nothing", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([]);
    const res = await receiveShopifyReturnFromWarehouse(scan());
    expect(res.status).toBe("none");
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });

  it("skips other channels and parcels that never reached the customer", async () => {
    expect((await receiveShopifyReturnFromWarehouse(scan({ channel: "GALAXUS" }))).status).toBe("skipped");
    expect((await receiveShopifyReturnFromWarehouse(scan({ returnKind: "SHIPMENT_CANCELLED" }))).status).toBe("skipped");
    expect(prismaMock.marketplaceReturn.findMany).not.toHaveBeenCalled();
  });

  it("never throws: a database failure comes back as a message", async () => {
    prismaMock.marketplaceReturn.findMany.mockRejectedValue(new Error("db down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await receiveShopifyReturnFromWarehouse(scan());
    spy.mockRestore();
    expect(res.status).toBe("error");
    expect(res.message).toMatch(/Suivi des retours/);
  });

  it("a file that changed state meanwhile is reported, not overwritten", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([row()]);
    prismaMock.marketplaceReturn.updateMany.mockResolvedValue({ count: 0 });
    expect((await receiveShopifyReturnFromWarehouse(scan())).status).toBe("error");
  });
});

describe("restockInspectedShopifyReturn after a warehouse check", () => {
  it("refuses: the pair is in the warehouse stock, a Shopify restock would count it twice", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(
      row({ localStatus: "inspected", rawJson: { lineItems: [LINE], opsInspection: { condition: "damaged", restocked: false, stockBy: "warehouse" } } })
    );
    await expect(restockInspectedShopifyReturn({ id: "r1", by: "SAV" })).rejects.toThrow(/entrepôt/);
    expect(mockRestock).not.toHaveBeenCalled();
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });
});
