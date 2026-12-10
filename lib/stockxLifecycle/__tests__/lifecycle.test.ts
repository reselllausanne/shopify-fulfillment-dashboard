/**
 * StockX purchase lifecycle, end to end, on an in-memory database that keeps its state between calls.
 *
 * Every step drives the REAL functions: the link after buy (Shopify / Galaxus), the refund mail +
 * HISTORICAL sync that mark a buy terminal, the buyer selectors (night queue for Galaxus, open queue +
 * cancel-rebuy sweep for Shopify), the AWB backfills, the auto-link sweep, the relink sweep.
 * Only I/O at the edge is replaced: StockX GraphQL, mailbox, Shopify Admin, customer mails, metafields.
 *
 * Owner's rule: a buy that is CANCELLED / REFUNDED / LATE must never break anything. The sale goes back to
 * "to buy", the buyer sees it, a new purchase relinks, and any order of events converges.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mem } from "./memoryPrisma";

// ---------------------------------------------------------------------------------------------
// Edge mocks
// ---------------------------------------------------------------------------------------------
vi.mock("@/app/lib/prisma", async () => ({ prisma: (await import("./memoryPrisma")).mem.prisma }));

const edge = vi.hoisted(() => ({
  /** StockX GET_BUY_ORDER answers, keyed by orderId. */
  orders: new Map<string, any>(),
  /** Runs while the backfill is waiting for StockX (the window where a concurrent writer can relink). */
  onFetch: null as null | ((orderId: string) => Promise<void>),
  /** StockX buying lists (PENDING / HISTORICAL), what the sweeps and the history sync read. */
  lists: { PENDING: [] as any[], HISTORICAL: [] as any[] },
  ntfy: [] as Array<{ title: string; message: string }>,
}));

vi.mock("@/app/api/stockx/route", () => ({
  POST: async (req: Request) => {
    const body: any = await req.json();
    const orderId = String(body?.variables?.orderId ?? "");
    await edge.onFetch?.(orderId);
    const order = edge.orders.get(orderId);
    if (!order) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    return new Response(JSON.stringify({ data: { viewer: { order } } }), { status: 200 });
  },
}));
vi.mock("@/app/lib/notifications/stockxEmail", () => ({
  sendPurchaseConfirmedEmailForMatch: vi.fn(async () => ({ sent: false, skipped: true, reason: "test" })),
  sendMilestoneEmailForMatch: vi.fn(async () => ({ sent: false, skipped: true, reason: "test" })),
}));
vi.mock("@/lib/stockxAutoCheckout/enrichAfterLink", () => ({
  enrichOrderMatchFromStockxOrderNumber: vi.fn(async () => ({ ok: true, reason: "test" })),
}));
vi.mock("@/lib/stockxDelayRebuy/sendCustomer", () => ({
  sendCustomerDelayMail: vi.fn(async () => ({ sent: false, skipped: true, reason: "test" })),
}));
vi.mock("@/shopify/orders/setSupplierMetafields", () => ({
  setSupplierOrderMetafields: vi.fn(async () => ({ ok: true })),
  markOrderMatchMetafieldsSynced: vi.fn(async () => undefined),
}));
vi.mock("@/galaxus/orders/galaxusProcurementReconcile", () => ({
  reconcileGalaxusOrderProcurement: vi.fn(async () => undefined),
}));
vi.mock("@/galaxus/warehouse/shipmentLineCoverage", () => ({
  loadDelrShipmentIdsForOrders: vi.fn(async () => new Set<string>()),
  loadShipmentItemsForOrders: vi.fn(async () => []),
  computeShipmentCoverageForOrders: vi.fn(() => ({})),
}));
vi.mock("@/galaxus/stx/buyingOrdersCache", () => ({
  getCachedStockxBuyingOrders: vi.fn(async (_token: string, opts: { state?: "PENDING" | "HISTORICAL" | null }) => ({
    nodes: opts?.state ? edge.lists[opts.state] : [],
    fromCache: false,
    durationMs: 0,
  })),
}));
vi.mock("@/galaxus/stx/stockxClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/galaxus/stx/stockxClient")>();
  return { ...actual, fetchRecentStockxBuyingOrders: vi.fn(async () => []) };
});
vi.mock("@/decathlon/stx/manualStockxEnrich", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/decathlon/stx/manualStockxEnrich")>();
  return { ...actual, resolveStockxBuyByOrderNumberWithToken: vi.fn(async () => ({ ok: false, reason: "test" })) };
});
vi.mock("@/lib/stockxToken", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stockxToken")>();
  return {
    ...actual,
    listStockxAccountTokens: vi.fn(async () => [{ token: "tok", source: "galaxus", customerUuid: null }]),
    resolveStockxBearerToken: vi.fn(async () => ({ token: "tok", source: "galaxus" })),
  };
});
vi.mock("imapflow", () => ({ ImapFlow: class {} }));
vi.mock("mailparser", () => ({ simpleParser: vi.fn() }));
vi.mock("@/lib/stockxEmailOtp", () => ({ collectRecipientHints: vi.fn(() => []) }));
vi.mock("@/lib/stockxPromo/codes", () => ({ accountForRecipients: vi.fn(() => "galaxus") }));
vi.mock("@/lib/stockxBuyer/unrebuyableAlert", () => ({ noteUnrebuyable: vi.fn(async () => 0), unrebuyableKey: vi.fn(() => "k") }));
vi.mock("@/lib/stockxBuyer/rebuyBlock", () => ({ rebuyBlockReason: vi.fn(async () => null) }));
vi.mock("@/lib/stockxBuyer/ownedStock", () => ({
  loadOwnedStockIndex: vi.fn(async () => null),
  ownedStockBlocks: vi.fn(() => false),
  normStockGtin: (g: unknown) => String(g ?? "").replace(/\D/g, ""),
}));
vi.mock("@/lib/stockxBuyer/verdictStore", () => ({ recordVerdict: vi.fn(async () => undefined) }));
vi.mock("@/lib/notify/ntfy", () => ({ notifyNtfy: vi.fn(async () => undefined) }));
vi.mock("@/lib/shopifyAdmin", () => ({
  shopifyGraphQL: vi.fn(async () => ({
    data: { nodes: [], order: { cancelledAt: null, displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED" } },
  })),
}));
vi.mock("@/lib/stockxAutoCheckout/precheckAvailability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stockxAutoCheckout/precheckAvailability")>();
  return {
    ...actual,
    precheckStockxBuyability: vi.fn(async () => ({ status: "buyable", detail: "test", expectedBuyChf: 100 })),
    getStockxFeedHeartbeat: vi.fn(async () => null),
  };
});
vi.mock("@/lib/stockxDelayRebuy/sweepStaleCancelled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stockxDelayRebuy/sweepStaleCancelled")>();
  return {
    ...actual,
    ntfy: vi.fn(async (title: string, message: string) => {
      edge.ntfy.push({ title, message });
    }),
  };
});

