import { prisma } from "@/app/lib/prisma";
import { computeShipmentCoverageForOrders, loadDelrShipmentIdsForOrders, loadShipmentItemsForOrders } from "@/galaxus/warehouse/shipmentLineCoverage";
import { listInStockShipQueue, type InStockShipItem } from "@/lib/scanInStockQueue";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { toOrderGid } from "@/lib/shopifyInStockLive";
import type { LineFate, SaleLineInput, SaleLineRow, SaleLineSource } from "@/lib/warehouse/saleLines";

/**
 * The channel side of the sales link: tells the warehouse module which order lines ship from our stock
 * (the same list as the "en stock → expédier" rail of /scan) and what became of a line that left that list.
 *
 * Read-only: nothing here writes to an order, a channel or the warehouse. A line with no sure answer gets
 * none (the warehouse then keeps it open): better a line that stays on the board than a pair taken out of
 * the stock on a guess.
 */

const SHOPIFY = "SHOPIFY";

export function toSaleLine(item: InStockShipItem): SaleLineInput {
  return {
    channel: item.channel.toUpperCase(),
    orderRef: item.orderLabel,
    orderKey: item.orderDbId || null,
    lineRef: item.lineId,
    gtin: /^\d{8,14}$/.test(item.gtin) ? item.gtin : null,
    productName: item.productName,
    sizeLabel: item.size,
    customerName: item.customerName,
    express: item.express,
    orderDate: item.orderDate,
    openQuantity: Math.max(1, item.remaining),
  };
}

// ───────────────────────────── Galaxus ─────────────────────────────

export type GalaxusLineFacts = {
  orderCancelledAt: Date | null;
  orderArchivedAt: Date | null;
  markedShippedAt: Date | null;
  ordered: number;
  /** Units in a finalised shipment. */
  shipped: number;
  /** Units in a shipment still being prepared. */
  reserved: number;
};

export function decideGalaxusLineFate(f: GalaxusLineFacts): { fate: "SHIPPED" | "CANCELLED"; note: string } | null {
  if (f.ordered > 0 && f.shipped >= f.ordered) return { fate: "SHIPPED", note: "Expédition enregistrée" };
  if (f.orderCancelledAt) return { fate: "CANCELLED", note: "Commande annulée" };
  if (f.markedShippedAt && f.reserved === 0) return { fate: "SHIPPED", note: "Ligne marquée expédiée" };
  // A shipment is being prepared: the parcel has not left yet.
  if (f.reserved > 0) return null;
  if (f.orderArchivedAt) return { fate: "CANCELLED", note: "Commande archivée sans expédition de cette ligne" };
  return null;
}

async function galaxusFates(lines: SaleLineRow[]): Promise<LineFate[]> {
  if (lines.length === 0) return [];
  const rows = await prisma.galaxusOrderLine.findMany({
    where: { id: { in: lines.map((l) => l.lineRef) } },
    select: { id: true, warehouseMarkedShippedAt: true, order: { select: { id: true, galaxusOrderId: true, cancelledAt: true, archivedAt: true } } },
  });
  if (rows.length === 0) return [];
  const orderIds = [...new Set(rows.map((r) => r.order.id))];
  const orderRefs = [...new Set(rows.map((r) => r.order.galaxusOrderId))];
  const fullOrders = await prisma.galaxusOrder.findMany({
    where: { id: { in: orderIds } },
    select: {
      id: true,
      galaxusOrderId: true,
      lines: { select: { id: true, quantity: true, buyerPid: true, supplierPid: true, gtin: true, warehouseMarkedShippedAt: true } },
    },
  });
  const [delrShipmentIds, items] = await Promise.all([loadDelrShipmentIdsForOrders(orderIds, orderRefs), loadShipmentItemsForOrders(orderIds)]);
  const coverage = computeShipmentCoverageForOrders(fullOrders, items, delrShipmentIds);
  const byRef = new Map(lines.map((l) => [l.lineRef, l]));
  const out: LineFate[] = [];
  for (const r of rows) {
    const line = byRef.get(r.id);
    const c = coverage[r.id];
    if (!line || !c) continue;
    const fate = decideGalaxusLineFate({
      orderCancelledAt: r.order.cancelledAt,
      orderArchivedAt: r.order.archivedAt,
      markedShippedAt: r.warehouseMarkedShippedAt,
      ordered: c.ordered,
      shipped: c.shipped,
      reserved: c.reserved,
    });
    if (fate) out.push({ channel: line.channel, lineRef: line.lineRef, ...fate });
  }
  return out;
}

