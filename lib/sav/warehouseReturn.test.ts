import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockReceive, mockOpenTask } = vi.hoisted(() => ({ mockReceive: vi.fn(), mockOpenTask: vi.fn() }));
vi.mock("@/shopify/returns/opsReturnFlow", () => ({ receiveShopifyReturnFromWarehouse: (...a: any[]) => mockReceive(...a) }));
vi.mock("@/lib/sav/tasks", () => ({ openReturnDecisionTask: (...a: any[]) => mockOpenTask(...a) }));

import { openWarehouseReturn } from "./warehouseReturn";

const input = {
  channel: "SHOPIFY",
  orderRef: "#7965",
  lineId: "123",
  details: { seenBy: "WAREHOUSE", returnKind: "CUSTOMER_RETURN", qcState: "PASSED", warehouseUnitId: "u1", labelCode: "WH-AAA", boxCondition: "GOOD", returnRef: " 99.00.123 ", note: "" },
  by: "operator",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockReceive.mockResolvedValue({ status: "unlocked", returnId: "r1", message: "ok" });
  mockOpenTask.mockResolvedValue({ id: "t1", title: "Retour reçu" });
});

describe("openWarehouseReturn", () => {
  it("checks the Shopify return file from the scan, then opens the SAV task", async () => {
    const res = await openWarehouseReturn(input);
    expect(mockReceive).toHaveBeenCalledWith({
      channel: "SHOPIFY",
      orderRef: "#7965",
      returnRef: "99.00.123",
      returnKind: "CUSTOMER_RETURN",
      qcState: "PASSED",
      unitId: "u1",
      labelCode: "WH-AAA",
      boxCondition: "GOOD",
      note: null,
      by: "operator",
    });
    expect(mockOpenTask).toHaveBeenCalledWith(input);
    expect(res).toEqual({ id: "t1", title: "Retour reçu", returnFile: { status: "unlocked", returnId: "r1", message: "ok" } });
  });

  it("the file being checked first, a task failure does not undo it (the hook turns the error into a message)", async () => {
    mockOpenTask.mockRejectedValue(new Error("Commande inconnue"));
    await expect(openWarehouseReturn(input)).rejects.toThrow("Commande inconnue");
    expect(mockReceive).toHaveBeenCalledTimes(1);
  });
});
