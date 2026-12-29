import { prisma } from "@/app/lib/prisma";
import { mergeLineItemCustomAttributes, parseShopifyLineItemDelivery } from "@/app/lib/shopifyLineItemDelivery";
import { isServiceLine } from "@/lib/sav/orderFacts";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { toOrderGid } from "@/lib/shopifyInStockLive";
import { detectShopifyExpress } from "@/lib/stockxAutoCheckout/detectShopifyExpress";
import { listSeenLeaving, listUnsettledUnits, type BookDb, type SeenLeaving } from "../book";
import { leavingOrder } from "../rules";
import { NO_SUPPLY, type UnitObservation } from "../types";
import { gtinOf, repeat, supplyFromLink, text, windowStart, type FeederResult, type PurchaseLink } from "./common";

/**
 * The shop's door. Two readings a pass: the orders still open (one page after another), then the units of the
 * book the open list no longer shows, asked for one by one (shipped? cancelled? article removed?). Read-only.
 */

const PAGE = 30;
const MAX_PAGES = 12;

const ORDER_FIELDS = /* GraphQL */ `
  id
  name
  createdAt
  cancelledAt
  closed
  displayFinancialStatus
  displayFulfillmentStatus
  shippingAddress { name countryCodeV2 }
  shippingLines(first: 3) { nodes { title isRemoved } }
  fulfillments(first: 5) { status trackingInfo(first: 2) { number } }
  lineItems(first: 20) {
    nodes {
      id
      title
      variantTitle
      sku
      currentQuantity
      unfulfilledQuantity
      requiresShipping
      image { url }
      variant { barcode }
      customAttributes { key value }
      lineItemGroup { customAttributes { key value } }
    }
  }`;

export const OPEN_ORDERS_QUERY = /* GraphQL */ `
query OrderBookOpenOrders($query: String!, $cursor: String) {
  orders(first: ${PAGE}, after: $cursor, query: $query, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { ${ORDER_FIELDS} }
  }
}`;

export const ORDERS_BY_ID_QUERY = /* GraphQL */ `
query OrderBookOrders($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Order { ${ORDER_FIELDS} } }
}`;

type Attr = { key: string; value: string | null };
export type ShopOrderNode = {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  /** Archived in the shop's admin. The shop archives by itself only what is fulfilled: an archived order with units left was closed by a person. */
  closed?: boolean | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus?: string | null;
  shippingAddress: { name: string | null; countryCodeV2: string | null } | null;
  shippingLines: { nodes: Array<{ title: string | null; isRemoved: boolean | null }> } | null;
  fulfillments?: Array<{ status: string | null; trackingInfo: Array<{ number: string | null }> | null }> | null;
  lineItems: {
    nodes: Array<{
      id: string;
      title: string;
      variantTitle: string | null;
      sku: string | null;
      currentQuantity?: number | null;
      unfulfilledQuantity: number | null;
      requiresShipping: boolean | null;
      image: { url: string } | null;
      variant: { barcode: string | null } | null;
      customAttributes: Attr[] | null;
      lineItemGroup: { customAttributes: Attr[] | null } | null;
    }>;
  };
};

const DEAD = new Set(["REFUNDED", "VOIDED"]);

/**
 * Pure: one order as the shop shows it → one observation per unit. Units already sent are the ones the desk sent (without
 * that, the first of the line); the purchase link covers the first unit still open (the link knows one pair).
 */