// ───────────────────────────── Shopify ─────────────────────────────

export type ShopifyLineFacts = {
  /** Our copy of the order. */
  mirror: { cancelledAt: Date | null; financialStatus: string | null } | null;
  /** A parcel label was recorded for the order. */
  hasShipmentRecord: boolean;
  /** Live state; null when the shop could not be asked. */
  live: {
    cancelled: boolean;
    fulfilled: boolean;
    allLinesLoaded: boolean;
    /** undefined: the line is not in the loaded page. */
    line?: { currentQuantity: number | null; unfulfilledQuantity: number | null };
  } | null;
};

export function decideShopifyLineFate(f: ShopifyLineFacts): { fate: "SHIPPED" | "CANCELLED"; note: string } | null {
  const line = f.live?.line;
  if (line && line.currentQuantity !== null && line.unfulfilledQuantity !== null) {
    // Still on the order and nothing left to send: it went out.
    if (line.currentQuantity > 0 && line.unfulfilledQuantity === 0) return { fate: "SHIPPED", note: "Expédiée" };
    if (line.currentQuantity > 0 && line.unfulfilledQuantity > 0 && !f.live?.cancelled) return null;
  }
  if (f.live?.cancelled || f.mirror?.cancelledAt) return { fate: "CANCELLED", note: "Commande annulée" };
  if (line && line.currentQuantity === 0) return { fate: "CANCELLED", note: "Article retiré de la commande" };
  if (f.live?.fulfilled) return { fate: "SHIPPED", note: "Commande expédiée" };
  const refunded = ["REFUNDED", "VOIDED"].includes(String(f.mirror?.financialStatus ?? "").toUpperCase());
  // Refunded with no parcel ever recorded: nothing left. With a parcel recorded the answer needs the live state.
  if (refunded && !f.hasShipmentRecord && !f.live) return { fate: "CANCELLED", note: "Commande remboursée" };
  return null;
}

const LIVE_QUERY = /* GraphQL */ `
query WarehouseLineFate($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Order {
      id
      cancelledAt
      displayFulfillmentStatus
      lineItems(first: 50) {
        pageInfo { hasNextPage }
        nodes { id currentQuantity unfulfilledQuantity }
      }
    }
  }
}`;

type LiveOrder = NonNullable<ShopifyLineFacts["live"]> & { lines: Map<string, { currentQuantity: number | null; unfulfilledQuantity: number | null }> };

const lineGid = (id: string) => (/^\d+$/.test(id.trim()) ? `gid://shopify/LineItem/${id.trim()}` : id.trim());

/** Orders the shop could not answer for are simply absent: the caller then has no live state. */
async function fetchLiveOrders(orderIds: string[]): Promise<Map<string, LiveOrder>> {
  const out = new Map<string, LiveOrder>();
  const ids = [...new Set(orderIds.map(toOrderGid).filter(Boolean))];
  const signal = AbortSignal.timeout(6_000);
  for (let i = 0; i < ids.length && !signal.aborted; i += 25) {
    try {
      const { data, errors } = await shopifyGraphQL<{ nodes: Array<any | null> }>(LIVE_QUERY, { ids: ids.slice(i, i + 25) }, { estimatedQueryCost: 60, signal, bypassQueue: true, maxAttempts: 1 });
      if (errors?.length || !data?.nodes) continue;
      for (const node of data.nodes) {
        if (!node?.id) continue;
        const lines: LiveOrder["lines"] = new Map();
        for (const li of node.lineItems?.nodes ?? []) {
          lines.set(lineGid(String(li.id)), {
            currentQuantity: li.currentQuantity == null ? null : Number(li.currentQuantity),
            unfulfilledQuantity: li.unfulfilledQuantity == null ? null : Math.max(0, Number(li.unfulfilledQuantity)),
          });
        }
        out.set(node.id, {
          cancelled: Boolean(node.cancelledAt),
          fulfilled: node.displayFulfillmentStatus === "FULFILLED",
          allLinesLoaded: node.lineItems?.pageInfo?.hasNextPage === false,
          lines,
        });
      }
    } catch {
      if (signal.aborted) break;
    }
  }
  return out;
}

