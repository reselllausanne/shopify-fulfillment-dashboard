import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchRecent } = vi.hoisted(() => ({ fetchRecent: vi.fn() }));
vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/galaxus/stx/stockxClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/galaxus/stx/stockxClient")>();
  return { ...actual, fetchRecentStockxBuyingOrders: fetchRecent };
});

import { normalizeOrderNumberKey } from "@/galaxus/stx/stockxClient";
import { buildBuyingIndex } from "./galaxusAwbBackfill";

describe("Galaxus AWB backfill: buying index read once per pass", () => {
  beforeEach(() => fetchRecent.mockReset());

  it("indexes every order number of both lists by its normalized key, first hit wins", async () => {
    fetchRecent
      .mockResolvedValueOnce([
        { orderNumber: "#03-ABC123", chainId: "c1", orderId: "o1" },
        { orderNumber: "03-NOCHAIN", chainId: null, orderId: "o2" },
      ])
      .mockResolvedValueOnce([
        { orderNumber: "03-abc123", chainId: "c9", orderId: "o9" },
        { orderNumber: "03-HIST", chainId: "c3", orderId: "o3" },
      ]);
    const index = await buildBuyingIndex("tok");
    expect(fetchRecent).toHaveBeenCalledTimes(2);
    expect(fetchRecent.mock.calls[0][1]).toMatchObject({ state: null });
    expect(fetchRecent.mock.calls[1][1]).toMatchObject({ state: "HISTORICAL" });
    expect(index.get(normalizeOrderNumberKey("03-abc123"))).toEqual({ chainId: "c1", orderId: "o1" });
    expect([...index.values()].some((v) => v.orderId === "o2")).toBe(false);
    expect([...index.values()].some((v) => v.orderId === "o3")).toBe(true);
  });

  it("a failing list leaves the other one usable", async () => {
    fetchRecent.mockRejectedValueOnce(new Error("WAF")).mockResolvedValueOnce([{ orderNumber: "03-X", chainId: "c", orderId: "o" }]);
    const index = await buildBuyingIndex("tok");
    expect(index.size).toBe(1);
  });
});
