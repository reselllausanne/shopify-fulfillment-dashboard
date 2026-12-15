/**
 * Manual link routes (dashboard save-match, Galaxus manual entry, Galaxus pending-list match) follow the same rules
 * as the automatic link: one StockX order backs ONE sale, another number replacing the stored one is a NEW purchase
 * (old parcel data gone, old unit closed), a live buy is never overwritten by the auto-match.
 * Real route handlers on the in-memory database; StockX, mail and Shopify edges replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mem } from "./memoryPrisma";

vi.mock("@/app/lib/prisma", async () => ({
  prisma: (await import("./memoryPrisma")).mem.prisma,
  orderMatchHasLocalStockLotIdField: () => false,
}));

const edge = vi.hoisted(() => ({ buying: [] as any[] }));

vi.mock("@/app/lib/mailer", () => ({ getMailer: () => ({ sendStockXMilestoneEmail: vi.fn(async () => ({ ok: true, to: "x", provider: "test", error: "" })) }) }));
vi.mock("@/app/lib/mailer/orderLocale", () => ({ fetchShopifyCustomerLocale: vi.fn(async () => "fr") }));
vi.mock("@/shopify/returns/resellFromReturnedStock", () => ({ tryApplyResellFromReturnedStock: vi.fn(async () => null) }));
vi.mock("@/shopify/orders/setSupplierMetafields", () => ({
  setSupplierOrderMetafields: vi.fn(async () => ({ ok: true })),
  markOrderMatchMetafieldsSynced: vi.fn(async () => undefined),
}));
vi.mock("@/galaxus/orders/galaxusProcurementReconcile", () => ({ reconcileGalaxusOrderProcurement: vi.fn(async () => undefined) }));
vi.mock("@/lib/stockxGalaxusAuth", () => ({ writeGalaxusStockxToken: vi.fn(async () => undefined) }));
vi.mock("@/lib/stockxServerToken", () => ({ writeServerStockxToken: vi.fn(async () => undefined) }));
vi.mock("@/galaxus/stx/buyingOrdersCache", () => ({
  getCachedStockxBuyingOrders: vi.fn(async () => ({ nodes: edge.buying, fromCache: false, durationMs: 0 })),
}));
vi.mock("@/galaxus/stx/stockxClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/galaxus/stx/stockxClient")>();
  return { ...actual, fetchStockxBuyOrderDetailsFull: vi.fn(async () => ({ order: null })) };
});

import { POST as saveMatch } from "@/app/api/db/save-match/route";
import { POST as galaxusManualEntry } from "@/app/api/galaxus/orders/[orderId]/stockx/manual-entry/route";
import { POST as galaxusMatch } from "@/app/api/galaxus/orders/[orderId]/stockx/match/route";
import { linkStockxBuyToGalaxus } from "@/lib/stockxAutoCheckout/linkAfterBuyGalaxus";

const A = "03-AAAAAAAAAA";
const B = "03-BBBBBBBBBB";
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const req = (body: unknown) => new Request("http://test/x", { method: "POST", body: JSON.stringify(body) });

const SH = { orderId: "gid://shopify/Order/9001", name: "#9001", lineItemId: "gid://shopify/LineItem/9001" };
const GX = { dbId: "gx-db-1", ref: "GX-1001", lineId: "gx-line-1", gtin: "196975009999", variant: "stx_var-1" };

const shBody = (over: Record<string, unknown> = {}) => ({
  shopifyOrderId: SH.orderId,
  shopifyOrderName: SH.name,
  shopifyLineItemId: SH.lineItemId,
  shopifyProductTitle: "Nike Dunk Low",
  shopifySku: "DD1391-100",
  shopifySizeEU: "42",
  shopifyTotalPrice: 150,
  stockxOrderNumber: B,
  supplierCost: 100,
  matchType: "MANUAL",
  matchConfidence: "HIGH",
  matchScore: 1,
  matchReasons: [],
  ...over,
});
const shRow = () => mem.tables.orderMatch.rows.find((r) => r.shopifyLineItemId === SH.lineItemId)!;

async function seedShopifyLink(num: string, extra: Record<string, unknown> = {}) {
  await mem.prisma.orderMatch.create({
    data: {
      shopifyOrderId: SH.orderId, shopifyOrderName: SH.name, shopifyLineItemId: SH.lineItemId, stockxOrderNumber: num, stockxOrderId: `order-${num}`,
      stockxChainId: `chain-${num}`, stockxAwb: "1Z999AA10123456784", stockxTrackingUrl: "https://track.example/x", stockxStatus: "IN_TRANSIT",
      stockxEstimatedDelivery: daysAgo(-3), stockxStates: [{ key: "SHIPPED" }], stockxStatesHash: "h-old", stockxCheckoutType: "STANDARD", ...extra,
    },
  });
}

async function seedGalaxus() {
  await mem.prisma.galaxusOrder.create({
    data: { id: GX.dbId, galaxusOrderId: GX.ref, orderDate: daysAgo(3), deliveryType: "direct_delivery", cancelledAt: null, archivedAt: null, currencyCode: "CHF" },
  });
  await mem.prisma.galaxusOrderLine.create({
    data: {
      id: GX.lineId, orderId: GX.dbId, lineNumber: 1, productName: "Nike Dunk Low (42)", gtin: GX.gtin, providerKey: "STX_196975009999", supplierPid: "STX_196975009999",
      supplierSku: "DD1391-100", size: "42", quantity: 1, unitNetPrice: 140, lineNetAmount: 140, vatRate: 8.1, warehouseMarkedShippedAt: null, closedAt: null,
    },
  });
  await mem.prisma.variantMapping.create({
    data: { gtin: GX.gtin, supplierVariantId: GX.variant, status: "MATCHED", supplierVariant: { stock: 5 }, kickdbVariant: { sizeUs: "US M 8", product: { urlKey: "nike-dunk-low", styleId: "DD1391-100" } } },
  });
  await mem.prisma.supplierVariant.create({
    data: { supplierVariantId: GX.variant, gtin: GX.gtin, providerKey: "STX_196975009999", supplierSku: "DD1391-100", sizeRaw: "42", expressBuyPrice: 120, standardBuyPrice: 110, price: 110, lastSyncAt: new Date() },
  });
}
const gxLink = (num: string) =>
  linkStockxBuyToGalaxus({
    galaxusOrderDbId: GX.dbId, galaxusOrderId: GX.ref, lineId: GX.lineId, unitIndex: 0, productName: "Nike Dunk Low (42)", gtin: GX.gtin, sizeEU: "42",
    styleId: "DD1391-100", sellChf: 140, stockxOrderNumber: num, supplierCost: 100, desiredLane: "STANDARD",
  } as any);
const gxRow = () => mem.tables.galaxusStockxMatch.rows.find((r) => r.galaxusOrderLineId === GX.lineId)!;
const aliveUnits = () => mem.tables.stxPurchaseUnit.rows.filter((u) => !u.cancelledAt);
const params = { params: Promise.resolve({ orderId: GX.ref }) };

beforeEach(() => {
  mem.reset();
  edge.buying = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("dashboard save-match (Shopify)", () => {
  it("refuses a StockX order already held by another Shopify line, nothing is written", async () => {
    await mem.prisma.orderMatch.create({
      data: { shopifyOrderId: "o2", shopifyOrderName: "#9002", shopifyLineItemId: "gid://shopify/LineItem/9002", stockxOrderNumber: B, stockxStatus: "ORDERED" },
    });
    const res = await saveMatch(req(shBody()));
    expect(res.status).toBe(409);
    expect(mem.tables.orderMatch.rows).toHaveLength(1);
  });

  it("refuses a StockX order already held by Galaxus or Decathlon", async () => {
    await seedGalaxus();
    expect((await gxLink(B)).ok).toBe(true);
    expect((await saveMatch(req(shBody()))).status).toBe(409);
    await mem.prisma.decathlonStockxMatch.create({
      data: { decathlonOrderId: "dc-1", decathlonOrderLineId: "dc-line-1", stockxOrderNumber: "03-CCCCCCCCCC", stockxOrderId: "03-CCCCCCCCCC", stockxStatus: "ORDERED", decathlonQuantity: 1 },
    });
    expect((await saveMatch(req(shBody({ stockxOrderNumber: "03-CCCCCCCCCC" })))).status).toBe(409);
    expect(mem.tables.orderMatch.rows).toHaveLength(0);
  });

  it("saving the same buy again is not a replacement: ids and parcel are kept", async () => {
    await seedShopifyLink(A);
    const res = await saveMatch(req(shBody({ stockxOrderNumber: A, stockxStatus: "IN_TRANSIT" })));
    expect(res.status).toBe(200);
    expect(shRow()).toMatchObject({ stockxOrderNumber: A, stockxChainId: `chain-${A}`, stockxOrderId: `order-${A}`, stockxAwb: "1Z999AA10123456784" });
  });

  it("another number replacing the stored one: old awb / chain / states / ETA / status are reset", async () => {
    await seedShopifyLink(A, { stockxStatus: "CANCELLED" });
    const res = await saveMatch(req(shBody({ stockxOrderNumber: B })));
    expect(res.status).toBe(200);
    expect(shRow()).toMatchObject({
      stockxOrderNumber: B,
      stockxChainId: null,
      stockxOrderId: null,
      stockxAwb: null,
      stockxTrackingUrl: null,
      stockxEstimatedDelivery: null,
      stockxStatesHash: null,
      stockxStatus: "ORDERED",
    });
    expect(shRow().stockxStates ?? null).toBeNull();
  });

  it("a replacement that brings its own data keeps THAT data", async () => {
    await seedShopifyLink(A);
    await saveMatch(req(shBody({ stockxOrderNumber: B, stockxChainId: "chain-B", stockxOrderId: "order-B", stockxStatus: "PRE_TRANSIT", stockxAwb: "AWB-B" })));
    expect(shRow()).toMatchObject({ stockxOrderNumber: B, stockxChainId: "chain-B", stockxOrderId: "order-B", stockxStatus: "PRE_TRANSIT", stockxAwb: "AWB-B" });
  });

  it("tracking-only save of ANOTHER buy is refused, the line keeps its parcel", async () => {
    await seedShopifyLink(A);
    const res = await saveMatch(req(shBody({ stockxOrderNumber: B, updateTrackingOnly: true, stockxAwb: "AWB-B", stockxStatus: "DELIVERED" })));
    expect(res.status).toBe(409);
    expect(shRow()).toMatchObject({ stockxOrderNumber: A, stockxAwb: "1Z999AA10123456784", stockxStatus: "IN_TRANSIT" });
  });

  it("tracking-only save of the line's own buy still works", async () => {
    await seedShopifyLink(A);
    const res = await saveMatch(req(shBody({ stockxOrderNumber: A, updateTrackingOnly: true, stockxStatus: "DELIVERED" })));
    expect(res.status).toBe(200);
    expect(shRow().stockxStatus).toBe("DELIVERED");
  });

  it("manual / local references are not StockX buys: no claim gate", async () => {
    await mem.prisma.orderMatch.create({
      data: { shopifyOrderId: "o2", shopifyOrderName: "#9002", shopifyLineItemId: "gid://shopify/LineItem/9002", stockxOrderNumber: "MANUAL-ref1", stockxStatus: "MANUAL_SUPPLIER" },
    });
    const res = await saveMatch(req(shBody({ stockxOrderNumber: undefined, supplierSource: "MANUAL", supplierOrderRef: "MANUAL-ref1" })));
    expect(res.status).toBe(200);
  });
});

describe("Galaxus manual entry", () => {
  const entry = (num: string, extra: Record<string, unknown> = {}) =>
    galaxusManualEntry(
      req({ lineId: GX.lineId, unitIndex: 0, enrichFromStockx: false, data: { stockxOrderNumber: num, stockxAmount: 100, stockxPurchaseDate: new Date().toISOString(), ...extra } }),
      params
    );

  beforeEach(seedGalaxus);

  it("a buy held by another channel is refused (409)", async () => {
    await mem.prisma.orderMatch.create({
      data: { shopifyOrderId: SH.orderId, shopifyOrderName: SH.name, shopifyLineItemId: SH.lineItemId, stockxOrderNumber: B, stockxOrderId: B, stockxStatus: "ORDERED" },
    });
    const res = await entry(B);
    expect(res.status).toBe(409);
    expect(mem.tables.galaxusStockxMatch.rows).toHaveLength(0);
  });

  it("another number replacing the stored one: old parcel data is reset and the old unit is closed", async () => {
    expect((await gxLink(A)).ok).toBe(true);
    await mem.prisma.galaxusStockxMatch.update({
      where: { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: GX.lineId, unitIndex: 0 } },
      data: { stockxAwb: "1Z999AA10123456784", stockxTrackingUrl: "https://track.example/x", stockxChainId: "chain-A", stockxStatus: "IN_TRANSIT", stockxEstimatedDelivery: daysAgo(-3), stockxStates: [{ key: "SHIPPED" }] },
    });
    expect(aliveUnits().map((u) => u.stockxOrderNumber)).toEqual([A]);
    const res = await entry(B);
    expect(res.status).toBe(200);
    expect(gxRow()).toMatchObject({ stockxOrderNumber: B, stockxAwb: null, stockxTrackingUrl: null, stockxChainId: null, stockxEstimatedDelivery: null, stockxStatus: "ORDERED" });
    expect(gxRow().stockxStates ?? null).toBeNull();
    // The unit of the old buy is closed; the new buy backs exactly one alive unit.
    expect(mem.tables.stxPurchaseUnit.rows.find((u) => u.stockxOrderNumber === A)?.cancelledAt).toBeTruthy();
    expect(aliveUnits().map((u) => u.stockxOrderNumber)).toEqual([B]);
  });

  it("saving the same buy again keeps what the lifecycle wrote", async () => {
    expect((await gxLink(A)).ok).toBe(true);
    await mem.prisma.galaxusStockxMatch.update({
      where: { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: GX.lineId, unitIndex: 0 } },
      data: { stockxAwb: "1Z999AA10123456784", stockxStatus: "IN_TRANSIT" },
    });
    expect((await entry(A)).status).toBe(200);
    expect(gxRow()).toMatchObject({ stockxOrderNumber: A, stockxAwb: "1Z999AA10123456784", stockxStatus: "IN_TRANSIT" });
    expect(aliveUnits()).toHaveLength(1);
  });
});

describe("Galaxus match from the pending list", () => {
  const pendingBuy = (num: string) => ({
    orderNumber: num,
    orderId: `order-${num}`,
    chainId: `chain-${num}`,
    purchaseDate: new Date().toISOString(),
    amount: 100,
    currencyCode: "CHF",
    state: { statusKey: "PENDING", statusTitle: "Pending" },
    productVariant: { id: "var-1", product: { title: "Nike Dunk Low", styleId: "DD1391-100" }, traits: { size: "42" } },
    localizedSizeTitle: "42",
  });
  const run = () => galaxusMatch(req({ token: "tok" }), params);

  beforeEach(async () => {
    await seedGalaxus();
    edge.buying = [pendingBuy(B)];
  });

  it("a unit that already holds a LIVE buy is never overwritten by another pending buy", async () => {
    expect((await gxLink(A)).ok).toBe(true);
    const res = await run();
    const json: any = await res.json();
    expect(json.results[0]).toMatchObject({ status: "skipped", reason: "unit_already_linked" });
    expect(gxRow().stockxOrderNumber).toBe(A);
    expect(aliveUnits().map((u) => u.stockxOrderNumber)).toEqual([A]);
  });

  it("a cancelled buy frees the unit: the pending buy is matched and the old unit is closed", async () => {
    expect((await gxLink(A)).ok).toBe(true);
    await mem.prisma.galaxusStockxMatch.update({
      where: { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: GX.lineId, unitIndex: 0 } },
      data: { stockxStatus: "CANCELED_BY_SELLER", stockxAwb: "1Z999AA10123456784" },
    });
    const json: any = await (await run()).json();
    expect(json.results[0]).toMatchObject({ status: "matched", stockxOrderNumber: B });
    expect(gxRow()).toMatchObject({ stockxOrderNumber: B, stockxAwb: null });
    expect(mem.tables.stxPurchaseUnit.rows.find((u) => u.stockxOrderNumber === A)?.cancelledAt).toBeTruthy();
  });
});