async function shopifyFates(lines: SaleLineRow[]): Promise<LineFate[]> {
  const withOrder = lines.filter((l) => l.orderKey);
  if (withOrder.length === 0) return [];
  const orderIds = [...new Set(withOrder.map((l) => l.orderKey as string))];
  const [mirrors, records, live] = await Promise.all([
    prisma.shopifyOrder.findMany({ where: { shopifyOrderId: { in: orderIds } }, select: { shopifyOrderId: true, cancelledAt: true, financialStatus: true } }),
    prisma.shopifyFulfillmentRecord.findMany({ where: { shopifyOrderId: { in: orderIds } }, select: { shopifyOrderId: true }, distinct: ["shopifyOrderId"] }),
    fetchLiveOrders(orderIds),
  ]);
  const mirrorById = new Map(mirrors.map((m) => [String(m.shopifyOrderId), m]));
  const recorded = new Set(records.map((r) => String(r.shopifyOrderId)));
  const out: LineFate[] = [];
  for (const l of withOrder) {
    const order = live.get(toOrderGid(l.orderKey as string)) ?? null;
    const fate = decideShopifyLineFate({
      mirror: mirrorById.get(l.orderKey as string) ?? null,
      hasShipmentRecord: recorded.has(l.orderKey as string),
      live: order ? { cancelled: order.cancelled, fulfilled: order.fulfilled, allLinesLoaded: order.allLinesLoaded, line: order.lines.get(lineGid(l.lineRef)) } : null,
    });
    if (fate) out.push({ channel: l.channel, lineRef: l.lineRef, ...fate });
  }
  return out;
}

// ───────────────────────────── Decathlon ─────────────────────────────

export type DecathlonLineFacts = {
  orderState: string | null;
  ordered: number;
  /** Units in a parcel recorded as sent. */
  shipped: number;
};

const DECATHLON_GONE = new Set(["SHIPPED", "TO_COLLECT", "RECEIVED", "DELIVERED"]);
const DECATHLON_DROPPED = new Set(["CANCELED", "CANCELLED", "ORDER_CANCELLED", "REFUSED"]);

export function decideDecathlonLineFate(f: DecathlonLineFacts): { fate: "SHIPPED" | "CANCELLED"; note: string } | null {
  if (f.ordered > 0 && f.shipped >= f.ordered) return { fate: "SHIPPED", note: "Expédition enregistrée" };
  const state = String(f.orderState ?? "").toUpperCase();
  if (DECATHLON_GONE.has(state)) return { fate: "SHIPPED", note: "Commande expédiée" };
  if (DECATHLON_DROPPED.has(state)) return { fate: "CANCELLED", note: "Commande annulée" };
  return null;
}

async function decathlonFates(lines: SaleLineRow[]): Promise<LineFate[]> {
  if (lines.length === 0) return [];
  const rows = await prisma.decathlonOrderLine.findMany({
    where: { id: { in: lines.map((l) => l.lineRef) } },
    select: { id: true, quantity: true, order: { select: { orderState: true } }, shipmentLines: { select: { quantity: true, shipment: { select: { shippedAt: true } } } } },
  });
  const byRef = new Map(lines.map((l) => [l.lineRef, l]));
  const out: LineFate[] = [];
  for (const r of rows) {
    const line = byRef.get(r.id);
    const shipped = r.shipmentLines.filter((s) => s.shipment?.shippedAt).reduce((n, s) => n + Number(s.quantity ?? 0), 0);
    const fate = decideDecathlonLineFate({ orderState: r.order.orderState, ordered: Number(r.quantity ?? 0), shipped });
    if (line && fate) out.push({ channel: line.channel, lineRef: line.lineRef, ...fate });
  }
  return out;
}

// ───────────────────────────── Source ─────────────────────────────

/** Fates are asked for at most this many lines per pass (oldest first): the rest waits for the next pass. */
const MAX_FATES_PER_PASS = 120;

export const channelSaleLineSource: SaleLineSource = {
  async listOpen() {
    return (await listInStockShipQueue()).map(toSaleLine);
  },
  async resolveFates(lines) {
    const batch = lines.slice(0, MAX_FATES_PER_PASS);
    // A failed lookup gives no answer (the lines stay open), never a guess.
    const quiet = (what: string) => (err: unknown) => {
      console.warn(`[warehouse-orders] ${what}:`, (err as Error)?.message ?? err);
      return [] as LineFate[];
    };
    const [galaxus, shopify, decathlon] = await Promise.all([
      galaxusFates(batch.filter((l) => l.channel.startsWith("GALAXUS"))).catch(quiet("galaxus fates")),
      shopifyFates(batch.filter((l) => l.channel === SHOPIFY)).catch(quiet("shopify fates")),
      decathlonFates(batch.filter((l) => l.channel === "DECATHLON")).catch(quiet("decathlon fates")),
    ]);
    return [...galaxus, ...shopify, ...decathlon];
  },
};