import { linkStockxBuyToShopify } from "@/lib/stockxAutoCheckout/linkAfterBuy";
import { linkStockxBuyToGalaxus } from "@/lib/stockxAutoCheckout/linkAfterBuyGalaxus";
import { applyRefundMails, markTerminal, type ScannedRefund } from "@/lib/stockxBuyer/refundWatch";
import { syncLinkedMatchesFromStockxHistory } from "@/lib/stockxHistoricalCancelSync";
import { buildCancelRebuyJobs, lineLinkState } from "@/lib/stockxBuyer/shopifyQueue";
import { buildNightQueue, releaseRefundedNightBuys, type PairState } from "@/lib/stockxAutoCheckout/galaxusNightBuyer";
import { runAwbBackfill, selectAwbCandidates } from "@/lib/stockxAwbBackfill";
import { runGalaxusAwbBackfill, selectGalaxusAwbCandidates } from "@/lib/galaxusAwbBackfill";
import {
  autoLinkUnclaimedStockxBuysForGalaxusOrder,
  filterGalaxusLinesNeedingStockxAutoLink,
} from "@/galaxus/orders/autoLinkStockxBuys";
import { getStxLinkStatusForOrder } from "@/galaxus/stx/purchaseUnits";
import { runRelinkCancelledStockxBuys } from "@/shopify/orders/relinkCancelledStockxBuys";
import { runStockxOrderOpsAlerts } from "@/lib/stockxOpsAlerts";
import { listUnboughtGalaxusStxCandidates } from "@/lib/stockxAutoCheckout/galaxusBuyCandidates";
import { selectBuyCandidates } from "@/lib/stockxAutoCheckout/buyCandidates";
import { rebuyClaimKey } from "@/lib/stockxBuyer/rebuyClaim";
import { REFRESH_BACKOFF_TYPE, refreshBackoffMs } from "@/lib/stockxLifecycle/refreshBackoff";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------
const A = "03-AAAAAAAAAA";
const B = "03-BBBBBBBBBB";
const C = "03-CCCCCCCCCC";
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

const SH = { orderId: "gid://shopify/Order/9001", name: "#9001", lineItemId: "gid://shopify/LineItem/9001" };
const GX = { dbId: "gx-db-1", ref: "GX-1001", lineId: "gx-line-1", gtin: "196975009999", variant: "stx_var-1" };

const tracking = (n: string) => ({
  stockxAwb: `1Z999AA1${n.slice(-8).replace(/\D/g, "0").padEnd(8, "0")}1`,
  stockxTrackingUrl: `https://track.example/${n}`,
  stockxChainId: `chain-${n}`,
  stockxOrderId: `order-${n}`,
  stockxStates: [{ key: "SHIPPED", n }],
});

function mail(kind: "cancel" | "refund", num: string, account: "shopify" | "galaxus"): ScannedRefund {
  return {
    kind,
    product: "Nike Dunk Low",
    size: "42",
    stockxOrderNumber: num,
    subject: kind === "cancel" ? "Order canceled" : "Refund issued",
    account,
    emailDate: new Date().toISOString(),
  };
}

function historyNode(num: string, statusKey: string) {
  return { orderNumber: num, orderId: `order-${num}`, chainId: `chain-${num}`, state: { statusKey, statusTitle: statusKey } };
}

async function seedShopify() {
  await mem.prisma.shopifyOrder.create({
    data: {
      shopifyOrderId: SH.orderId,
      orderName: SH.name,
      createdAt: daysAgo(2),
      cancelledAt: null,
      financialStatus: "PAID",
      totalSalesChf: 150,
      netSalesChf: 150,
      refundedAmountChf: 0,
    },
  });
  await mem.prisma.kickDBProduct.create({ data: { styleId: "DD1391-100", urlKey: "nike-dunk-low", kickdbProductId: "kp-1" } });
}

async function seedGalaxus(opts: { qty?: number; lineId?: string; orderRef?: string; dbId?: string; lineNumber?: number } = {}) {
  const dbId = opts.dbId ?? GX.dbId;
  const ref = opts.orderRef ?? GX.ref;
  const lineId = opts.lineId ?? GX.lineId;
  if (!(await mem.prisma.galaxusOrder.findUnique({ where: { id: dbId } }))) {
    await mem.prisma.galaxusOrder.create({
      data: { id: dbId, galaxusOrderId: ref, orderDate: daysAgo(3), deliveryType: "direct_delivery", cancelledAt: null, archivedAt: null, currencyCode: "CHF" },
    });
  }
  await mem.prisma.galaxusOrderLine.create({
    data: {
      id: lineId,
      orderId: dbId,
      lineNumber: opts.lineNumber ?? 1,
      productName: "Nike Dunk Low (42)",
      gtin: GX.gtin,
      providerKey: "STX_196975009999",
      supplierPid: "STX_196975009999",
      supplierSku: "DD1391-100",
      size: "42",
      quantity: opts.qty ?? 1,
      unitNetPrice: 140,
      lineNetAmount: 140,
      vatRate: 8.1,
      warehouseMarkedShippedAt: null,
      closedAt: null,
    },
  });
  if (!mem.tables.variantMapping.rows.length) {
    await mem.prisma.variantMapping.create({
      data: {
        gtin: GX.gtin,
        supplierVariantId: GX.variant,
        status: "MATCHED",
        supplierVariant: { stock: 5 },
        kickdbVariant: { sizeUs: "US M 8", product: { urlKey: "nike-dunk-low", styleId: "DD1391-100" } },
      },
    });
    await mem.prisma.supplierVariant.create({
      data: {
        supplierVariantId: GX.variant,
        gtin: GX.gtin,
        providerKey: "STX_196975009999",
        supplierSku: "DD1391-100",
        sizeRaw: "42",
        expressBuyPrice: 120,
        standardBuyPrice: 110,
        price: 110,
        lastSyncAt: new Date(),
      },
    });
  }
}

const shLink = (num: string, over: Record<string, unknown> = {}) =>
  linkStockxBuyToShopify({
    shopifyOrderId: SH.orderId,
    shopifyOrderName: SH.name,
    shopifyLineItemId: SH.lineItemId,
    shopifyCreatedAt: daysAgo(2).toISOString(),
    shopifyProductTitle: "Nike Dunk Low",
    shopifySku: "DD1391-100",
    shopifySizeEU: "42",
    shopifyTotalPrice: 150,
    stockxOrderNumber: num,
    supplierCost: 100,
    desiredLane: "STANDARD",
    ...over,
  } as any);

