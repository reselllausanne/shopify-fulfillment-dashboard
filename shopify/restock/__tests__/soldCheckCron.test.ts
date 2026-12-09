import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    supplierVariant: { update: vi.fn().mockResolvedValue({}) },
    channelListingState: { findMany: vi.fn() },
  },
}));

vi.mock("@/shopify/restock/shopifyRestockInventory", () => ({
  getInventoryAvailableAtLocation: vi.fn(),
  isRestockDryRun: vi.fn().mockReturnValue(false),
  resolveBussignyLocationId: vi.fn().mockResolvedValue({ locationId: "gid://shopify/Location/1" }),
}));

vi.mock("@/shopify/restock/channelListingState", () => ({
  upsertShopifyListingState: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/shopify/restock/createProductFullFlow", () => ({
  createProductFullFlow: vi.fn().mockResolvedValue({ ok: true }),
  unlockShopifyPriceByBarcode: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/inventory/marketplaceStockSync", () => ({
  pushMarketplaceStockForProviderKeys: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/shopify/inventory/convergence", () => ({
  convergeVariant: vi.fn().mockResolvedValue({ warnings: [] }),
}));

vi.mock("@/shopify/inventory/staleLiquidationLocks", () => ({
  releaseManualLockAfterSoldOut: vi.fn(),
}));

import { prisma } from "@/app/lib/prisma";
import { getInventoryAvailableAtLocation } from "@/shopify/restock/shopifyRestockInventory";
import { pushMarketplaceStockForProviderKeys } from "@/inventory/marketplaceStockSync";
import { releaseManualLockAfterSoldOut } from "@/shopify/inventory/staleLiquidationLocks";
import { runShopifySoldCheck } from "@/shopify/restock/soldCheckCron";

const update = prisma.supplierVariant.update as unknown as ReturnType<typeof vi.fn>;
const findListings = (prisma as any).channelListingState.findMany as ReturnType<typeof vi.fn>;
const available = getInventoryAvailableAtLocation as unknown as ReturnType<typeof vi.fn>;
const release = releaseManualLockAfterSoldOut as unknown as ReturnType<typeof vi.fn>;
const pushStock = pushMarketplaceStockForProviderKeys as unknown as ReturnType<typeof vi.fn>;

const LISTING = {
  providerKey: "STX_4570158749077",
  supplierVariantId: "stx_abc",
  gtin: "4570158749077",
  externalVariantId: "gid://shopify/ProductVariant/1",
  externalProductId: "gid://shopify/Product/1",
  externalInventoryItemId: "gid://shopify/InventoryItem/1",
};

describe("runShopifySoldCheck — manual lock on sold-out", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findListings.mockResolvedValue([LISTING]);
    available.mockResolvedValue(0);
  });

  it("lifts the lock instead of freezing manualStock=0 under the manual price", async () => {
    release.mockResolvedValueOnce({ released: true, restored: true });
    const res = await runShopifySoldCheck({ dryRun: false });
    expect(res.items[0].status).toBe("sold-processed");
    expect(release).toHaveBeenCalledWith("stx_abc");
    expect(update).not.toHaveBeenCalled();
    // Marketplace push runs after the release so channels get the automatic values.
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(pushStock.mock.invocationCallOrder[0]);
  });

  it("partner lock: kept, stock zeroed as before", async () => {
    release.mockResolvedValueOnce({ released: false, reason: "protected" });
    const res = await runShopifySoldCheck({ dryRun: false });
    expect(update).toHaveBeenCalledWith({
      where: { supplierVariantId: "stx_abc" },
      data: expect.objectContaining({ stock: 0, manualStock: 0 }),
    });
    expect(res.items[0].detail).toContain("Partner/delist manual lock kept");
  });

  it("release failure falls back to stock 0 and reports it", async () => {
    release.mockRejectedValueOnce(new Error("db down"));
    const res = await runShopifySoldCheck({ dryRun: false });
    expect(update).toHaveBeenCalledTimes(1);
    expect(res.items[0].detail).toContain("Manual lock release failed: db down");
  });

  it("still-in-stock listings are untouched", async () => {
    available.mockResolvedValueOnce(1);
    await runShopifySoldCheck({ dryRun: false });
    expect(release).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