export function shopifyUnits(orders: ShopOrderNode[], links: Map<string, PurchaseLink>, seen: SeenLeaving = new Map()): UnitObservation[] {
  const out: UnitObservation[] = [];
  for (const order of orders) {
    const dead = Boolean(order.cancelledAt) || DEAD.has(String(order.displayFinancialStatus ?? ""));
    const titles = (order.shippingLines?.nodes ?? []).filter((s) => !s.isRemoved).map((s) => s.title);
    const outTracking = (order.fulfillments ?? []).filter((f) => f.status !== "CANCELLED").flatMap((f) => f.trackingInfo ?? []).map((t) => text(t.number)).find(Boolean) ?? null;
    for (const li of order.lineItems.nodes) {
      const link = links.get(li.id) ?? null;
      if (li.requiresShipping === false || isServiceLine(li.title, link)) continue;
      const open = Math.max(0, Number(li.unfulfilledQuantity ?? 0));
      const current = Math.max(open, Number(li.currentQuantity ?? open));
      if (current <= 0 && !open) continue;
      const delivery = parseShopifyLineItemDelivery({ customAttributes: mergeLineItemCustomAttributes(li.customAttributes, li.lineItemGroup?.customAttributes) });
      const head = {
        channel: "SHOPIFY" as const,
        orderRef: order.name,
        orderKey: order.id,
        channelOrderId: /\/(\d+)$/.exec(order.id)?.[1] ?? null,
        lineRef: li.id,
        productName: li.title,
        sizeLabel: text(li.variantTitle),
        gtin: gtinOf(li.variant?.barcode),
        sku: text(li.sku),
        imageUrl: li.image?.url ?? null,
        customerName: text(order.shippingAddress?.name),
        countryCode: text(order.shippingAddress?.countryCodeV2),
        express: detectShopifyExpress({ deliveryMode: delivery.deliveryMode, deliveryModeLabel: delivery.deliveryModeLabel, shippingLineTitles: titles }),
        orderedAt: new Date(order.createdAt),
      };
      const sent = current - open;
      const leaving = leavingOrder(current, seen.get(li.id));
      const isSent = new Set(leaving.slice(0, sent));
      const firstOpen = Math.min(...leaving.slice(sent));
      out.push(
        ...repeat(current, (i): UnitObservation => {
          if (isSent.has(i)) return { ...head, unitIndex: i, channelState: "CONFIRMED", channelNote: null, outTracking, supply: NO_SUPPLY };
          if (dead) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: order.cancelledAt ? "Commande annulée." : "Commande remboursée.", outTracking: null, supply: NO_SUPPLY };
          if (order.closed) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: "Commande archivée dans Shopify sans expédition.", outTracking: null, supply: NO_SUPPLY };
          return { ...head, unitIndex: i, channelState: "OPEN", channelNote: null, outTracking: null, supply: i === firstOpen ? supplyFromLink(link) : NO_SUPPLY };
        })
      );
    }
  }
  return out;
}

/** What the book already knows of a unit: enough to speak of it when the shop no longer lists its line. */
export type KnownShopUnit = Pick<
  UnitObservation,
  "orderRef" | "orderKey" | "channelOrderId" | "productName" | "sizeLabel" | "gtin" | "sku" | "imageUrl" | "customerName" | "countryCode" | "express" | "orderedAt"
>;

/**
 * The units of a line the shop no longer has (quantity lowered, article removed) are cancelled. A cancelled or refunded
 * order brings every line to quantity 0, so no unit of it is observed at all: the book's own copy of the unit speaks for
 * it (#8012 and #8137, refunded 16 and 20.12, stayed « à acheter » until 21.12).
 */
export function removedUnits(
  known: Array<{ lineRef: string; unitIndex: number; unit?: KnownShopUnit }>,
  seen: UnitObservation[],
  orders: Map<string, ShopOrderNode>,
  unitsByLine: Map<string, { orderKey: string }>
): UnitObservation[] {
  const present = new Set(seen.map((o) => `${o.lineRef}:${o.unitIndex}`));
  const byLine = new Map(seen.map((o) => [o.lineRef, o]));
  const out: UnitObservation[] = [];
  for (const k of known) {
    if (present.has(`${k.lineRef}:${k.unitIndex}`)) continue;
    const orderKey = unitsByLine.get(k.lineRef)?.orderKey;
    const order = orderKey ? orders.get(orderKey) : undefined;
    if (!order) continue;
    const sibling = byLine.get(k.lineRef);
    if (sibling) {
      out.push({ ...sibling, unitIndex: k.unitIndex, channelState: "CANCELLED", channelNote: "Article retiré de la commande.", outTracking: null, supply: NO_SUPPLY });
      continue;
    }
    // No unit of the line left in the shop's answer: the whole order is cancelled/refunded, or the line was emptied.
    const dead = Boolean(order.cancelledAt) || DEAD.has(String(order.displayFinancialStatus ?? ""));
    const li = order.lineItems.nodes.find((l) => l.id === k.lineRef);
    const emptied = Boolean(li) && Math.max(0, Number(li!.unfulfilledQuantity ?? 0)) === 0 && Number(li!.currentQuantity ?? 0) <= 0;
    if (!k.unit || !(dead || emptied)) continue;
    out.push({
      ...k.unit,
      channel: "SHOPIFY",
      lineRef: k.lineRef,
      unitIndex: k.unitIndex,
      channelState: "CANCELLED",
      channelNote: dead ? (order.cancelledAt ? "Commande annulée." : "Commande remboursée.") : "Article retiré de la commande.",
      outTracking: null,
      supply: NO_SUPPLY,
    });
  }
  return out;
}

