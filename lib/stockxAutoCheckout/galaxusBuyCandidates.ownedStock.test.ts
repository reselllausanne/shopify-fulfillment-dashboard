import { beforeEach, describe, expect, it, vi } from "vitest";

const ownedGtins = new Set<string>();

vi.mock("@/app/lib/prisma", () => {
  const reached = async () => {
    throw new Error("prisma must not be reached when own stock blocks the buy");
  };
  const model = { findFirst: reached, findMany: reached, findUnique: reached, count: reached };
  return {
    prisma: new Proxy(
      {},
      { get: () => model }
    ),
  };
});

vi.mock("@/lib/stockxBuyer/ownedStock", () => ({
  loadOwnedStockIndex: vi.fn(async () => ({ gtins: ownedGtins, skus: new Set<string>() })),
  ownedStockBlocks: (
    index: { gtins: Set<string> },
    line: { gtin?: string | null }
  ) => Boolean(line.gtin && index.gtins.has(String(line.gtin).replace(/^0+/, ""))),
}));

import {
  LOCAL_STOCK_REASON,
  resolveGalaxusStxBuyCandidate,
} from "@/lib/stockxAutoCheckout/galaxusBuyCandidates";

const order = { id: "o1", galaxusOrderId: "211000001", orderDate: new Date("2026-12-10") };
const stxLine = {
  id: "l1",
  lineNumber: 1,
  gtin: "4580760525839",
  providerKey: "STX_4580760525839",
  supplierPid: "STX_4580760525839",
  supplierSku: "stx_4580760525839",
  supplierVariantId: "stx_4580760525839",
  productName: "Nike Air Max 90 (42)",
  quantity: 1,
  lineNetAmount: "150.00",
};

describe("resolveGalaxusStxBuyCandidate own-stock guard", () => {
  beforeEach(() => ownedGtins.clear());

  it("refuses to buy a pair we already hold", async () => {
    ownedGtins.add("4580760525839");
    const r = await resolveGalaxusStxBuyCandidate({ order, line: stxLine });
    expect(r).toEqual({ ok: false, reason: LOCAL_STOCK_REASON });
  });

  it("an operator-forced slug bypasses the own-stock guard", async () => {
    ownedGtins.add("4580760525839");
    await expect(
      resolveGalaxusStxBuyCandidate({ order, line: stxLine, slug: "nike-dunk-low" })
    ).rejects.toThrow(/prisma must not be reached/);
  });

  it("a line-override bypasses never-buy (UGG stock-managed) and own stock", async () => {
    const ugg = { ...stxLine, gtin: "197634810614", providerKey: "STX_197634810614", productName: "Ugg Lo Lowmel (38)" };
    ownedGtins.add("197634810614");
    expect(await resolveGalaxusStxBuyCandidate({ order, line: ugg })).toEqual({ ok: false, reason: "never_buy_stockx" });
    await expect(resolveGalaxusStxBuyCandidate({ order, line: ugg, forced: true })).rejects.toThrow(
      /prisma must not be reached/
    );
  });

  it("keeps resolving when nothing is in own stock", async () => {
    await expect(resolveGalaxusStxBuyCandidate({ order, line: stxLine })).rejects.toThrow(
      /prisma must not be reached/
    );
  });
});
