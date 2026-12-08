import { prisma } from "@/app/lib/prisma";
import { mergeLineItemCustomAttributes, parseShopifyLineItemDelivery } from "@/app/lib/shopifyLineItemDelivery";
import { awbLookupCandidates } from "@/app/lib/stockxInboundHomeRoutes";
import { computeShipmentCoverageForOrders, loadDelrShipmentIdsForOrders, loadShipmentItemsForOrders } from "@/galaxus/warehouse/shipmentLineCoverage";
import { isServiceLine, lineStage } from "@/lib/sav/orderFacts";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { detectShopifyExpress } from "@/lib/stockxAutoCheckout/detectShopifyExpress";
import type { ShippingLineInput, ShippingSnapshot, ShippingSource, UnitSupply } from "@/lib/warehouse/shipping";

/**
 * The channel side of the shipping screen: every line still to ship, on the shop and the two marketplaces,
 * with what we know about the purchase made for each unit. Read-only: queries only.
 */

/** Older orders are not "to ship" any more: they are cases to close, handled elsewhere. */
export const SHIPPING_WINDOW_DAYS = 60;
const CACHE_MS = 60_000;
const SHOP_PAGE = 30;
const SHOP_MAX_PAGES = 12;
const DAY = 86_400_000;

const text = (v: unknown): string | null => String(v ?? "").trim() || null;
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
const gtinOf = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return /^\d{8,14}$/.test(s) ? s : null;
};

export type PurchaseLink = {
  stockxStatus: string | null;
  matchType: string | null;
  stockxOrderNumber: string | null;
  tracking: string | null;
  eta: Date | null;
  lastMilestoneKey?: string | null;
  localStockLotId?: string | null;
};

const NOT_BOUGHT: UnitSupply = { stage: "NOT_BOUGHT", tracking: null, supplierRef: null, eta: null };

/** One purchase link → where the pair of that unit stands. The same reading as the customer service file. */
export function supplyFromLink(link: PurchaseLink | null | undefined): UnitSupply {
  if (!link) return NOT_BOUGHT;
  const manual = /^MANUAL-/i.test(String(link.stockxOrderNumber ?? "")) || String(link.stockxStatus ?? "").toUpperCase() === "MANUAL";
  const stage = manual
    ? "IN_STOCK"
    : lineStage(
        { currentQuantity: 1, unfulfilledQuantity: 1 },
        {
          shopifyLineItemId: "",
          stockxStatus: link.stockxStatus,
          matchType: link.matchType,
          stockxOrderNumber: link.stockxOrderNumber,
          lastMilestoneKey: link.lastMilestoneKey ?? null,
          stockxLatestEstimatedDelivery: link.eta,
          localStockLotId: link.localStockLotId ?? null,
        }
      );
  if (stage === "REMOVED" || stage === "SHIPPED") return NOT_BOUGHT;
  return {
    stage,
    tracking: stage === "IN_STOCK" ? null : text(link.tracking),
    supplierRef: stage === "IN_STOCK" ? null : text(link.stockxOrderNumber),
    eta: stage === "BOUGHT" ? iso(link.eta) : null,
  };
}

/** A marketplace line not sourced from StockX names its supplier in the first part of its offer key. */
export function otherSupplier(line: { providerKey: string | null; supplierPid: string | null; supplierVariantId: string | null }): string | null {
  const keys = [line.providerKey, line.supplierPid, line.supplierVariantId].map((k) => String(k ?? "").trim()).filter(Boolean);
  if (!keys.length || keys.some((k) => /^stx_/i.test(k))) return null;
  const prefix = /^([A-Za-z]{2,6})_/.exec(keys[0])?.[1];
  return prefix ? prefix.toUpperCase() : null;
}

const repeat = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: Math.max(0, Math.min(99, n)) }, (_, i) => make(i));

// ───────────────────────────── Shop ─────────────────────────────

export const OPEN_ORDERS_QUERY = /* GraphQL */ `
query ShippingOpenOrders($query: String!, $cursor: String) {
  orders(first: ${SHOP_PAGE}, after: $cursor, query: $query, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      createdAt
      cancelledAt
      displayFinancialStatus
      shippingAddress { name countryCodeV2 }
      shippingLines(first: 3) { nodes { title isRemoved } }
      lineItems(first: 12) {
        nodes {
          id
          title
          variantTitle
          sku
          unfulfilledQuantity
          requiresShipping
          image { url }
          variant { barcode }
          customAttributes { key value }
          lineItemGroup { customAttributes { key value } }
        }
      }
    }
  }
}`;

