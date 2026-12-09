import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    supplierVariant: {
      findMany: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
  },
}));

vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn() }));

vi.mock("@/galaxus/kickdb/reingestStored", () => ({
  reingestStoredStxProductForSupplierVariant: vi.fn().mockResolvedValue({
    ok: true,
    kickdbProductId: "p",
    touched: 1,
    stockZeroed: 0,
  }),
}));

import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { reingestStoredStxProductForSupplierVariant } from "@/galaxus/kickdb/reingestStored";
import {
  buildMoneyKickzZeroBatches,
  listMoneyKickzLevels,
  loadJmoneyLocks,
  releaseJmoneyLocks,
  summarizeMoneyKickzLevels,
  zeroMoneyKickzLevels,
  type JmoneyLockRow,
  type MoneyKickzLevel,
} from "@/shopify/inventory/jmoneyStop";
import { JMONEY_STOP_RELEASE_NOTE } from "@/shopify/inventory/staleLiquidationLocks";

const findMany = prisma.supplierVariant.findMany as unknown as ReturnType<typeof vi.fn>;
const update = prisma.supplierVariant.update as unknown as ReturnType<typeof vi.fn>;
const gql = shopifyGraphQL as unknown as ReturnType<typeof vi.fn>;
const reingest = reingestStoredStxProductForSupplierVariant as unknown as ReturnType<typeof vi.fn>;

function lock(overrides: Partial<JmoneyLockRow> = {}): JmoneyLockRow {
  return {
    id: "sv-1",
    supplierVariantId: "stx_a",
    gtin: "123",
    manualNote: "jmoney-kicks:price-lock",
    manualPrice: 99,
    manualStock: null,
    stock: 8,
    lastSyncAt: new Date(),
    ...overrides,
  };
}

function level(available: number, i = 0): MoneyKickzLevel {
  return { inventoryItemId: `gid://shopify/InventoryItem/${i}`, available, sku: null, barcode: null };
}

beforeEach(() => vi.clearAllMocks());

describe("loadJmoneyLocks", () => {
  it("keeps only jmoney notes (incl. `;` variant), never gld / delist", async () => {
    findMany.mockResolvedValueOnce([
      lock({ id: "a", manualNote: "jmoney-kicks:price-lock" }),
      lock({ id: "b", manualNote: "jmoney-kicks:price-lock;" }),
      lock({ id: "c", manualNote: "gld-source" }),
      lock({ id: "d", manualNote: "galaxus-delist:2026-11-02" }),
    ]);
    const rows = await loadJmoneyLocks();
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("releaseJmoneyLocks", () => {
  it("dry-run writes nothing", async () => {
    const res = await releaseJmoneyLocks([lock()], { dryRun: true });
    expect(res.released).toBe(0);
    expect(res.gtins).toEqual(["123"]);
    expect(update).not.toHaveBeenCalled();
    expect(reingest).not.toHaveBeenCalled();
  });

  it("live: clears the lock and restores StockX values", async () => {
    const res = await releaseJmoneyLocks([lock()], { dryRun: false });
    expect(res.released).toBe(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "sv-1" },
      data: expect.objectContaining({
        manualLock: false,
        manualPrice: null,
        manualStock: null,
        manualNote: JMONEY_STOP_RELEASE_NOTE,
      }),
    });
    expect(reingest).toHaveBeenCalledWith("stx_a");
  });
});

describe("Money Kickz levels", () => {
  it("paginates the location levels", async () => {
    gql
      .mockResolvedValueOnce({
        data: {
          location: {
            id: "loc",
            name: "Money Kickz Supplier",
            inventoryLevels: {
              pageInfo: { hasNextPage: true, endCursor: "c1" },
              nodes: [{ quantities: [{ name: "available", quantity: 3 }], item: { id: "i1", sku: "s", variant: { barcode: "b" } } }],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          location: {
            id: "loc",
            name: "Money Kickz Supplier",
            inventoryLevels: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ quantities: [{ name: "available", quantity: 0 }], item: { id: "i2", sku: null, variant: null } }],
            },
          },
        },
      });
    const res = await listMoneyKickzLevels("loc");
    expect(res.levels.map((l) => l.available)).toEqual([3, 0]);
    expect(gql.mock.calls[1][1]).toEqual({ loc: "loc", after: "c1" });
    expect(summarizeMoneyKickzLevels(res.levels)).toEqual({ levels: 2, stockedLevels: 1, units: 3, negativeLevels: 0 });
  });

  it("batches non-zero levels by 250", () => {
    const levels = [...Array.from({ length: 260 }, (_, i) => level(1, i)), level(0, 999)];
    const batches = buildMoneyKickzZeroBatches(levels);
    expect(batches.map((b) => b.length)).toEqual([250, 10]);
  });

  it("zeroes with compare-and-set and reports failed batches", async () => {
    gql
      .mockResolvedValueOnce({ data: { inventorySetQuantities: { userErrors: [] } } })
      .mockResolvedValueOnce({ data: { inventorySetQuantities: { userErrors: [{ message: "stale" }] } } });
    const res = await zeroMoneyKickzLevels([[level(2, 1)], [level(5, 2)]], { locationId: "loc", pauseMs: 0 });
    expect(res).toEqual({ zeroed: 1, failed: [{ batch: 1, error: "stale" }] });
    const input = gql.mock.calls[0][1].input;
    expect(input.quantities[0]).toEqual({
      inventoryItemId: "gid://shopify/InventoryItem/1",
      locationId: "loc",
      quantity: 0,
      changeFromQuantity: 2,
    });
  });
});
