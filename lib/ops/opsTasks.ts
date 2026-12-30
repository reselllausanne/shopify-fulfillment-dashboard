/**
 * Real tasks for the ops console « À traiter » (docs/OPS-CONSOLE-SPEC.md §0.10 C/D/F).
 *
 * Reads only the database (BuyerLineVerdict, OrderMatch, Galaxus orders / matches / shipments)
 * plus the buyer's status files, runs every open unit through `decideLine`, and returns the
 * tasks a human has to look at. No Shopify / StockX API call: the page must load in < 1 s.
 *
 * Human state (assignee, snooze, resolved by hand) is not stored here yet: the client keeps a
 * local overlay keyed by task id, and a task disappears for good when the line closes.
 */
import { prisma } from "@/app/lib/prisma";
import { HALT_FILE, ON_FILE, STATUS_FILE, readJson } from "@/lib/stockxBuyer/ledger";
import { readCardAlert } from "@/lib/stockxBuyer/cardAlert";
import { loadOwnedStockIndex, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";
import { listSeenLeaving } from "@/lib/orderbook/book";
import { leavingOrder } from "@/lib/orderbook/rules";
import { jobKey } from "@/lib/stockxBuyer/policy";
import { orderIsBuyable } from "@/lib/stockxBuyer/shopifyQueue";
import { isLocalOrManualStockxRef } from "@/galaxus/orders/localStockMatch";
import {
  computeShipmentCoverageForOrders,
  loadDelrShipmentIdsForOrders,
  loadShipmentItemsForOrders,
} from "@/galaxus/warehouse/shipmentLineCoverage";
import fs from "node:fs/promises";
import {
  decideLine,
  type LastVerdict,
  type LineFacts,
  type OpsAction,
  type OpsChannel,
  type OpsRole,
  type OpsSeverity,
  type OpsTaskType,
  type TaskNumbers,
} from "@/lib/ops/lineTaskState";

export type OpsTaskDto = {
  id: string;
  type: OpsTaskType;
  reason: string;
  severity: OpsSeverity;
  channel: OpsChannel;
  orderRef: string;
  lineKey: string;
  unitIndex: number;
  /** Galaxus line id (for line-overrides) or Shopify line item id. */
  lineId: string | null;
  galaxusOrderId: string | null;
  product: { name: string; variant: string; sku: string; size: string; ean: string; hue: number };
  orderCreatedAt: string;
  ageHours: number;
  slaHours: number;
  cause: string;
  explanation: string;
  suggestedAction: string;
  actions: OpsAction[];
  ownerRole: OpsRole;
  numbers: TaskNumbers;
  rank: number;
  express: boolean;
  stockxOrderNumber: string | null;
  links: { dashboard: string; shopifyAdmin: string | null };
  history: VerdictHistoryItem[];
};

export type VerdictHistoryItem = {
  at: string;
  status: string;
  reason: string | null;
  detail: string | null;
  source: string;
  cheapestChf: number | null;
  chosenLane: string | null;
  pageTotalChf: number | null;
};

export type OpsAutoEventDto = {
  id: string;
  at: string;
  kind: "buy" | "closed";
  title: string;
  detail: string;
  orderRef: string;
  channel: OpsChannel;
};

export type OpsBuyerStatusDto = {
  on: boolean;
  halted: string | null;
  alive: boolean;
  heartbeatAt: string | null;
  phase: string | null;
  spentChf: number | null;
  spendCapChf: number | null;
  cardAlert: { orderRef: string; title: string; at: string } | null;
  warehouseInQueue: boolean;
};

export type OpsTasksResult = {
  generatedAt: string;
  tasks: OpsTaskDto[];
  auto: OpsAutoEventDto[];
  buyer: OpsBuyerStatusDto;
  counts: { open: number; urgent: number; overdue: number; blockedChf: number; autoToday: number };
  warnings: string[];
};

const H = 3_600_000;
const DAY = 24 * H;
const LOOKBACK_MS = 60 * DAY;
const HISTORY_DAYS = 30;
const SHOPIFY_WINDOW_MS = 45 * DAY;

type VerdictRow = {
  id: string;
  channel: string;
  orderRef: string;
  lineKey: string;
  unitIndex: number;
  status: string;
  reason: string | null;
  detail: string | null;
  express: boolean;
  title: string | null;
  sellChf: unknown;
  liveLanes: unknown;
  cheapestChf: unknown;
  chosenLane: string | null;
  pageTotalChf: unknown;
  stockxOrderNumber: string | null;
  source: string;
  decidedAt: Date | string;
};

const num = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const ms = (d: Date | string | null | undefined): number | null => {
  if (!d) return null;
  const t = new Date(d).getTime();
  return Number.isFinite(t) ? t : null;
};

function toLast(r: VerdictRow): LastVerdict {
  const lanes = r.liveLanes && typeof r.liveLanes === "object" ? (r.liveLanes as Record<string, number>) : null;
  return {
    status: r.status,
    reason: r.reason,
    detail: r.detail,
    source: r.source,
    decidedAt: ms(r.decidedAt) ?? 0,
    sellChf: num(r.sellChf),
    liveLanes: lanes,
    cheapestChf: num(r.cheapestChf),
    chosenLane: r.chosenLane,
    stockxOrderNumber: r.stockxOrderNumber,
  };
}

function hue(s: string): number {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

/** "Nike Dunk Low Panda - EU 42" → name + variant best effort. */
function splitTitle(title: string | null): { name: string; variant: string } {
  const t = String(title ?? "").trim();
  if (!t) return { name: "Produit inconnu", variant: "" };
  const parts = t.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) return { name: parts[0], variant: parts.slice(1).join(" · ") };
  return { name: t, variant: "" };
}

/**
 * Latest rebuy verdict for a line + match. Keys are `…:rebuy:<match8>` (before PR #654) or
 * `…:rebuy:<match8>:<cancelled StockX number>` (one per cancellation), so match by prefix.
 */
export function latestRebuyVerdict<T extends { lineKey: string; decidedAt: Date | string }>(
  last: Map<string, T>,
  lineKey: string,
  matchId: string
): T | null {
  const prefix = `${lineKey}:rebuy:${matchId.slice(0, 8)}`;
  let best: T | null = null;
  for (const [k, v] of last) {
    if (k !== prefix && !k.startsWith(`${prefix}:`)) continue;
    if (!best || new Date(v.decidedAt).getTime() > new Date(best.decidedAt).getTime()) best = v;
  }
  return best;
}

/** Last verdict per lineKey in the lookback, one row each (DISTINCT ON). */
async function loadLastVerdicts(since: Date): Promise<Map<string, VerdictRow>> {
  const rows = await prisma.$queryRawUnsafe<VerdictRow[]>(
    `SELECT DISTINCT ON ("lineKey") id, channel, "orderRef", "lineKey", "unitIndex", status, reason, detail, express, title,
            "sellChf", "liveLanes", "cheapestChf", "chosenLane", "pageTotalChf", "stockxOrderNumber", source, "decidedAt"
     FROM "BuyerLineVerdict"
     WHERE "decidedAt" >= $1
     ORDER BY "lineKey", "decidedAt" DESC`,
    since
  );
  const out = new Map<string, VerdictRow>();
  for (const r of rows) out.set(r.lineKey, r);
  return out;
}

async function loadHistory(lineKeys: string[], since: Date): Promise<Map<string, VerdictHistoryItem[]>> {
  const out = new Map<string, VerdictHistoryItem[]>();
  if (!lineKeys.length) return out;
  const rows = await prisma.buyerLineVerdict.findMany({
    where: { lineKey: { in: lineKeys }, decidedAt: { gte: since } },
    orderBy: { decidedAt: "desc" },
    take: 6000,
    select: { lineKey: true, decidedAt: true, status: true, reason: true, detail: true, source: true, cheapestChf: true, chosenLane: true, pageTotalChf: true },
  });
  for (const r of rows) {
    const list = out.get(r.lineKey) ?? [];
    if (list.length >= 6) continue;
    list.push({
      at: r.decidedAt.toISOString(),
      status: r.status,
      reason: r.reason,
      detail: r.detail,
      source: r.source,
      cheapestChf: num(r.cheapestChf),
      chosenLane: r.chosenLane,
      pageTotalChf: num(r.pageTotalChf),
    });
    out.set(r.lineKey, list);
  }
  return out;
}

function shopifyAdminUrl(shopifyOrderId: string | null | undefined): string | null {
  const domain = process.env.SHOP_NAME_SHOPIFY || process.env.SHOPIFY_SHOP_DOMAIN || "";
  const handle = domain.replace(/^https?:\/\//, "").split(".")[0];
  const id = String(shopifyOrderId ?? "").replace(/\D/g, "");
  if (!handle || !id) return null;
  return `https://admin.shopify.com/store/${handle}/orders/${id}`;
}

type Draft = Omit<OpsTaskDto, "history" | "id">;

function finish(d: Draft, history: Map<string, VerdictHistoryItem[]>): OpsTaskDto {
  return { ...d, id: `${d.type}:${d.lineKey}`, history: history.get(d.lineKey) ?? history.get(d.lineKey.replace(/:rebuy:.*$/, "")) ?? [] };
}

async function buyerStatus(): Promise<OpsBuyerStatusDto> {
  const st = await readJson<Record<string, unknown>>(STATUS_FILE, {});
  const exists = (f: string) => fs.stat(f).then(() => true).catch(() => false);
  const [on, halted, card] = await Promise.all([
    exists(ON_FILE),
    fs.readFile(HALT_FILE, "utf8").then((s) => s.trim() || "halted").catch(() => null),
    readCardAlert().catch(() => null),
  ]);
  const hb = st.heartbeat ? Date.parse(String(st.heartbeat)) : 0;
  return {
    on,
    halted,
    alive: hb > 0 && Date.now() - hb < 10 * 60_000,
    heartbeatAt: hb ? new Date(hb).toISOString() : null,
    phase: st.phase ? String(st.phase) : null,
    spentChf: num(st.spentChf),
    spendCapChf: num(st.spendCapChf),
    cardAlert: card && (card as { active?: boolean }).active !== false ? { orderRef: String(card.orderRef ?? ""), title: String(card.title ?? ""), at: String(card.at ?? "") } : null,
    // Same default as the buyer (on). The web container does not load buyer.env.
    warehouseInQueue: !["0", "false", "no", "off"].includes(String(process.env.STOCKX_BUYER_GALAXUS_WAREHOUSE ?? "").toLowerCase()),
  };
}

/* ------------------------------------------------------------------ Shopify */

/** Bought and not cancelled, or served by our stock or by hand. */
export function isSupplied(m: { supplierSource: string | null; stockxOrderNumber: string; stockxStatus: string }): boolean {
  return m.supplierSource !== "STOCKX" || isLocalOrManualStockxRef(m.stockxOrderNumber) || (Boolean(m.stockxOrderNumber) && !m.stockxOrderNumber.startsWith("pp:") && !/CANCEL|REFUND/i.test(m.stockxStatus));
}

/** Pure: this pair was never supplied, and the order has another one that was: the parcel sent is that one's. */
export function leftWithAnotherLine(supplied: ReadonlySet<string> | undefined, lineId: string, isSuppliedLine: boolean): boolean {
  return !isSuppliedLine && [...(supplied ?? [])].some((id) => id !== lineId);
}

async function shopifyDrafts(now: number, last: Map<string, VerdictRow>, warnings: string[]): Promise<Draft[]> {
  const since = new Date(now - SHOPIFY_WINDOW_MS);
  const orders = await prisma.shopifyOrder.findMany({
    where: { createdAt: { gte: since } },
    select: { shopifyOrderId: true, orderName: true, createdAt: true, cancelledAt: true, netSalesChf: true, totalSalesChf: true, financialStatus: true, refundedAmountChf: true },
  });
  const norm = (n: string) => (n.startsWith("#") ? n : `#${n}`);
  const byName = new Map(orders.map((o) => [norm(o.orderName), o]));
  // A Swiss Post label on the order = shipped to the customer (order level: lines are not in the DB).
  const fulfilled = new Set(
    (
      await prisma.shopifyFulfillmentRecord.findMany({
        where: { shopifyOrderId: { in: orders.map((o) => o.shopifyOrderId) } },
        select: { shopifyOrderId: true },
        distinct: ["shopifyOrderId"],
      })
    ).map((r) => r.shopifyOrderId)
  );
  const shippedOrder = (o: { shopifyOrderId: string } | null | undefined) => Boolean(o && fulfilled.has(o.shopifyOrderId));
  // …but a parcel of an order in two parts says nothing of the pair nobody bought (#8013, #8047: their reason was lost).
  const suppliedLines = new Map<string, Set<string>>();
  const alive = (name: string) => {
    const o = byName.get(norm(name));
    return o && !o.cancelledAt && orderIsBuyable(o) ? o : null;
  };

  const matches = await prisma.orderMatch.findMany({
    where: { OR: [{ shopifyCreatedAt: { gte: since } }, { stockxPurchaseDate: { gte: since } }] },
    select: {
      id: true,
      shopifyOrderId: true,
      shopifyOrderName: true,
      shopifyLineItemId: true,
      shopifyProductTitle: true,
      shopifySku: true,
      shopifySizeEU: true,
      shopifyTotalPrice: true,
      shopifyCreatedAt: true,
      supplierSource: true,
      stockxOrderNumber: true,
      stockxStatus: true,
      stockxPurchaseDate: true,
      stockxAwb: true,
      stockxEstimatedDelivery: true,
      stockxLatestEstimatedDelivery: true,
      stockxCheckoutType: true,
    },
  });
  const matchByLine = new Map<string, (typeof matches)[number]>();
  for (const m of matches) {
    const lineId = String(m.shopifyLineItemId).replace(/\D/g, "") || m.shopifyLineItemId;
    matchByLine.set(lineId, m);
    if (!isSupplied(m)) continue;
    const name = norm(m.shopifyOrderName);
    suppliedLines.set(name, (suppliedLines.get(name) ?? new Set()).add(lineId));
  }
  const shippedLine = (o: { shopifyOrderId: string; orderName: string }, lineId: string, supplied: boolean) =>
    shippedOrder(o) && !leftWithAnotherLine(suppliedLines.get(norm(o.orderName)), lineId, supplied);

  const drafts: Draft[] = [];
  const seenLine = new Set<string>();

  const pushShopify = (p: {
    lineKey: string;
    unitIndex?: number;
    lineItemId: string | null;
    orderName: string;
    title: string | null;
    sku: string | null;
    size: string | null;
    sellChf: number | null;
    express: boolean;
    facts: Omit<LineFacts, "channel" | "lineKey" | "express" | "sellChf">;
    stockxOrderNumber: string | null;
  }) => {
    const o = byName.get(norm(p.orderName));
    const decision = decideLine({ channel: "shopify", lineKey: p.lineKey, express: p.express, sellChf: p.sellChf, ...p.facts }, now);
    if (!decision.task) return;
    const t = decision.task;
    const { name, variant } = splitTitle(p.title);
    drafts.push({
      type: t.type,
      reason: t.reason,
      severity: t.severity,
      channel: "shopify",
      orderRef: norm(p.orderName),
      lineKey: p.lineKey,
      unitIndex: p.unitIndex ?? 0,
      lineId: p.lineItemId,
      galaxusOrderId: null,
      product: { name, variant, sku: p.sku ?? "", size: p.size ?? "", ean: "", hue: hue(name) },
      orderCreatedAt: new Date(p.facts.orderCreatedAt).toISOString(),
      ageHours: t.ageHours,
      slaHours: t.slaHours,
      cause: t.cause,
      explanation: t.explanation,
      suggestedAction: t.suggestedAction,
      actions: t.actions,
      ownerRole: t.ownerRole,
      numbers: t.numbers,
      rank: t.rank,
      express: p.express,
      stockxOrderNumber: p.stockxOrderNumber,
      links: { dashboard: "/admin", shopifyAdmin: shopifyAdminUrl(o?.shopifyOrderId) },
    });
  };

  // 1. Every Shopify line the buyer has seen (verdict), whatever it said.
  for (const v of last.values()) {
    if (v.channel !== "shopify") continue;
    // `shopify:<line>` = the unit the buyer buys; `shopify:<line>:u<n>` = extra units of a
    // quantity > 1 line (never linkable today, PR #654). Rebuy keys are handled with their match.
    const m = /^shopify:(\d+)(?::u(\d+))?$/.exec(v.lineKey);
    if (!m) continue;
    const unitIndex = m[2] ? Number(m[2]) : 0;
    const order = alive(v.orderRef);
    if (!order) continue;
    const match = unitIndex === 0 ? matchByLine.get(m[1]) ?? null : null;
    const live = match && match.supplierSource === "STOCKX" && !/CANCEL|REFUND/i.test(match.stockxStatus) && !isLocalOrManualStockxRef(match.stockxOrderNumber);
    const served = Boolean(match && (match.supplierSource !== "STOCKX" || isLocalOrManualStockxRef(match.stockxOrderNumber)));
    if (unitIndex === 0) seenLine.add(m[1]);
    const rebuy = match ? latestRebuyVerdict(last, v.lineKey, match.id) : null;
    pushShopify({
      lineKey: v.lineKey,
      unitIndex,
      lineItemId: m[1],
      orderName: v.orderRef,
      title: match?.shopifyProductTitle ?? v.title,
      sku: match?.shopifySku ?? null,
      size: match?.shopifySizeEU ?? null,
      sellChf: num(v.sellChf) ?? num(match?.shopifyTotalPrice),
      express: v.express || String(match?.stockxCheckoutType ?? "").toUpperCase() === "EXPRESS",
      stockxOrderNumber: match?.stockxOrderNumber ?? null,
      facts: {
        orderCreatedAt: order.createdAt.getTime(),
        lastVerdict: toLast(v),
        rebuyVerdict: rebuy ? toLast(rebuy) : null,
        link: match
          ? {
              stockxOrderNumber: match.stockxOrderNumber,
              status: match.stockxStatus,
              purchasedAt: ms(match.stockxPurchaseDate),
              awb: match.stockxAwb,
              etaEnd: ms(match.stockxLatestEstimatedDelivery ?? match.stockxEstimatedDelivery),
              checkoutType: match.stockxCheckoutType,
              cancelled: !live && !served,
            }
          : null,
        // An extra unit of a line has no link of its own: the parcel took the first one.
        shipped: shippedLine(order, unitIndex ? `${m[1]}:u${unitIndex}` : m[1], Boolean(live || served)),
        servedElsewhere: served,
        warehouseInQueue: true,
      },
    });
  }

  // 2. Linked lines the buyer never judged (bought before verdicts existed, manual links):
  //    cancelled buys, missing tracking, delays.
  for (const match of matches) {
    const lineId = String(match.shopifyLineItemId).replace(/\D/g, "") || match.shopifyLineItemId;
    if (seenLine.has(lineId)) continue;
    if (match.supplierSource !== "STOCKX" || isLocalOrManualStockxRef(match.stockxOrderNumber)) continue;
    if (!match.stockxOrderNumber || match.stockxOrderNumber.startsWith("pp:")) continue;
    const order = alive(match.shopifyOrderName);
    if (!order) continue;
    const cancelled = /CANCEL|REFUND/i.test(match.stockxStatus);
    const lineKey = jobKey("shopify", { lineItemId: lineId, orderRef: match.shopifyOrderName });
    const rebuy = latestRebuyVerdict(last, lineKey, match.id);
    if (rebuy && /^rebuy_fulfilled$/.test(String(rebuy.reason))) continue;
    pushShopify({
      lineKey,
      lineItemId: lineId,
      orderName: match.shopifyOrderName,
      title: match.shopifyProductTitle,
      sku: match.shopifySku,
      size: match.shopifySizeEU,
      sellChf: num(match.shopifyTotalPrice),
      express: String(match.stockxCheckoutType ?? "").toUpperCase() === "EXPRESS",
      stockxOrderNumber: match.stockxOrderNumber,
      facts: {
        orderCreatedAt: (match.shopifyCreatedAt ?? order.createdAt).getTime(),
        lastVerdict: null,
        rebuyVerdict: rebuy ? toLast(rebuy) : null,
        link: {
          stockxOrderNumber: match.stockxOrderNumber,
          status: match.stockxStatus,
          purchasedAt: ms(match.stockxPurchaseDate),
          awb: match.stockxAwb,
          etaEnd: ms(match.stockxLatestEstimatedDelivery ?? match.stockxEstimatedDelivery),
          checkoutType: match.stockxCheckoutType,
          cancelled,
        },
        shipped: shippedLine(order, lineId, !cancelled),
        servedElsewhere: false,
        warehouseInQueue: true,
      },
    });
  }

  // 3. Orders with no link and no verdict at all: the buyer never looked (order level, owner only).
  const linkedOrders = new Set(matches.map((m) => norm(m.shopifyOrderName)));
  const judgedOrders = new Set([...last.values()].filter((v) => v.channel === "shopify").map((v) => norm(v.orderRef)));
  let silent = 0;
  for (const o of orders) {
    const name = norm(o.orderName);
    if (o.cancelledAt || !orderIsBuyable(o) || linkedOrders.has(name) || judgedOrders.has(name)) continue;
    if (now - o.createdAt.getTime() < 24 * H || shippedOrder(o)) continue;
    silent += 1;
    pushShopify({
      lineKey: `shopify:${name}`,
      lineItemId: null,
      orderName: name,
      title: null,
      sku: null,
      size: null,
      sellChf: num(o.netSalesChf) ?? num(o.totalSalesChf),
      express: false,
      stockxOrderNumber: null,
      facts: { orderCreatedAt: o.createdAt.getTime(), lastVerdict: null, rebuyVerdict: null, link: null, shipped: false, servedElsewhere: false, warehouseInQueue: true },
    });
  }
  if (silent > 20) warnings.push(`${silent} commandes Shopify sans aucun achat ni verdict : le buyer ne tourne probablement pas.`);
  return drafts;
}

/* ------------------------------------------------------------------ Galaxus */

async function galaxusDrafts(now: number, last: Map<string, VerdictRow>, warehouseInQueue: boolean, warnings: string[]): Promise<Draft[]> {
  const since = new Date(now - LOOKBACK_MS);
  const orders = await prisma.galaxusOrder.findMany({
    where: { orderDate: { gte: since }, cancelledAt: null, archivedAt: null, deliveryType: { in: ["direct_delivery", "warehouse_delivery"] } },
    select: {
      id: true,
      galaxusOrderId: true,
      orderDate: true,
      deliveryType: true,
      expressDelivery: true,
      lines: {
        select: {
          id: true,
          lineNumber: true,
          productName: true,
          description: true,
          size: true,
          gtin: true,
          supplierSku: true,
          providerKey: true,
          supplierPid: true,
          supplierVariantId: true,
          buyerPid: true,
          quantity: true,
          unitNetPrice: true,
          warehouseMarkedShippedAt: true,
          closedAt: true,
          stockxMatches: {
            select: {
              unitIndex: true,
              stockxOrderNumber: true,
              stockxStatus: true,
              stockxPurchaseDate: true,
              stockxAwb: true,
              stockxEstimatedDelivery: true,
              stockxLatestEstimatedDelivery: true,
              stockxCheckoutType: true,
              matchType: true,
            },
          },
          externalBuys: { where: { cancelledAt: null }, select: { unitIndex: true } },
        },
      },
    },
  });
  if (!orders.length) return [];
  const [delrIds, items, owned] = await Promise.all([
    loadDelrShipmentIdsForOrders(orders.map((o) => o.id), orders.map((o) => o.galaxusOrderId)),
    loadShipmentItemsForOrders(orders.map((o) => o.id)),
    loadOwnedStockIndex().catch((e: Error) => {
      warnings.push(`stock possédé illisible : ${e.message}`);
      return null;
    }),
  ]);
  const coverage = computeShipmentCoverageForOrders(
    orders.map((o) => ({
      id: o.id,
      galaxusOrderId: o.galaxusOrderId,
      lines: o.lines.map((l) => ({ id: l.id, quantity: l.quantity, buyerPid: l.buyerPid, supplierPid: l.supplierPid, gtin: l.gtin, warehouseMarkedShippedAt: l.warehouseMarkedShippedAt })),
    })),
    items,
    delrIds
  );
  const isStx = (l: { providerKey: string | null; supplierPid: string | null; supplierVariantId: string | null }) =>
    /^stx_/i.test(l.providerKey ?? "") || /^stx_/i.test(l.supplierPid ?? "") || /^stx_/i.test(l.supplierVariantId ?? "");

  const inPart = orders.flatMap((o) => o.lines.filter((l) => { const c = coverage[l.id]; return c && c.remaining > 0 && c.remaining < c.ordered; }).map((l) => l.id));
  const seen = await listSeenLeaving(prisma, ["GALAXUS_WAREHOUSE", "GALAXUS_DIRECT"], inPart).catch(() => new Map<string, number[]>());

  const drafts: Draft[] = [];
  for (const o of orders) {
    const channel: OpsChannel = o.deliveryType === "warehouse_delivery" ? "galaxus_wh" : "galaxus_dd";
    for (const l of o.lines) {
      const qty = Number(l.quantity ?? 0);
      if (qty <= 0) continue;
      const remaining = Number(coverage[l.id]?.remaining ?? qty);
      // A line Galaxus closed on its side (seen in the portal exports) is dead: nothing to buy or ship.
      if (remaining <= 0 || l.warehouseMarkedShippedAt || l.closedAt) continue;
      const stx = isStx(l);
      const ownedHere = owned ? ownedStockBlocks(owned, { gtin: l.gtin, sku: l.supplierSku }) : false;
      const matchByUnit = new Map(l.stockxMatches.map((m) => [m.unitIndex, m]));
      const extUnits = new Set(l.externalBuys.map((b) => b.unitIndex));
      const leaving = new Set(leavingOrder(qty, seen.get(l.id)).slice(0, qty - remaining));
      for (let u = 0; u < qty; u += 1) {
        const lineKey = jobKey("galaxus", { orderRef: o.galaxusOrderId, lineId: l.id, unitIndex: u });
        const m = matchByUnit.get(u) ?? null;
        const local = m ? isLocalOrManualStockxRef(m.stockxOrderNumber) || m.matchType === "LOCAL_STOCK" : false;
        const v = last.get(lineKey) ?? null;
        // Units already shipped: the ones the desk sent, else the matched ones first (best effort for partial shipments).
        const shipped = leaving.has(u) && (m != null || extUnits.has(u));
        const decision = decideLine(
          {
            channel,
            lineKey,
            express: Boolean(o.expressDelivery),
            sellChf: num(l.unitNetPrice),
            orderCreatedAt: o.orderDate.getTime(),
            lastVerdict: v ? toLast(v) : null,
            rebuyVerdict: null,
            link: m
              ? {
                  stockxOrderNumber: m.stockxOrderNumber,
                  status: m.stockxStatus,
                  purchasedAt: ms(m.stockxPurchaseDate),
                  awb: m.stockxAwb,
                  etaEnd: ms(m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery),
                  checkoutType: m.stockxCheckoutType,
                  cancelled: /CANCEL|REFUND/i.test(String(m.stockxStatus ?? "")),
                }
              : null,
            shipped,
            servedElsewhere: extUnits.has(u) || local || ownedHere || !stx,
            warehouseInQueue,
          },
          now
        );
        if (!decision.task) continue;
        const t = decision.task;
        const name = String(l.productName ?? "").trim() || `Ligne ${l.lineNumber}`;
        drafts.push({
          type: t.type,
          reason: t.reason,
          severity: t.severity,
          channel,
          orderRef: o.galaxusOrderId,
          lineKey,
          unitIndex: u,
          lineId: l.id,
          galaxusOrderId: o.galaxusOrderId,
          product: { name, variant: String(l.description ?? "").trim(), sku: l.supplierSku ?? "", size: l.size ?? "", ean: l.gtin ?? "", hue: hue(name) },
          orderCreatedAt: o.orderDate.toISOString(),
          ageHours: t.ageHours,
          slaHours: t.slaHours,
          cause: t.cause,
          explanation: t.explanation,
          suggestedAction: t.suggestedAction,
          actions: t.actions,
          ownerRole: t.ownerRole,
          numbers: t.numbers,
          rank: t.rank,
          express: Boolean(o.expressDelivery),
          stockxOrderNumber: m?.stockxOrderNumber ?? null,
          links: { dashboard: `/sav/commande?q=${encodeURIComponent(o.galaxusOrderId)}`, shopifyAdmin: null },
        });
      }
    }
  }
  return drafts;
}

/* ------------------------------------------------------------------ Auto log */

async function autoEvents(now: number): Promise<OpsAutoEventDto[]> {
  const rows = await prisma.buyerLineVerdict.findMany({
    where: { status: "bought", decidedAt: { gte: new Date(now - DAY) } },
    orderBy: { decidedAt: "desc" },
    take: 60,
    select: { id: true, channel: true, orderRef: true, title: true, decidedAt: true, pageTotalChf: true, chosenLane: true, sellChf: true, stockxOrderNumber: true },
  });
  return rows.map((r) => {
    const paid = num(r.pageTotalChf);
    const sell = num(r.sellChf);
    const margin = paid != null && sell != null && sell > 0 ? Math.round(((sell - paid) / sell) * 100) : null;
    return {
      id: r.id,
      at: r.decidedAt.toISOString(),
      kind: "buy" as const,
      title: `Achat fait${r.stockxOrderNumber ? ` · ${r.stockxOrderNumber}` : ""}`,
      detail: `${r.title ?? "?"}${paid != null ? ` · ${Math.round(paid)} CHF${r.chosenLane ? ` ${r.chosenLane.toLowerCase()}` : ""}` : ""}${margin != null ? `, marge ${margin} %` : ""}`,
      orderRef: r.orderRef,
      channel: (r.channel as OpsChannel) ?? "shopify",
    };
  });
}

/* ------------------------------------------------------------------ Entry */

export async function buildOpsTasks(opts: { now?: number } = {}): Promise<OpsTasksResult> {
  const now = opts.now ?? Date.now();
  const warnings: string[] = [];
  const since = new Date(now - LOOKBACK_MS);
  const [last, buyer] = await Promise.all([
    loadLastVerdicts(since).catch((e: Error) => {
      // Before the BuyerLineVerdict migration is applied the page still works: no reasons, only links.
      warnings.push(`Verdicts du buyer illisibles : ${e.message.slice(0, 120)}`);
      return new Map<string, VerdictRow>();
    }),
    buyerStatus(),
  ]);
  const [shopify, galaxus, auto] = await Promise.all([
    shopifyDrafts(now, last, warnings).catch((e: Error) => {
      warnings.push(`Shopify : ${e.message}`);
      return [] as Draft[];
    }),
    galaxusDrafts(now, last, buyer.warehouseInQueue, warnings).catch((e: Error) => {
      warnings.push(`Galaxus : ${e.message}`);
      return [] as Draft[];
    }),
    autoEvents(now).catch(() => [] as OpsAutoEventDto[]),
  ]);
  const drafts = groupSystemAlerts([...shopify, ...galaxus]).sort(
    (a, b) => a.rank - b.rank || sevRank(a.severity) - sevRank(b.severity) || b.ageHours - a.ageHours
  );
  // A month of the buyer's passes: the owner's dashboard shows them as the line's log (six per line at most).
  const history = await loadHistory(
    Array.from(new Set(drafts.flatMap((d) => [d.lineKey, d.lineKey.replace(/:rebuy:.*$/, "")]))),
    new Date(now - HISTORY_DAYS * DAY)
  ).catch(() => new Map<string, VerdictHistoryItem[]>());
  const tasks = drafts.map((d) => finish(d, history));
  const employee = tasks.filter((t) => t.ownerRole !== "owner" || t.type !== "to_buy");
  return {
    generatedAt: new Date(now).toISOString(),
    tasks,
    auto,
    buyer,
    counts: {
      open: employee.length,
      urgent: employee.filter((t) => t.severity === "urgent").length,
      overdue: employee.filter((t) => t.ageHours > t.slaHours).length,
      blockedChf: Math.round(employee.reduce((s, t) => s + (t.numbers.sellChf ?? 0), 0)),
      autoToday: auto.length,
    },
    warnings,
  };
}

function sevRank(s: OpsSeverity): number {
  return s === "urgent" ? 0 : s === "normal" ? 1 : 2;
}

/**
 * « Jamais tenté » is a system alert about the buyer, not about one pair: a warehouse order
 * with 24 untried units is one alert, not 24 rows (spec §0.10 D: warehouse grouped by order).
 */
export function groupSystemAlerts(drafts: Draft[]): Draft[] {
  const out: Draft[] = [];
  const groups = new Map<string, Draft[]>();
  for (const d of drafts) {
    if (d.type !== "to_buy") {
      out.push(d);
      continue;
    }
    const k = `${d.channel}|${d.orderRef}`;
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }
  for (const list of groups.values()) {
    const first = list[0];
    if (list.length === 1) {
      out.push(first);
      continue;
    }
    const sell = list.reduce((s, d) => s + (d.numbers.sellChf ?? 0), 0);
    const oldest = list.reduce((m, d) => Math.max(m, d.ageHours), 0);
    out.push({
      ...first,
      lineKey: `${first.channel}:${first.orderRef}:order`,
      unitIndex: 0,
      lineId: null,
      ageHours: oldest,
      severity: list.some((d) => d.severity === "urgent") ? "urgent" : first.severity,
      cause: `${list.length} unités jamais tentées (${oldest} h)`,
      explanation: `${first.explanation} Produits : ${Array.from(new Set(list.map((d) => `${d.product.name}${d.product.size ? ` ${d.product.size}` : ""}`))).slice(0, 6).join(", ")}${list.length > 6 ? "…" : ""}.`,
      actions: [],
      numbers: { ...first.numbers, sellChf: sell || null },
      product: { ...first.product, variant: `${list.length} unités` },
    });
  }
  return out;
}