async function loadLinks(lineIds: string[]): Promise<Map<string, PurchaseLink>> {
  if (!lineIds.length) return new Map();
  const matches = await prisma.orderMatch.findMany({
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
      stockxPurchaseDate: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
  return new Map(
    matches.map((m) => [
      m.shopifyLineItemId,
      {
        stockxStatus: m.stockxStatus,
        matchType: m.matchType,
        stockxOrderNumber: m.stockxOrderNumber,
        tracking: m.stockxAwb,
        eta: m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery,
        purchasedAt: m.stockxPurchaseDate ?? m.createdAt,
        lastMilestoneKey: m.lastMilestoneKey,
        localStockLotId: m.localStockLotId,
      },
    ])
  );
}

type Page = { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ShopOrderNode[] } };

async function loadOpenOrders(since: Date, warnings: string[]): Promise<ShopOrderNode[]> {
  const query = `status:open AND (fulfillment_status:unshipped OR fulfillment_status:partial) AND created_at:>=${since.toISOString().slice(0, 10)}`;
  const orders: ShopOrderNode[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data, errors }: { data?: Page | null; errors?: unknown[] } = await shopifyGraphQL<Page>(OPEN_ORDERS_QUERY, { query, cursor }, { estimatedQueryCost: 500, maxAttempts: 4, signal: AbortSignal.timeout(25_000) });
    if (errors?.length || !data?.orders) throw new Error("la boutique n'a pas répondu");
    orders.push(...data.orders.nodes);
    cursor = data.orders.pageInfo.endCursor;
    if (!data.orders.pageInfo.hasNextPage) break;
    if (page === MAX_PAGES - 1) warnings.push(`Shopify : seules les ${orders.length} commandes ouvertes les plus anciennes de la période sont lues.`);
  }
  return orders;
}

/** Orders the shop cannot answer for are absent: their units are left as they are. */
async function loadOrdersById(ids: string[]): Promise<Map<string, ShopOrderNode>> {
  const out = new Map<string, ShopOrderNode>();
  const signal = AbortSignal.timeout(20_000);
  for (let i = 0; i < ids.length && !signal.aborted; i += 20) {
    try {
      const { data, errors } = await shopifyGraphQL<{ nodes: Array<ShopOrderNode | null> }>(ORDERS_BY_ID_QUERY, { ids: ids.slice(i, i + 20) }, { estimatedQueryCost: 400, signal, maxAttempts: 2 });
      if (errors?.length || !data?.nodes) continue;
      for (const node of data.nodes) if (node?.id) out.set(node.id, node);
    } catch {
      if (signal.aborted) break;
    }
  }
  return out;
}

export async function feedShopify(db: BookDb, now: number = Date.now()): Promise<FeederResult> {
  const warnings: string[] = [];
  const seen = await listSeenLeaving(db, ["SHOPIFY"]);
  const open = await loadOpenOrders(windowStart(now), warnings);
  const openKeys = new Set(open.map((o) => o.id));

  // Units the open list no longer shows: the shop is asked what became of their order.
  const unsettled = await listUnsettledUnits(db, "SHOPIFY");
  const vanished = unsettled.filter((u) => !openKeys.has(toOrderGid(u.orderKey)));
  const askIds = [...new Set(vanished.map((u) => toOrderGid(u.orderKey)))];
  const answered = askIds.length ? await loadOrdersById(askIds) : new Map<string, ShopOrderNode>();
  if (askIds.length && answered.size < askIds.length) warnings.push(`Shopify : ${askIds.length - answered.size} commande(s) sans réponse, laissées en l'état.`);

  const orders = [...open, ...answered.values()];
  const links = await loadLinks(orders.flatMap((o) => o.lineItems.nodes.map((l) => l.id)));
  const observations = shopifyUnits(orders, links, seen);
  const removed = removedUnits(
    unsettled.map((u) => ({
      lineRef: u.lineRef,
      unitIndex: u.unitIndex,
      unit: {
        orderRef: u.orderRef,
        orderKey: u.orderKey,
        channelOrderId: u.channelOrderId,
        productName: u.productName,
        sizeLabel: u.sizeLabel,
        gtin: u.gtin,
        sku: u.sku,
        imageUrl: u.imageUrl,
        customerName: u.customerName,
        countryCode: u.countryCode,
        express: u.express,
        orderedAt: u.orderedAt,
      },
    })),
    observations,
    new Map(orders.map((o) => [o.id, o])),
    new Map(unsettled.map((u) => [u.lineRef, { orderKey: toOrderGid(u.orderKey) }]))
  );
  return { observations: [...observations, ...removed], warnings };
}