const gxLink = (num: string, over: Record<string, unknown> = {}) =>
  linkStockxBuyToGalaxus({
    galaxusOrderDbId: GX.dbId,
    galaxusOrderId: GX.ref,
    lineId: GX.lineId,
    unitIndex: 0,
    productName: "Nike Dunk Low (42)",
    gtin: GX.gtin,
    sizeEU: "42",
    styleId: "DD1391-100",
    sellChf: 140,
    stockxOrderNumber: num,
    supplierCost: 100,
    desiredLane: "STANDARD",
    ...over,
  } as any);

// ---------------------------------------------------------------------------------------------
// One adapter per channel so every scenario runs on both.
// ---------------------------------------------------------------------------------------------
type Adapter = {
  name: "shopify" | "galaxus";
  seed(): Promise<void>;
  link(num: string, over?: Record<string, unknown>): Promise<any>;
  /** The single link row of the sale line. */
  row(): Record<string, any>;
  rows(): Array<Record<string, any>>;
  patch(data: Record<string, unknown>): Promise<void>;
  mail(kind: "cancel" | "refund", num: string): ReturnType<typeof applyRefundMails>;
  /** Does the automatic buyer see this sale as "to buy"? Real selector of the channel. */
  buyable(): Promise<boolean>;
  runBackfill(): Promise<any>;
  /** A StockX status that must be written onto the link when the buy is read back. */
  orderPayload(statusKey: string, withTracking?: boolean): any;
};

const shopify: Adapter = {
  name: "shopify",
  seed: seedShopify,
  link: shLink,
  row: () => mem.tables.orderMatch.rows.find((r) => r.shopifyLineItemId === SH.lineItemId)!,
  rows: () => mem.tables.orderMatch.rows,
  patch: async (data) => void (await mem.prisma.orderMatch.update({ where: { shopifyLineItemId: SH.lineItemId }, data })),
  mail: (kind, num) => applyRefundMails([mail(kind, num, "shopify")]),
  buyable: async () => {
    const open = (await lineLinkState(SH.lineItemId)) === "none";
    const rebuy = (await buildCancelRebuyJobs({})).some((j) => j.lineItemId === SH.lineItemId);
    return open || rebuy;
  },
  runBackfill: () => runAwbBackfill({ token: "tok", days: 45, limit: 20 }),
  orderPayload: (statusKey, withTracking = false) => ({
    currentStatus: { key: statusKey },
    checkoutType: "STANDARD",
    states: [{ key: statusKey }],
    shipping: { shipment: { trackingUrl: withTracking ? "https://wwwapps.ups.com/WebTracking?tracknum=1Z999AA10123456784" : null } },
  }),
};

const galaxus: Adapter = {
  name: "galaxus",
  seed: () => seedGalaxus(),
  link: gxLink,
  row: () => mem.tables.galaxusStockxMatch.rows.find((r) => r.galaxusOrderLineId === GX.lineId)!,
  rows: () => mem.tables.galaxusStockxMatch.rows,
  patch: async (data) =>
    void (await mem.prisma.galaxusStockxMatch.update({ where: { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: GX.lineId, unitIndex: 0 } }, data })),
  mail: (kind, num) => applyRefundMails([mail(kind, num, "galaxus")]),
  buyable: async () => {
    const pairs = await buildNightQueue({ since: daysAgo(30), skipOrders: new Set() });
    return pairs.some((p) => p.lineId === GX.lineId && p.unitIndex === 0);
  },
  runBackfill: () => runGalaxusAwbBackfill({ token: "tok", days: 45, limit: 20 }),
  orderPayload: (statusKey, withTracking = false) => ({
    currentStatus: { key: statusKey },
    checkoutType: "STANDARD",
    states: [{ key: statusKey }],
    shipping: { shipment: { trackingUrl: withTracking ? "https://wwwapps.ups.com/WebTracking?tracknum=1Z999AA10123456784" : null } },
  }),
};