type Attr = { key: string; value: string | null };
export type ShopOrderNode = {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  displayFinancialStatus: string | null;
  shippingAddress: { name: string | null; countryCodeV2: string | null } | null;
  shippingLines: { nodes: Array<{ title: string | null; isRemoved: boolean | null }> } | null;
  lineItems: {
    nodes: Array<{
      id: string;
      title: string;
      variantTitle: string | null;
      sku: string | null;
      unfulfilledQuantity: number | null;
      requiresShipping: boolean | null;
      image: { url: string } | null;
      variant: { barcode: string | null } | null;
      customAttributes: Attr[] | null;
      lineItemGroup: { customAttributes: Attr[] | null } | null;
    }>;
  };
};

const NOT_TO_SHIP = new Set(["REFUNDED", "VOIDED"]);

export function shopLines(orders: ShopOrderNode[], links: Map<string, PurchaseLink>): ShippingLineInput[] {
  const out: ShippingLineInput[] = [];
  for (const order of orders) {
    if (order.cancelledAt || NOT_TO_SHIP.has(String(order.displayFinancialStatus ?? ""))) continue;
    const titles = (order.shippingLines?.nodes ?? []).filter((s) => !s.isRemoved).map((s) => s.title);
    for (const li of order.lineItems.nodes) {
      const open = Number(li.unfulfilledQuantity ?? 0);
      const link = links.get(li.id) ?? null;
      if (open <= 0 || li.requiresShipping === false || isServiceLine(li.title, link)) continue;
      const delivery = parseShopifyLineItemDelivery({ customAttributes: mergeLineItemCustomAttributes(li.customAttributes, li.lineItemGroup?.customAttributes) });
      out.push({
        channel: "SHOPIFY",
        channelLabel: "Shopify",
        orderRef: order.name,
        orderKey: order.id,
        lineRef: li.id,
        productName: li.title,
        sizeLabel: text(li.variantTitle),
        gtin: gtinOf(li.variant?.barcode),
        sku: text(li.sku),
        imageUrl: li.image?.url ?? null,
        customerName: text(order.shippingAddress?.name),
        countryCode: text(order.shippingAddress?.countryCodeV2),
        express: detectShopifyExpress({ deliveryMode: delivery.deliveryMode, deliveryModeLabel: delivery.deliveryModeLabel, shippingLineTitles: titles }),
        orderDate: order.createdAt,
        labelScreen: "/scan",
        // The purchase link covers one unit; further units of the same line have none.
        units: repeat(open, (i) => (i === 0 ? supplyFromLink(link) : NOT_BOUGHT)),
      });
    }
  }
  return out;
}

