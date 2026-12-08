import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { otherSupplier, shopLines, supplyFromLink, type PurchaseLink, type ShopOrderNode } from "./source";

const link = (patch: Partial<PurchaseLink> = {}): PurchaseLink => ({ stockxStatus: "AC_SHIPPED", matchType: null, stockxOrderNumber: "03-ABC", tracking: "1Z999", eta: new Date("2026-12-10T00:00:00Z"), ...patch });

describe("where the pair of a unit stands", () => {
  it("reads the purchase statuses seen on real lines", () => {
    expect(supplyFromLink(null).stage).toBe("NOT_BOUGHT");
    expect(supplyFromLink(link())).toEqual({ stage: "BOUGHT", tracking: "1Z999", supplierRef: "03-ABC", eta: "2026-12-10T00:00:00.000Z" });
    // Received by the checker is not received by us.
    expect(supplyFromLink(link({ stockxStatus: "AC_RECEIVED" })).stage).toBe("BOUGHT");
    expect(supplyFromLink(link({ stockxStatus: "BUYER_RECEIVED" }))).toMatchObject({ stage: "ARRIVED", tracking: "1Z999", eta: null });
    expect(supplyFromLink(link({ stockxStatus: "CANCELLED" })).stage).toBe("SUPPLIER_CANCELLED");
    for (const status of ["PHYSICAL_STOCK", "LOCAL_STOCK", "MANUAL", "ESSENTIAL_STOCK"]) {
      expect(supplyFromLink(link({ stockxStatus: status }))).toEqual({ stage: "IN_STOCK", tracking: null, supplierRef: null, eta: null });
    }
  });
});

describe("lines another supplier serves", () => {
  it("names the supplier, and never for a StockX offer", () => {
    expect(otherSupplier({ providerKey: "NER_0195", supplierPid: null, supplierVariantId: null })).toBe("NER");
    expect(otherSupplier({ providerKey: "STX_0195", supplierPid: null, supplierVariantId: null })).toBeNull();
    expect(otherSupplier({ providerKey: null, supplierPid: "abc", supplierVariantId: "stx_1" })).toBeNull();
    expect(otherSupplier({ providerKey: null, supplierPid: null, supplierVariantId: null })).toBeNull();
  });
});

const item = (id: string, patch: Partial<ShopOrderNode["lineItems"]["nodes"][number]> = {}): ShopOrderNode["lineItems"]["nodes"][number] => ({
  id,
  title: "Modèle",
  variantTitle: "EU 42",
  sku: "ABC",
  unfulfilledQuantity: 1,
  requiresShipping: true,
  image: null,
  variant: { barcode: "0195866123456" },
  customAttributes: [],
  lineItemGroup: null,
  ...patch,
});

const order = (patch: Partial<ShopOrderNode> = {}): ShopOrderNode => ({
  id: "gid://shopify/Order/1",
  name: "#1001",
  createdAt: "2026-12-05T10:00:00Z",
  cancelledAt: null,
  displayFinancialStatus: "PAID",
  shippingAddress: { name: "Client", countryCodeV2: "CH" },
  shippingLines: { nodes: [{ title: "Express", isRemoved: false }] },
  lineItems: { nodes: [item("L1")] },
  ...patch,
});

describe("open lines of the shop", () => {
  it("keeps what still has to leave, one supply per unit", () => {
    const [line] = shopLines([order({ lineItems: { nodes: [item("L1", { unfulfilledQuantity: 2 })] } })], new Map([["L1", link()]]));
    expect(line).toMatchObject({ channel: "SHOPIFY", orderRef: "#1001", lineRef: "L1", gtin: "0195866123456", express: true, countryCode: "CH", labelScreen: "/scan" });
    expect(line.units.map((u) => u.stage)).toEqual(["BOUGHT", "NOT_BOUGHT"]);
  });

  it("drops sent lines, services, cancelled and refunded orders", () => {
    const sent = order({ lineItems: { nodes: [item("L1", { unfulfilledQuantity: 0 }), item("L2", { title: "Protection du colis" }), item("L3", { requiresShipping: false })] } });
    const cancelled = order({ cancelledAt: "2026-12-06T00:00:00Z" });
    const refunded = order({ displayFinancialStatus: "REFUNDED" });
    expect(shopLines([sent, cancelled, refunded], new Map())).toEqual([]);
  });
});