const snapshot = (a: Adapter) => JSON.stringify([a.rows(), mem.tables.stxPurchaseUnit.rows]);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mem.reset();
  edge.orders.clear();
  edge.onFetch = null;
  edge.lists.PENDING = [];
  edge.lists.HISTORICAL = [];
  edge.ntfy.length = 0;
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mem.onRaw((sql) => {
    if (!sql.includes('FROM "GalaxusOrder" o')) return [];
    return mem.tables.galaxusOrderLine.rows.flatMap((l) => {
      const o = mem.tables.galaxusOrder.rows.find((x) => x.id === l.orderId);
      if (!o || o.cancelledAt || o.deliveryType !== "direct_delivery") return [];
      return [{ galaxusOrderId: o.galaxusOrderId, orderDate: o.orderDate, deliveryType: o.deliveryType, lineId: l.id, lineNumber: l.lineNumber, gtin: l.gtin, productName: l.productName, qty: l.quantity }];
    });
  });
});
afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------------------------
// Scenarios, both channels
// ---------------------------------------------------------------------------------------------
describe.each([shopify, galaxus])("$name: lifecycle of a StockX purchase", (ch) => {
  beforeEach(() => ch.seed());

  it("(a) buy -> cancel -> buyable again -> re-buy replaces the link -> old cancel mail replayed does nothing", async () => {
    expect((await ch.link(A)).ok).toBe(true);
    await ch.patch(tracking(A));
    expect(ch.row().stockxStatus).toBe("ORDERED");
    expect(await ch.buyable()).toBe(false); // live buy: never bought twice

    await ch.mail("cancel", A);
    expect(ch.row().stockxStatus).toBe("CANCELLED");
    expect(await ch.buyable()).toBe(true); // the buyer sees it again

    expect((await ch.link(B)).ok).toBe(true); // buyer re-buys, automatic link after the buy
    expect(ch.rows()).toHaveLength(1); // replaced, not duplicated
    expect(ch.row()).toMatchObject({ stockxOrderNumber: B, stockxStatus: "ORDERED", stockxAwb: null, stockxChainId: null });
    expect(ch.row().stockxStates ?? null).toBeNull();
    expect(await ch.buyable()).toBe(false);

    const before = snapshot(ch);
    await ch.mail("cancel", A); // the old cancel mail comes in again
    await ch.mail("refund", A);
    edge.lists.HISTORICAL = [historyNode(A, "CANCELED")];
    await syncLinkedMatchesFromStockxHistory({ forceRefresh: true });
    expect(snapshot(ch)).toBe(before);
    expect(ch.row()).toMatchObject({ stockxOrderNumber: B, stockxStatus: "ORDERED" });
    expect(await ch.buyable()).toBe(false);
  });

  it("(b) refund detected twice (mail x2, then API with another spelling) is idempotent", async () => {
    await ch.link(A);
    await ch.patch(tracking(A));
    await applyRefundMails([mail("refund", A, ch.name), mail("refund", A, ch.name)]);
    expect(ch.row().stockxStatus).toBe("REFUNDED");
    const settled = snapshot(ch);

    await ch.mail("refund", A);
    await ch.mail("cancel", A); // a cancel mail after the refund must not flip REFUNDED to CANCELLED
    edge.lists.HISTORICAL = [historyNode(A, "REFUND_ISSUED")];
    const sync = await syncLinkedMatchesFromStockxHistory({ forceRefresh: true });
    expect(sync.shopifyUpdated + sync.galaxusUpdated).toBe(0);
    expect(snapshot(ch)).toBe(settled);
    expect(await ch.buyable()).toBe(true);
    expect(await ch.buyable()).toBe(true); // asking twice changes nothing
    expect(snapshot(ch)).toBe(settled);
  });

  it("(c) a cancel of the OLD purchase arriving after the re-buy never unlinks the new one", async () => {
    await ch.link(A);
    await ch.mail("cancel", A);
    await ch.link(B);
    await ch.patch(tracking(B));

    await ch.mail("cancel", A);
    await ch.mail("refund", A);
    edge.lists.HISTORICAL = [historyNode(A, "CANCELED_BY_SELLER")];
    await syncLinkedMatchesFromStockxHistory({ forceRefresh: true });

    expect(ch.row()).toMatchObject({ stockxOrderNumber: B, stockxStatus: "ORDERED", stockxChainId: `chain-${B}` });
    expect(await ch.buyable()).toBe(false);
  });

  it("(c2) a refresh that read the OLD purchase before the re-buy must not write it onto the new link", async () => {
    await ch.link(A);
    await ch.patch(tracking(A));
    // The backfill picked A (live). While it waits for StockX: A gets cancelled, the buyer re-buys B and links it.
    edge.onFetch = async (orderId) => {
      if (orderId !== `order-${A}`) return;
      edge.onFetch = null;
      await ch.mail("cancel", A);
      await ch.link(B);
    };
    edge.orders.set(`order-${A}`, ch.orderPayload("CANCELED_BY_SELLER", true));

    const run = await ch.runBackfill();
    expect(run.items.some((i: { error?: string | null }) => String(i.error).includes("relinked_during_refresh"))).toBe(true);

    expect(ch.row()).toMatchObject({ stockxOrderNumber: B, stockxStatus: "ORDERED" });
    expect(ch.row().stockxAwb).toBeNull(); // A's parcel never lands on B's link
    expect(await ch.buyable()).toBe(false);
  });

  it("(d) a LATE purchase (ETA passed) stays linked and is not re-bought; only a cancel frees the sale", async () => {
    await ch.link(A);
    await ch.patch({ ...tracking(A), stockxStatus: "IN_TRANSIT", stockxEstimatedDelivery: daysAgo(3), stockxLatestEstimatedDelivery: daysAgo(2) });
    expect(await ch.buyable()).toBe(false);

    const alerts = await runStockxOrderOpsAlerts({ dryRun: true });
    expect(alerts.byType.DELAYED).toBeGreaterThanOrEqual(1); // flagged late
    expect(alerts.byType.CANCELLED).toBe(0);
    expect(ch.row()).toMatchObject({ stockxOrderNumber: A, stockxStatus: "IN_TRANSIT" }); // still linked
    expect(await ch.buyable()).toBe(false); // flagging does not release it

    await ch.mail("cancel", A);
    expect(await ch.buyable()).toBe(true);
  });

  it("(e) the late purchase arriving after the re-buy is a SURPLUS pair: logged, never linked a second time", async () => {
    await ch.link(A);
    await ch.mail("cancel", A);
    expect((await ch.link(B)).ok).toBe(true);
    await ch.patch(tracking(B));
    const before = snapshot(ch);

    const late = await ch.link(A); // A finally ships; something tries to link it again
    expect(late).toMatchObject({ ok: false, surplus: true });
    expect(String(late.error)).toContain(A);
    expect(snapshot(ch)).toBe(before); // B untouched, A not linked
    expect(warn.mock.calls.some((c: unknown[]) => String(c[0]).includes("[STOCKX][SURPLUS]"))).toBe(true);

    // Same call twice = same answer.
    expect(await ch.link(A)).toMatchObject({ ok: false, surplus: true });
    expect(snapshot(ch)).toBe(before);
    // And if B dies later, the sale is buyable again.
    await ch.mail("cancel", B);
    expect(await ch.buyable()).toBe(true);
  });

  it("(e2) replaying the link of the CURRENT purchase changes nothing (no status regression, no resurrection)", async () => {
    await ch.link(A);
    const eta = daysAgo(-3);
    await ch.patch({ ...tracking(A), stockxStatus: "IN_TRANSIT", stockxEstimatedDelivery: eta });
    await ch.link(A);
    expect(ch.row()).toMatchObject({ stockxOrderNumber: A, stockxStatus: "IN_TRANSIT", stockxChainId: `chain-${A}` });
    expect(new Date(ch.row().stockxEstimatedDelivery).getTime()).toBe(eta.getTime()); // ETA learned from StockX survives

    await ch.mail("cancel", A);
    await ch.link(A); // duplicate link job after the cancel
    expect(ch.row().stockxStatus).toBe("CANCELLED");
    expect(await ch.buyable()).toBe(true);
  });

  it("(g) unknown, blank and lowercase statuses: live ones block a re-buy, any cancel / refund spelling releases", async () => {
    await ch.link(A);
    for (const live of ["", "WEIRD_NEW_STATE", "ordered", "in_transit"]) {
      await ch.patch({ stockxStatus: live });
      expect(await ch.buyable(), `status ${JSON.stringify(live)} is live`).toBe(false);
    }
    for (const dead of ["canceled_by_seller", "Cancelled", "cancel_requested", "REFUND_ISSUED", "refunded", "Refund Issued"]) {
      await ch.patch({ stockxStatus: dead });
      expect(await ch.buyable(), `status ${dead} is terminal`).toBe(true);
      await ch.mail("cancel", A);
      expect(ch.row().stockxStatus).toBe(dead); // an already terminal link is not rewritten
    }
  });

  it("(g2) a link whose status is NULL is live: not re-bought, and the refresh still selects it", async () => {
    if (ch.name === "shopify") return; // OrderMatch.stockxStatus is NOT NULL
    await ch.link(A);
    await ch.patch({ stockxStatus: null, ...tracking(A) });
    expect(await ch.buyable()).toBe(false);
    const picked = await selectGalaxusAwbCandidates({ since: daysAgo(45), limit: 10, includeFulfilled: false });
    expect(picked.map((r: any) => r.stockxOrderNumber)).toEqual([A]);
  });
});