async function loadShop(since: Date, warnings: string[]): Promise<ShippingLineInput[]> {
  const query = `status:open AND (fulfillment_status:unshipped OR fulfillment_status:partial) AND created_at:>=${since.toISOString().slice(0, 10)}`;
  const orders: ShopOrderNode[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < SHOP_MAX_PAGES; page += 1) {
    const { data, errors }: { data?: { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ShopOrderNode[] } }; errors?: unknown[] } =
      await shopifyGraphQL(OPEN_ORDERS_QUERY, { query, cursor }, { estimatedQueryCost: 450, maxAttempts: 4, signal: AbortSignal.timeout(25_000) });
    if (errors?.length || !data?.orders) throw new Error("la boutique n'a pas répondu");
    orders.push(...data.orders.nodes);
    cursor = data.orders.pageInfo.endCursor;
    if (!data.orders.pageInfo.hasNextPage) break;
    if (page === SHOP_MAX_PAGES - 1) warnings.push(`Shopify : seules les ${orders.length} commandes les plus anciennes de la période sont listées.`);
  }
  const lineIds = orders.flatMap((o) => o.lineItems.nodes.map((l) => l.id));
  const matches = lineIds.length
    ? await prisma.orderMatch.findMany({
        where: { shopifyLineItemId: { in: lineIds } },
        select: {
          shopifyLineItemId: true,
          stockxStatus: true,
          matchType: true,
          stockxOrderNumber: true,
          stockxAwb: true,
          stockxEstimatedDelivery: true,
          stockxLatestEstimatedDelivery: true,
          lastMilestoneKey: true,
          localStockLotId: true,
        },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const links = new Map<string, PurchaseLink>(
    matches.map((m) => [
      m.shopifyLineItemId,
      {
        stockxStatus: m.stockxStatus,
        matchType: m.matchType,
        stockxOrderNumber: m.stockxOrderNumber,
        tracking: m.stockxAwb,
        eta: m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery,
        lastMilestoneKey: m.lastMilestoneKey,
        localStockLotId: m.localStockLotId,
      },
    ])
  );
  return shopLines(orders, links);
}

// ───────────────────────────── Galaxus ─────────────────────────────

async function loadGalaxus(since: Date): Promise<ShippingLineInput[]> {
  const orders = await prisma.galaxusOrder.findMany({
    where: { orderDate: { gte: since }, cancelledAt: null, archivedAt: null, deliveryType: { in: ["direct_delivery", "warehouse_delivery"] } },
    select: {
      id: true,
      galaxusOrderId: true,
      orderNumber: true,
      orderDate: true,
      deliveryType: true,
      expressDelivery: true,
      recipientName: true,
      customerName: true,
      recipientCountryCode: true,
      customerCountryCode: true,
      lines: {
        select: {
          id: true,
          productName: true,
          size: true,
          gtin: true,
          supplierSku: true,
          buyerPid: true,
          supplierPid: true,
          providerKey: true,
          supplierVariantId: true,
          quantity: true,
          warehouseMarkedShippedAt: true,
          stockxMatches: {
            select: { unitIndex: true, stockxOrderNumber: true, stockxStatus: true, matchType: true, stockxAwb: true, stockxEstimatedDelivery: true, stockxLatestEstimatedDelivery: true },
          },
          externalBuys: { where: { cancelledAt: null }, select: { unitIndex: true, supplierOrderNumber: true, trackingNumber: true, etaMax: true } },
        },
      },
    },
  });
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const refs = orders.map((o) => o.galaxusOrderId);
  const [delr, items, purchases] = await Promise.all([
    loadDelrShipmentIdsForOrders(ids, refs),
    loadShipmentItemsForOrders(ids),
    prisma.stxPurchaseUnit.findMany({
      where: { galaxusOrderId: { in: refs }, cancelledAt: null, stockxOrderNumber: { not: null } },
      select: { galaxusOrderId: true, gtin: true, stockxOrderNumber: true, awb: true, etaMax: true },
    }),
  ]);
  const coverage = computeShipmentCoverageForOrders(orders, items, delr);
  const bare = (g: unknown) => String(g ?? "").replace(/^0+/, "");

  const out: ShippingLineInput[] = [];
  for (const order of orders) {
    const direct = order.deliveryType === "direct_delivery";
    const known = new Set(order.lines.flatMap((l) => l.stockxMatches.map((m) => m.stockxOrderNumber)));
    const spare = purchases.filter((p) => p.galaxusOrderId === order.galaxusOrderId && !known.has(String(p.stockxOrderNumber)));
    for (const line of order.lines) {
      const quantity = Number(line.quantity ?? 0);
      const remaining = Number(coverage[line.id]?.remaining ?? quantity);
      if (quantity <= 0 || remaining <= 0 || line.warehouseMarkedShippedAt) continue;
      const matches = new Map(line.stockxMatches.map((m) => [m.unitIndex, m]));
      const outside = new Map(line.externalBuys.map((b) => [b.unitIndex, b]));
      const supplier = otherSupplier(line);
      // What already left is taken to be the first units of the line.
      const units = repeat(remaining, (i): UnitSupply => {
        const index = quantity - remaining + i;
        const m = matches.get(index);
        if (m) {
          return supplyFromLink({
            stockxStatus: m.stockxStatus,
            matchType: m.matchType,
            stockxOrderNumber: m.stockxOrderNumber,
            tracking: m.stockxAwb,
            eta: m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery,
          });
        }
        const other = outside.get(index);
        if (other) return { stage: "BOUGHT", tracking: text(other.trackingNumber), supplierRef: text(other.supplierOrderNumber), eta: iso(other.etaMax) };
        const at = spare.findIndex((p) => bare(p.gtin) === bare(line.gtin));
        if (at >= 0) {
          const [p] = spare.splice(at, 1);
          return { stage: "BOUGHT", tracking: text(p.awb), supplierRef: text(p.stockxOrderNumber), eta: iso(p.etaMax) };
        }
        return supplier ? { stage: "OTHER_SUPPLIER", tracking: null, supplierRef: null, eta: null, supplierName: supplier } : NOT_BOUGHT;
      });
      out.push({
        channel: direct ? "GALAXUS_DIRECT" : "GALAXUS_WAREHOUSE",
        channelLabel: direct ? "Galaxus direct" : "Galaxus entrepôt",
        orderRef: text(order.orderNumber) ?? order.galaxusOrderId,
        orderKey: order.id,
        lineRef: line.id,
        productName: line.productName,
        sizeLabel: text(line.size),
        gtin: gtinOf(line.gtin),
        sku: text(line.supplierSku),
        imageUrl: null,
        customerName: text(order.recipientName) ?? text(order.customerName),
        countryCode: text(order.recipientCountryCode) ?? text(order.customerCountryCode),
        express: Boolean(order.expressDelivery),
        orderDate: order.orderDate.toISOString(),
        labelScreen: direct ? "/scan" : "/galaxus/warehouse",
        units,
      });
    }
  }
  return out;
}

// ───────────────────────────── Decathlon ─────────────────────────────

/** Accepted and paid, parcel expected from us. */
const DECATHLON_TO_SHIP = ["SHIPPING"];

async function loadDecathlon(since: Date): Promise<ShippingLineInput[]> {
  const orders = await prisma.decathlonOrder.findMany({
    where: { orderDate: { gte: since }, orderState: { in: DECATHLON_TO_SHIP } },
    select: {
      id: true,
      orderId: true,
      orderNumber: true,
      orderDate: true,
      recipientName: true,
      customerName: true,
      recipientCountryCode: true,
      customerCountryCode: true,
      lines: {
        select: {
          id: true,
          productTitle: true,
          size: true,
          gtin: true,
          supplierSku: true,
          offerSku: true,
          quantity: true,
          shipmentLines: { select: { quantity: true, shipment: { select: { shippedAt: true } } } },
          stockxMatch: {
            select: { stockxOrderNumber: true, stockxStatus: true, matchType: true, stockxAwb: true, stockxEstimatedDelivery: true, stockxLatestEstimatedDelivery: true },
          },
        },
      },
    },
  });
  const out: ShippingLineInput[] = [];
  for (const order of orders) {
    for (const line of order.lines) {
      const sent = line.shipmentLines.filter((s) => s.shipment?.shippedAt).reduce((n, s) => n + Number(s.quantity ?? 0), 0);
      const remaining = Number(line.quantity ?? 0) - sent;
      if (remaining <= 0) continue;
      const m = line.stockxMatch;
      const link = m
        ? supplyFromLink({
            stockxStatus: m.stockxStatus,
            matchType: m.matchType,
            stockxOrderNumber: m.stockxOrderNumber,
            tracking: m.stockxAwb,
            eta: m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery,
          })
        : NOT_BOUGHT;
      out.push({
        channel: "DECATHLON",
        channelLabel: "Decathlon",
        orderRef: text(order.orderNumber) ?? order.orderId,
        orderKey: order.id,
        lineRef: line.id,
        productName: line.productTitle ?? "Article",
        sizeLabel: text(line.size),
        gtin: gtinOf(line.gtin),
        sku: text(line.supplierSku) ?? text(line.offerSku),
        imageUrl: null,
        customerName: text(order.recipientName) ?? text(order.customerName),
        countryCode: text(order.recipientCountryCode) ?? text(order.customerCountryCode),
        express: false,
        orderDate: order.orderDate.toISOString(),
        labelScreen: "/scan",
        units: repeat(remaining, (i) => (i === 0 ? link : NOT_BOUGHT)),
      });
    }
  }
  return out;
}

// ───────────────────────────── Source ─────────────────────────────

let cache: { at: number; snapshot: Promise<ShippingSnapshot> } | null = null;

/** A channel that cannot be read is named on the screen; the others are still listed. */
export async function loadShippingSnapshot(now: number = Date.now()): Promise<ShippingSnapshot> {
  const since = new Date(now - SHIPPING_WINDOW_DAYS * DAY);
  const warnings: string[] = [];
  const guard = (label: string, run: Promise<ShippingLineInput[]>) =>
    run.catch((err) => {
      console.warn(`[shipping] ${label}:`, (err as Error)?.message ?? err);
      warnings.push(`${label} : commandes illisibles pour le moment, elles manquent dans la liste.`);
      return [] as ShippingLineInput[];
    });
  const parts = await Promise.all([
    guard("Shopify", loadShop(since, warnings)),
    guard("Galaxus", loadGalaxus(since)),
    guard("Decathlon", loadDecathlon(since)),
  ]);
  return { lines: parts.flat(), warnings, at: new Date(now).toISOString() };
}

export const shippingSource: ShippingSource = {
  list(opts) {
    // Every open page and every scan asks the same question: one read a minute answers them all.
    if (opts?.fresh || !cache || Date.now() - cache.at > CACHE_MS) {
      const snapshot = loadShippingSnapshot();
      cache = { at: Date.now(), snapshot };
      snapshot.then(
        (s) => s.warnings.length && cache?.snapshot === snapshot && (cache = null),
        () => cache?.snapshot === snapshot && (cache = null)
      );
    }
    return cache.snapshot;
  },
  trackingKeys: (code) => awbLookupCandidates(code),
};
