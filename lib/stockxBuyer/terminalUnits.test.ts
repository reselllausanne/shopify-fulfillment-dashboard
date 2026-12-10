import { beforeEach, describe, expect, it, vi } from "vitest";

const { updateMany } = vi.hoisted(() => ({ updateMany: vi.fn() }));
vi.mock("@/app/lib/prisma", () => ({ prisma: { stxPurchaseUnit: { updateMany } } }));

import {
  aliveUnitsOfBuysWhere,
  closeStxUnitsForTerminalBuys,
  closeStxUnitsQuiet,
  terminalUnitReason,
} from "@/lib/stockxBuyer/terminalUnits";

describe("closing StxPurchaseUnit when the StockX buy is terminal", () => {
  beforeEach(() => {
    updateMany.mockReset();
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("closes only alive units of that buy: by order id and by order number", async () => {
    const n = await closeStxUnitsForTerminalBuys({
      status: "CANCELLED",
      stockxOrderNumbers: ["03-abc123", " 03-abc123 "],
      stockxOrderIds: ["uuid-1", null, ""],
    });
    expect(n).toBe(1);
    expect(updateMany).toHaveBeenCalledTimes(1);
    const arg = updateMany.mock.calls[0][0];
    expect(arg.where.cancelledAt).toBeNull();
    expect(arg.where.OR).toEqual([
      { stockxOrderId: { in: ["uuid-1"] } },
      { stockxOrderNumber: { in: ["03-abc123", "03-ABC123"] } },
    ]);
    expect(arg.data.cancelledAt).toBeInstanceOf(Date);
    expect(arg.data.cancelledReason).toBe("stockx_cancelled");
  });

  it("spellings such as canceled_by_seller and Refund Issued close the unit", async () => {
    await closeStxUnitsForTerminalBuys({ status: "canceled_by_seller", stockxOrderNumbers: ["03-X"] });
    await closeStxUnitsForTerminalBuys({ status: "Refund Issued", stockxOrderNumbers: ["03-Y"] });
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[1][0].data.cancelledReason).toBe("stockx_refund_issued");
  });

  it("does nothing for a live status, a blank status or an empty buy list", async () => {
    expect(await closeStxUnitsForTerminalBuys({ status: "SHIPPED", stockxOrderNumbers: ["03-X"] })).toBe(0);
    expect(await closeStxUnitsForTerminalBuys({ status: null, stockxOrderNumbers: ["03-X"] })).toBe(0);
    expect(await closeStxUnitsForTerminalBuys({ status: "REFUNDED", stockxOrderNumbers: [" ", null] })).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("quiet variant never blocks the status write that triggered it; strict variant throws", async () => {
    updateMany.mockRejectedValue(new Error("db down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await closeStxUnitsQuiet({ status: "CANCELLED", stockxOrderNumbers: ["03-X"] })).toBe(0);
    expect(warn).toHaveBeenCalled();
    await expect(closeStxUnitsForTerminalBuys({ status: "CANCELLED", stockxOrderNumbers: ["03-X"] })).rejects.toThrow("db down");
    warn.mockRestore();
  });

  it("where / reason helpers", () => {
    expect(aliveUnitsOfBuysWhere({})).toBeNull();
    expect(terminalUnitReason("Refund Issued")).toBe("stockx_refund_issued");
  });
});