// ---------------------------------------------------------------------------------------------
// Galaxus only: purchase units, night buyer state, auto-link sweep, order link status
// ---------------------------------------------------------------------------------------------
describe("galaxus: purchase units, night state and sweeps follow the lifecycle", () => {
  beforeEach(() => seedGalaxus());
  const units = () => mem.tables.stxPurchaseUnit.rows;
  const alive = () => units().filter((u) => !u.cancelledAt);

  it("the unit of a cancelled buy is closed, the re-buy gets its own unit, an old cancel never closes the new one", async () => {
    await gxLink(A);
    expect(alive()).toHaveLength(1);
    expect(alive()[0]).toMatchObject({ stockxOrderId: A });

    await galaxus.mail("cancel", A);
    expect(alive()).toHaveLength(0);
    expect(units()[0].cancelledAt).toBeInstanceOf(Date);
    const closedAt = units()[0].cancelledAt;

    await gxLink(B);
    expect(alive()).toHaveLength(1);
    expect(alive()[0]).toMatchObject({ stockxOrderId: B });

    await galaxus.mail("cancel", A);
    await galaxus.mail("refund", A);
    expect(alive()).toHaveLength(1);
    expect(alive()[0].stockxOrderId).toBe(B);
    expect(units().find((u) => u.stockxOrderId === A)!.cancelledAt).toEqual(closedAt); // closed once, not rewritten
  });

  it("a re-buy heals a unit the cancel left alive (legacy rows), instead of counting the dead buy as linked", async () => {
    await gxLink(A);
    await galaxus.mail("cancel", A);
    await mem.prisma.stxPurchaseUnit.updateMany({ where: {}, data: { cancelledAt: null, cancelledReason: null } }); // legacy: never closed
    await gxLink(B);
    expect(units().filter((u) => !u.cancelledAt).map((u) => u.stockxOrderId)).toEqual([B]);
  });

  it("night state: 'bought A' is released when A dies, then 'bought B' survives the old cancel of A", async () => {
    const state: Record<string, PairState> = {};
    const key = `${GX.lineId}:0`;
    await gxLink(A);
    state[key] = { status: "bought", reason: "bought", at: Date.now(), stockxOrderNumber: A };
    expect(await releaseRefundedNightBuys(state)).toEqual([]);

    await galaxus.mail("cancel", A);
    expect(await releaseRefundedNightBuys(state)).toEqual([key]);
    expect(state[key]).toBeUndefined();

    await gxLink(B);
    state[key] = { status: "bought", reason: "bought", at: Date.now(), stockxOrderNumber: B };
    await galaxus.mail("cancel", A);
    expect(await releaseRefundedNightBuys(state)).toEqual([]); // B is live
    await galaxus.mail("cancel", B);
    expect(await releaseRefundedNightBuys(state)).toEqual([key]);
  });

  it("the order stops looking 'fully linked' once its only buy is cancelled", async () => {
    await gxLink(A);
    expect((await getStxLinkStatusForOrder(GX.ref)).allLinked).toBe(true);
    await galaxus.mail("cancel", A);
    expect((await getStxLinkStatusForOrder(GX.ref)).allLinked).toBe(false);
    await gxLink(B);
    expect((await getStxLinkStatusForOrder(GX.ref)).allLinked).toBe(true);
  });

  it("auto-link sweep: a cancelled line needs a link again and takes a fresh unclaimed buy; the dead one is never taken", async () => {
    await gxLink(A);
    await galaxus.mail("cancel", A);
    const order = (await mem.prisma.galaxusOrder.findUnique({ where: { id: GX.dbId }, include: { lines: true } }))!;
    expect(filterGalaxusLinesNeedingStockxAutoLink(order.lines, mem.tables.galaxusStockxMatch.rows)).toHaveLength(1);

    const node = (num: string, statusKey: string) => ({
      orderNumber: num,
      orderId: `order-${num}`,
      chainId: `chain-${num}`,
      purchaseDate: new Date().toISOString(),
      amount: 100,
      currencyCode: "CHF",
      state: { statusKey, statusTitle: statusKey },
      productVariant: { id: "var-1", product: { styleId: "DD1391-100", urlKey: "nike-dunk-low", title: "Nike Dunk Low" } },
    });
    const res = await autoLinkUnclaimedStockxBuysForGalaxusOrder(GX.ref, {
      prefetchedBuys: [{ node: node(B, "PENDING") as any, token: "tok" }],
    });
    expect(res.reason).toBe("linked");
    expect(galaxus.row()).toMatchObject({ stockxOrderNumber: B });
    // Same sweep again: nothing left to do, the new link is not replaced.
    expect((await autoLinkUnclaimedStockxBuysForGalaxusOrder(GX.ref, { prefetchedBuys: [{ node: node(B, "PENDING") as any, token: "tok" }] })).linked).toBe(0);
    expect(galaxus.row().stockxOrderNumber).toBe(B);
  });

  it("an extra pair on a 2-unit line goes to the free unit, not over the live link", async () => {
    mem.reset();
    await seedGalaxus({ qty: 2 });
    await gxLink(A, { unitIndex: 0 });
    expect(await gxLink(B, { unitIndex: 0 })).toMatchObject({ ok: false, surplus: true });
    expect((await gxLink(B, { unitIndex: 1 })).ok).toBe(true);
    expect(mem.tables.galaxusStockxMatch.rows.map((r) => r.stockxOrderNumber).sort()).toEqual([A, B]);
  });
});

// ---------------------------------------------------------------------------------------------
// One StockX order = one sale, whatever the order of the claims
// ---------------------------------------------------------------------------------------------
describe("(f) the same StockX order claimed by two sales: the second claim is refused", () => {
  beforeEach(async () => {
    await seedShopify();
    await seedGalaxus();
  });

  it("Shopify first, then Galaxus", async () => {
    expect((await shLink(A)).ok).toBe(true);
    const r = await gxLink(A);
    expect(r.ok).toBe(false);
    expect(mem.tables.galaxusStockxMatch.rows).toHaveLength(0);
    expect(mem.tables.stxPurchaseUnit.rows.filter((u) => u.stockxOrderId === A)).toHaveLength(0);
  });

  it("Galaxus first, then Shopify", async () => {
    expect((await gxLink(A)).ok).toBe(true);
    const r = await shLink(A);
    expect(r.ok).toBe(false);
    expect(mem.tables.orderMatch.rows).toHaveLength(0);
  });

  it("Decathlon first, then Galaxus or Shopify", async () => {
    await mem.prisma.decathlonStockxMatch.create({
      data: { decathlonOrderId: "dc-1", decathlonOrderLineId: "dc-line-1", stockxOrderNumber: A, stockxOrderId: A, stockxStatus: "ORDERED", decathlonQuantity: 1 },
    });
    expect((await gxLink(A)).ok).toBe(false);
    expect((await shLink(A)).ok).toBe(false);
    expect(mem.tables.galaxusStockxMatch.rows).toHaveLength(0);
    expect(mem.tables.orderMatch.rows).toHaveLength(0);
  });

  it("a buy that already backs a unit of ANOTHER Galaxus order is refused, even without a match row", async () => {
    await mem.prisma.stxPurchaseUnit.create({
      data: { galaxusOrderId: "GX-OTHER", gtin: GX.gtin, supplierVariantId: GX.variant, stockxOrderId: A, stockxOrderNumber: A },
    });
    expect((await gxLink(A)).ok).toBe(false);
    expect(mem.tables.galaxusStockxMatch.rows).toHaveLength(0);
  });

  it("same channel, second line", async () => {
    await seedGalaxus({ lineId: "gx-line-2", lineNumber: 2 });
    expect((await gxLink(A)).ok).toBe(true);
    expect((await gxLink(A, { lineId: "gx-line-2" })).ok).toBe(false);
    await mem.prisma.orderMatch.create({
      data: { shopifyOrderId: "o2", shopifyOrderName: "#9002", shopifyLineItemId: "gid://shopify/LineItem/9002", stockxOrderNumber: C, stockxStatus: "ORDERED" },
    });
    expect((await shLink(C)).ok).toBe(false);
  });
});

describe("double-link cleanup: releasing ONE row of a shared number", () => {
  beforeEach(async () => {
    await seedShopify();
    await seedGalaxus();
  });

  it("markTerminal with rowId frees the losing link only; the winner keeps the buy; idempotent", async () => {
    // Legacy data: the same buy sits on a Shopify line and on a Galaxus line.
    expect((await gxLink(A)).ok).toBe(true);
    await mem.prisma.orderMatch.create({
      data: { shopifyOrderId: SH.orderId, shopifyOrderName: SH.name, shopifyLineItemId: SH.lineItemId, stockxOrderNumber: A, stockxOrderId: A, stockxStatus: "ORDERED", matchType: "STOCKX_AUTO_CHECKOUT" },
    });
    const loser = mem.tables.orderMatch.rows[0]!;
    const link = { source: "shopify" as const, orderRef: SH.name, product: "", size: "42", stockxOrderNumber: A, stockxStatus: "ORDERED", manual: false };
    await markTerminal(link, "CANCELLED", { rowId: loser.id });
    await markTerminal(link, "CANCELLED", { rowId: loser.id });
    expect(mem.tables.orderMatch.rows[0]!.stockxStatus).toBe("CANCELLED");
    expect(mem.tables.galaxusStockxMatch.rows[0]!.stockxStatus).toBe("ORDERED");
    expect(mem.tables.stxPurchaseUnit.rows.filter((u) => u.stockxOrderId === A && !u.cancelledAt)).toHaveLength(1);
    // The Shopify line is "to buy" again for the cancel re-buy sweep (terminal link, no live buy).
    expect(await lineLinkState(SH.lineItemId)).toBe("cancelled");
  });
});

// ---------------------------------------------------------------------------------------------
// Shopify only: relink sweep and status spellings
// ---------------------------------------------------------------------------------------------
describe("shopify: operator override and plan selector", () => {
  beforeEach(seedShopify);

  it("replaceLiveLink replaces a live buy on purpose and wipes the old parcel", async () => {
    await shLink(A);
    await mem.prisma.orderMatch.update({ where: { shopifyLineItemId: SH.lineItemId }, data: { ...tracking(A), stockxStatus: "IN_TRANSIT" } });
    expect((await shLink(B)).surplus).toBe(true);
    expect((await shLink(B, { replaceLiveLink: true })).ok).toBe(true);
    expect(shopify.row()).toMatchObject({ stockxOrderNumber: B, stockxStatus: "ORDERED", stockxAwb: null, stockxChainId: null });
  });

  it("normal Shopify buy plan: an order whose only buy is cancelled is NOT in it (the cancel re-buy paths own it)", async () => {
    // A second path here would allow a double buy during the checkout window: the cancelled lines go through
    // attemptCancelRebuy (ops-alert cron), the cancel sweep and the supervisor rebuy queue, all keyed per line.
    const plan = async () =>
      (
        await selectBuyCandidates({
          force: true,
          persist: false,
          loadLine: async () => ({ sku: "DD1391-100", sizeEU: "42", title: "Nike Dunk Low", saleChf: 150, shopifyLineItemId: SH.lineItemId }),
        })
      ).candidates.map((c) => c.orderName);
    await shLink(A);
    expect(await plan()).toEqual([]);
    await shopify.mail("cancel", A);
    expect(await plan()).toEqual([]);
    // The cancel re-buy queue (supervisor) sees it, and its ledger key is the claim key the cron and the sweep use:
    // one lock for the three re-buy paths.
    const row = mem.tables.orderMatch.rows[0]!;
    const job = (await buildCancelRebuyJobs({})).find((j) => j.lineItemId === SH.lineItemId);
    expect(job?.key).toBe(rebuyClaimKey(row as any));
  });
});

describe("galaxus: batch-buy listing counts only LIVE buys", () => {
  it("a cancelled / refunded match no longer hides the line; a live one still does; the SQL excludes dead links", async () => {
    await seedGalaxus();
    const seen: string[] = [];
    mem.onRaw((sql) => {
      seen.push(sql);
      return [{ orderDbId: GX.dbId, galaxusOrderId: GX.ref, orderDate: daysAgo(3), lineId: GX.lineId }];
    });
    const listed = async () => (await listUnboughtGalaxusStxCandidates({ limit: 5 })).map((c) => c.lineId);
    expect(await listed()).toEqual([GX.lineId]); // never bought
    await gxLink(A);
    expect(await listed()).toEqual([]); // live buy
    await galaxus.mail("cancel", A);
    expect(await listed()).toEqual([GX.lineId]); // to buy again
    await gxLink(B);
    expect(await listed()).toEqual([]);
    expect(seen[0]).toMatch(/!~\*\s*'\(cancel\|refund\)'/); // the SQL pre-filter ignores dead links too
  });

  it("a line whose quantity Galaxus brought down to 0 is never bought, even with only a cancelled link", async () => {
    await seedGalaxus({ qty: 0 });
    mem.onRaw(() => [{ orderDbId: GX.dbId, galaxusOrderId: GX.ref, orderDate: daysAgo(3), lineId: GX.lineId }]);
    const listed = async () => (await listUnboughtGalaxusStxCandidates({ limit: 5 })).map((c) => c.lineId);
    expect(await listed()).toEqual([]);
    await gxLink(A);
    await galaxus.mail("cancel", A);
    expect(await listed()).toEqual([]);
  });
});

describe("shopify: relink sweep sees every cancelled spelling", () => {
  beforeEach(seedShopify);

  it("a line cancelled as 'canceled_by_seller' is relinked to the fresh buy of the same pair (dry run)", async () => {
    await shLink(A);
    await mem.prisma.orderMatch.update({ where: { shopifyLineItemId: SH.lineItemId }, data: { stockxStatus: "canceled_by_seller", stockxPurchaseDate: daysAgo(5) } });
    edge.lists.PENDING = [
      {
        orderNumber: B,
        orderId: `order-${B}`,
        chainId: `chain-${B}`,
        creationDate: new Date().toISOString(),
        amount: 100,
        localizedSizeTitle: "42",
        localizedSizeType: "EU",
        state: { statusKey: "PENDING" },
        productVariant: { id: "v", styleId: "DD1391-100", product: { title: "Nike Dunk Low", styleId: "DD1391-100", urlKey: "nike-dunk-low" } },
      },
    ];
    const res = await runRelinkCancelledStockxBuys({ dryRun: true });
    expect(res.candidates).toBe(1);
    expect(res.wouldLink).toEqual([{ order: SH.name, stockx: B }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Refresh oldest first
// ---------------------------------------------------------------------------------------------
describe("refresh oldest first: every open link is re-read within a few runs", () => {
  it("galaxus: the longest-unrefreshed open links are in every run even when they are not among the recent ones", async () => {
    await seedGalaxus({ qty: 1 });
    // 30 open links, order dates spread over 30 days. The 6 OLDEST orders are the ones nobody refreshed for a week.
    for (let i = 0; i < 30; i += 1) {
      const lineId = `l-${i}`;
      await mem.prisma.galaxusOrder.create({
        data: { id: `o-${i}`, galaxusOrderId: `GX-${2000 + i}`, orderDate: daysAgo(i + 1), deliveryType: "direct_delivery", cancelledAt: null, archivedAt: null },
      });
      await mem.prisma.galaxusOrderLine.create({ data: { id: lineId, orderId: `o-${i}`, lineNumber: 1, quantity: 1, gtin: GX.gtin } });
      await mem.prisma.galaxusStockxMatch.create({
        data: {
          galaxusOrderId: `o-${i}`,
          galaxusOrderRef: `GX-${2000 + i}`,
          galaxusOrderDate: daysAgo(i + 1),
          galaxusOrderLineId: lineId,
          unitIndex: 0,
          stockxOrderNumber: `03-OPEN${String(i).padStart(6, "0")}`,
          stockxStatus: "IN_TRANSIT",
          stockxAwb: i >= 24 ? "1Z999AA10123456784" : null, // the oldest ones even have a parcel already
          updatedAt: i >= 24 ? daysAgo(10 - (i - 24)) : new Date(),
        },
      });
    }
    // Terminal and delivered links are never picked, however old.
    await mem.prisma.galaxusStockxMatch.create({
      data: { galaxusOrderId: "o-29", galaxusOrderLineId: "l-29", unitIndex: 1, galaxusOrderDate: daysAgo(30), stockxOrderNumber: "03-DEAD000001", stockxStatus: "canceled_by_seller", updatedAt: daysAgo(40) },
    });
    await mem.prisma.galaxusStockxMatch.create({
      data: { galaxusOrderId: "o-28", galaxusOrderLineId: "l-28", unitIndex: 1, galaxusOrderDate: daysAgo(29), stockxOrderNumber: "03-DONE000001", stockxStatus: "DELIVERED", updatedAt: daysAgo(40) },
    });

    const picked = (await selectGalaxusAwbCandidates({ since: daysAgo(60), limit: 4, includeFulfilled: false })).map((r: any) => r.stockxOrderNumber);
    expect(picked).toHaveLength(4);
    // 2 slots (half) go to the oldest refresh, whatever the order date: l-24 refreshed 10 days ago, l-25 9 days ago.
    expect(picked.slice(0, 2)).toEqual(["03-OPEN000024", "03-OPEN000025"]);
    expect(picked).not.toContain("03-DEAD000001");
    expect(picked).not.toContain("03-DONE000001");

    // Re-reading them moves them to the back: the next run takes the next two.
    await mem.prisma.galaxusStockxMatch.updateMany({ where: { stockxOrderNumber: { in: picked } }, data: { stockxStatus: "IN_TRANSIT" } });
    const next = (await selectGalaxusAwbCandidates({ since: daysAgo(60), limit: 4, includeFulfilled: false })).map((r: any) => r.stockxOrderNumber);
    expect(next.slice(0, 2)).toEqual(["03-OPEN000026", "03-OPEN000027"]);
  });

  it("shopify: same rule on OrderMatch", async () => {
    for (let i = 0; i < 30; i += 1) {
      await mem.prisma.orderMatch.create({
        data: {
          shopifyOrderId: `o-${i}`,
          shopifyOrderName: `#${3000 + i}`,
          shopifyLineItemId: `li-${i}`,
          shopifyCreatedAt: daysAgo(i + 1),
          stockxOrderNumber: `03-OPEN${String(i).padStart(6, "0")}`,
          stockxChainId: `c-${i}`,
          stockxOrderId: `id-${i}`,
          stockxStatus: "IN_TRANSIT",
          stockxAwb: i >= 24 ? "1Z999AA10123456784" : null,
          updatedAt: i >= 24 ? daysAgo(10 - (i - 24)) : new Date(),
        },
      });
    }
    await mem.prisma.orderMatch.create({
      data: { shopifyOrderId: "o-d", shopifyOrderName: "#3999", shopifyLineItemId: "li-d", shopifyCreatedAt: daysAgo(30), stockxOrderNumber: "03-DEAD000001", stockxChainId: "c", stockxOrderId: "i", stockxStatus: "Refund Issued", updatedAt: daysAgo(40) },
    });
    const picked = (await selectAwbCandidates({ since: daysAgo(60), limit: 4, includeFulfilled: false })).map((r) => r.stockxOrderNumber);
    expect(picked).toHaveLength(4);
    expect(picked.slice(0, 2)).toEqual(["03-OPEN000024", "03-OPEN000025"]);
    expect(picked).not.toContain("03-DEAD000001");
  });
});

describe("refresh queue: a link that cannot be read must not hold the 'oldest' half for ever", () => {
  const backoffRow = (scope: string, id: string) =>
    mem.tables.stockxOrderAlert.rows.find((r) => r.scope === scope && r.alertType === REFRESH_BACKOFF_TYPE && r.refKey === id);
  const ageBackoff = (scope: string, id: string) => {
    const row = backoffRow(scope, id)!;
    const d = JSON.parse(row.detail);
    row.detail = JSON.stringify({ ...d, nextAt: Date.now() - 1000 });
  };
  const okOrder = (num: string) => edge.orders.set(`order-${num}`, galaxus.orderPayload("IN_TRANSIT"));
  const numOf = (i: number) => `03-LINK${String(i).padStart(6, "0")}`;

  it("backoff grows 15 min, 30 min, 1 h ... and stops at 24 h", () => {
    expect([1, 2, 3, 4].map(refreshBackoffMs)).toEqual([15 * 60_000, 30 * 60_000, 60 * 60_000, 120 * 60_000]);
    expect(refreshBackoffMs(20)).toBe(24 * 3_600_000);
    expect(refreshBackoffMs(0)).toBe(15 * 60_000);
  });

  it("galaxus: a failing link is retried with a growing delay, the others rotate, a success clears it", async () => {
    await seedGalaxus({ qty: 1 });
    for (let i = 0; i < 6; i += 1) {
      await mem.prisma.galaxusOrder.create({
        data: { id: `o-${i}`, galaxusOrderId: `GX-${2000 + i}`, orderDate: daysAgo(i + 1), deliveryType: "direct_delivery", cancelledAt: null, archivedAt: null },
      });
      await mem.prisma.galaxusOrderLine.create({ data: { id: `l-${i}`, orderId: `o-${i}`, lineNumber: 1, quantity: 1, gtin: GX.gtin } });
      await mem.prisma.galaxusStockxMatch.create({
        data: {
          galaxusOrderId: `o-${i}`, galaxusOrderRef: `GX-${2000 + i}`, galaxusOrderDate: daysAgo(i + 1), galaxusOrderLineId: `l-${i}`, unitIndex: 0,
          stockxOrderNumber: numOf(i), stockxStatus: "IN_TRANSIT",
          // link 0 is the poison pill: no chain / order id and StockX never finds it. Others are readable.
          ...(i === 0 ? {} : { stockxChainId: `chain-${i}`, stockxOrderId: `order-${numOf(i)}` }),
          updatedAt: daysAgo(12 - i), // 0 is the oldest
        },
      });
      if (i > 0) okOrder(numOf(i));
    }
    const pick = async () =>
      (await selectGalaxusAwbCandidates({ since: daysAgo(60), limit: 4, includeFulfilled: false })).map((r: any) => r.stockxOrderNumber);
    const P = mem.tables.galaxusStockxMatch.rows.find((r) => r.stockxOrderNumber === numOf(0))!;

    expect((await pick()).slice(0, 2)).toEqual([numOf(0), numOf(1)]);
    await runGalaxusAwbBackfill({ token: "tok", days: 45, limit: 4 });
    const first = JSON.parse(backoffRow("galaxus", P.id)!.detail);
    expect(first.fails).toBe(1);
    expect(first.nextAt - Date.now()).toBeGreaterThan(14 * 60_000);
    // A failed read must NOT make the stale status look fresh (ops alerts read updatedAt as "read recently").
    expect(P.updatedAt.getTime()).toBeLessThan(Date.now() - 11 * 86_400_000);

    // Waiting: the poison link is out of both pools, the next-oldest links take the slots.
    const waiting = await pick();
    expect(waiting).not.toContain(numOf(0));
    // (the run also read the 2 most recent links: the longest-unrefreshed ones left are 4 and 5)
    expect(waiting.slice(0, 2)).toEqual([numOf(4), numOf(5)]);

    // Backoff over: it is tried again (still failing), the delay doubles.
    ageBackoff("galaxus", P.id);
    expect((await pick())[0]).toBe(numOf(0));
    await runGalaxusAwbBackfill({ token: "tok", days: 45, limit: 4 });
    const second = JSON.parse(backoffRow("galaxus", P.id)!.detail);
    expect(second.fails).toBe(2);
    expect(second.nextAt - Date.now()).toBeGreaterThan(29 * 60_000);

    // StockX can read it now: it is written, rotates like the others and the backoff is gone.
    ageBackoff("galaxus", P.id);
    await mem.prisma.galaxusStockxMatch.update({ where: { id: P.id }, data: { stockxChainId: "chain-0", stockxOrderId: `order-${numOf(0)}` } });
    okOrder(numOf(0));
    await runGalaxusAwbBackfill({ token: "tok", days: 45, limit: 4 });
    expect(backoffRow("galaxus", P.id)).toBeUndefined();
    expect(mem.tables.galaxusStockxMatch.rows.find((r) => r.id === P.id)!.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("an auth failure or a relink during the read is not the link's fault: no backoff", async () => {
    await seedGalaxus({ qty: 1 });
    await mem.prisma.galaxusStockxMatch.create({
      data: {
        galaxusOrderId: GX.dbId, galaxusOrderRef: GX.ref, galaxusOrderDate: daysAgo(2), galaxusOrderLineId: GX.lineId, unitIndex: 0,
        stockxOrderNumber: numOf(7), stockxStatus: "IN_TRANSIT", stockxChainId: "chain-7", stockxOrderId: `order-${numOf(7)}`, updatedAt: daysAgo(5),
      },
    });
    okOrder(numOf(7));
    edge.onFetch = async () => {
      // The line is re-bought while the backfill waits for StockX.
      await mem.prisma.galaxusStockxMatch.updateMany({ where: { galaxusOrderLineId: GX.lineId }, data: { stockxOrderNumber: "03-REBOUGHT01" } });
    };
    const run = await runGalaxusAwbBackfill({ token: "tok", days: 45, limit: 4 });
    expect(run.items.some((i: { error?: string | null }) => String(i.error).includes("relinked_during_refresh"))).toBe(true);
    expect(mem.tables.stockxOrderAlert.rows.filter((r) => r.alertType === REFRESH_BACKOFF_TYPE)).toHaveLength(0);
  });

  it("shopify: same rule on OrderMatch", async () => {
    for (let i = 0; i < 6; i += 1) {
      await mem.prisma.orderMatch.create({
        data: {
          shopifyOrderId: `o-${i}`, shopifyOrderName: `#${3000 + i}`, shopifyLineItemId: `li-${i}`, shopifyCreatedAt: daysAgo(i + 1),
          stockxOrderNumber: numOf(i), stockxChainId: `chain-${i}`, stockxOrderId: `order-${numOf(i)}`, stockxStatus: "IN_TRANSIT",
          updatedAt: daysAgo(12 - i),
        },
      });
      if (i > 0) okOrder(numOf(i)); // link 0 is unknown to StockX
    }
    const pick = async () =>
      (await selectAwbCandidates({ since: daysAgo(60), limit: 4, includeFulfilled: false })).map((r) => r.stockxOrderNumber);
    const P = mem.tables.orderMatch.rows.find((r) => r.stockxOrderNumber === numOf(0))!;
    expect((await pick()).slice(0, 2)).toEqual([numOf(0), numOf(1)]);
    await runAwbBackfill({ token: "tok", days: 45, limit: 4 });
    expect(JSON.parse(backoffRow("shopify", P.id)!.detail).fails).toBe(1);
    expect(P.updatedAt.getTime()).toBeLessThan(Date.now() - 11 * 86_400_000);
    const waiting = await pick();
    expect(waiting).not.toContain(numOf(0));
    expect(waiting.slice(0, 2)).toEqual([numOf(4), numOf(5)]);
    ageBackoff("shopify", P.id);
    await runAwbBackfill({ token: "tok", days: 45, limit: 4 });
    expect(JSON.parse(backoffRow("shopify", P.id)!.detail).fails).toBe(2);
    ageBackoff("shopify", P.id);
    okOrder(numOf(0));
    await runAwbBackfill({ token: "tok", days: 45, limit: 4 });
    expect(backoffRow("shopify", P.id)).toBeUndefined();
  });
});
