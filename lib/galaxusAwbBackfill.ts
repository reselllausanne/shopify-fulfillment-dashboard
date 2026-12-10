import { clearRefreshBackoff, loadBackedOffIds, noteRefreshFailure } from "@/lib/stockxLifecycle/refreshBackoff";
import { prisma } from "@/app/lib/prisma";
import { extractAwbFromTrackingUrl } from "@/app/lib/stockxTracking";
import { resolveStockxBuyByOrderNumberWithToken } from "@/decathlon/stx/manualStockxEnrich";
import { fetchRecentStockxBuyingOrders, normalizeOrderNumberKey, type StockxBuyingNode } from "@/galaxus/stx/stockxClient";
import {
  computeShipmentCoverageForOrders,
  loadDelrShipmentIdsForOrders,
  loadShipmentItemsForOrders,
} from "@/galaxus/warehouse/shipmentLineCoverage";
import {
  AWB_BUDGET_EXHAUSTED,
  carrierFromTrackingUrl,
  fetchBuyOrder,
  isRealStockxBuyRef,
  type AwbBackfillItem,
  type AwbBackfillResult,
} from "@/lib/stockxAwbBackfill";
import { isTerminalStockxBuyStatus, stockxStatusNotTerminalWhere } from "@/lib/stockxBuyer/terminalStatus";
import { closeStxUnitsQuiet } from "@/lib/stockxBuyer/terminalUnits";

const DETAIL_DELAY_MS = 400;
/** Buying-list pages read once per token per pass to resolve chainId/orderId of links that have none. */
const BUYING_INDEX_PAGES = { anyState: 10, historical: 6 } as const;
/** Links absent from the index fall back to the page-by-page search; at most this many per pass. */
const MAX_SLOW_LOOKUPS_PER_PASS = 8;

/** Order number → StockX chainId/orderId, from the account's buying lists, read ONCE per pass. */
export type BuyingIndex = Map<string, { chainId: string; orderId: string }>;

/**
 * 293 Galaxus links carried no chainId (2026-12-10): each one made the backfill walk the buying lists again
 * (up to 12 pages, several states) — about 14 s per link, 39 links per hourly budget. One read of the lists per
 * token resolves them all.
 */
export async function buildBuyingIndex(token: string): Promise<BuyingIndex> {
  const index: BuyingIndex = new Map();
  const add = (nodes: StockxBuyingNode[]) => {
    for (const n of nodes) {
      const key = normalizeOrderNumberKey(String(n.orderNumber ?? ""));
      const chainId = String(n.chainId ?? "").trim();
      const orderId = String(n.orderId ?? "").trim();
      if (key && chainId && orderId && !index.has(key)) index.set(key, { chainId, orderId });
    }
  };
  for (const [state, maxPages] of [
    [null, BUYING_INDEX_PAGES.anyState],
    ["HISTORICAL", BUYING_INDEX_PAGES.historical],
  ] as const) {
    try {
      add(await fetchRecentStockxBuyingOrders(token, { first: 100, maxPages, state }));
    } catch (err) {
      console.warn(`[GALAXUS-AWB] buying index state=${state ?? "any"} failed: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
    }
  }
  return index;
}
const MAX_CONSECUTIVE_AUTH_FAILURES = 3;
const CANDIDATE_POOL_MULTIPLIER = 6;
/** An open link not refreshed for this long is read again before the recent ones. */
const STALE_LINK_AFTER_MS = 24 * 60 * 60 * 1000;
/** Statuses that mean the pair is already with us: nothing left to refresh (exact, plus any "DELIVER..." spelling). */
const DELIVERED_STATUSES = ["BUYER_RECEIVED", "COMPLETE", "COMPLETED"] as const;

const GALAXUS_DELIVERY_TYPES = ["direct_delivery", "warehouse_delivery"] as const;

export type GalaxusAwbBackfillItem = AwbBackfillItem & {
  channel: "galaxus";
  galaxusOrderRef: string | null;
  deliveryType?: string | null;
};

export type GalaxusAwbBackfillResult = Omit<
  AwbBackfillResult,
  "items" | "emailsSent" | "enrichHealed" | "enrichFailed" | "enrichItems"
> & {
  emailsSent: number;
  items: GalaxusAwbBackfillItem[];
};

export type GalaxusAwbBackfillOptions = {
  token: string;
  /**
   * Additional bearer tokens to try when the primary token can't see a buy
   * (e.g. multi-account setups where one warehouse label lives on account B
   * but cron only refreshed account A's token). Deduped with `token`.
   */
  extraTokens?: string[];
  days?: number;
  limit?: number;
  dryRun?: boolean;
  includeFulfilled?: boolean;
  /** Soft wall-clock budget; partial OK with abortedReason=budget_exhausted. */
  budgetMs?: number;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** @deprecated import from `@/lib/stockxAwbBackfill` */
export { isRealStockxBuyRef };

function normalizeStockxStatus(
  currentStatusKey: string | null | undefined,
  orderStatusRaw: string | null | undefined
): string | null {
  const key = String(currentStatusKey || "").trim().toUpperCase();
  if (key) return key;
  const raw = String(orderStatusRaw || "").trim().toUpperCase();
  if (!raw) return null;
  if (raw.includes("CANCEL")) return "CANCELLED";
  if (raw.includes("REFUND")) return "REFUNDED";
  return raw;
}

type BuySnapshot = {
  trackingUrl: string | null;
  awb: string | null;
  stockxStatus: string | null;
  checkoutType: string | null;
  states: unknown;
  estimatedDelivery: Date | null;
  latestEstimatedDelivery: Date | null;
  chainId: string | null;
  orderId: string | null;
};

async function loadBuySnapshot(
  token: string,
  candidate: {
    stockxChainId: string | null;
    stockxOrderId: string | null;
    stockxOrderNumber: string;
  },
  opts: { index?: BuyingIndex; allowSlowLookup?: boolean } = {}
): Promise<{ snapshot: BuySnapshot | null; httpStatus: number; error: string | null; authFailed: boolean }> {
  let chainId = String(candidate.stockxChainId ?? "").trim();
  let orderId = String(candidate.stockxOrderId ?? "").trim();
  if (!(chainId && orderId) && opts.index) {
    const hit = opts.index.get(normalizeOrderNumberKey(candidate.stockxOrderNumber));
    if (hit) {
      chainId = hit.chainId;
      orderId = hit.orderId;
    }
  }

  if (chainId && orderId) {
    const { httpStatus, buyOrder, error } = await fetchBuyOrder(token, chainId, orderId);
    if (buyOrder) {
      const trackingUrl = buyOrder?.shipping?.shipment?.trackingUrl || null;
      const etaMin = buyOrder?.estimatedDeliveryDateRange?.estimatedDeliveryDate || null;
      const etaMax = buyOrder?.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate || null;
      return {
        snapshot: {
          trackingUrl,
          awb: extractAwbFromTrackingUrl(trackingUrl),
          stockxStatus: normalizeStockxStatus(
            buyOrder?.currentStatus?.key || null,
            buyOrder?.status || null
          ),
          checkoutType: typeof buyOrder?.checkoutType === "string" ? buyOrder.checkoutType : null,
          states: buyOrder?.states ?? null,
          estimatedDelivery: etaMin ? new Date(etaMin) : null,
          latestEstimatedDelivery: etaMax ? new Date(etaMax) : null,
          chainId,
          orderId,
        },
        httpStatus,
        error,
        authFailed: httpStatus === 401 || httpStatus === 403,
      };
    }
    if (httpStatus === 401 || httpStatus === 403) {
      return { snapshot: null, httpStatus, error, authFailed: true };
    }
  }

  if (opts.allowSlowLookup === false) {
    return { snapshot: null, httpStatus: 404, error: "order_not_in_buying_lists", authFailed: false };
  }
  const resolved = await resolveStockxBuyByOrderNumberWithToken(token, candidate.stockxOrderNumber);
  if (!resolved.ok) {
    return {
      snapshot: null,
      httpStatus: 404,
      error: resolved.reason || "order_number_lookup_failed",
      authFailed: false,
    };
  }

  const order = resolved.details.order;
  const trackingUrl = order?.shipping?.shipment?.trackingUrl ?? null;
  return {
    snapshot: {
      trackingUrl,
      awb: resolved.details.awb ?? extractAwbFromTrackingUrl(trackingUrl),
      stockxStatus: normalizeStockxStatus(
        order?.currentStatus?.key || null,
        order?.status != null ? String(order.status) : null
      ),
      checkoutType: typeof order?.checkoutType === "string" ? order.checkoutType : null,
      states: order?.states ?? null,
      estimatedDelivery: resolved.details.etaMin ?? null,
      latestEstimatedDelivery: resolved.details.etaMax ?? null,
      chainId: String(resolved.listNode.chainId ?? order?.chainId ?? "").trim() || null,
      orderId: String(resolved.listNode.orderId ?? order?.id ?? "").trim() || null,
    },
    httpStatus: 200,
    error: null,
    authFailed: false,
  };
}

/** Galaxus StockX matches (direct + warehouse) for inbound AWB backfill. */
export async function selectGalaxusAwbCandidates(args: {
  since: Date;
  limit: number;
  includeFulfilled: boolean;
}) {
  const prismaAny = prisma as any;
  // Links whose last refreshes failed wait out a backoff: they must not hold the head of the oldest-first half.
  const backedOff = await loadBackedOffIds("galaxus");
  const notBackedOff = backedOff.length ? { id: { notIn: backedOff } } : {};
  const pool = await prismaAny.galaxusStockxMatch.findMany({
    where: {
      ...notBackedOff,
      galaxusOrderDate: { gte: args.since },
      // NULL status included (DB_RECONCILE links): a bare NOT IN never refreshed them.
      AND: [stockxStatusNotTerminalWhere({ nullable: true })],
      order: { deliveryType: { in: [...GALAXUS_DELIVERY_TYPES] } },
    },
    select: {
      id: true,
      galaxusOrderId: true,
      galaxusOrderRef: true,
      galaxusOrderDate: true,
      galaxusOrderLineId: true,
      stockxOrderNumber: true,
      stockxChainId: true,
      stockxOrderId: true,
      stockxAwb: true,
      order: { select: { deliveryType: true } },
    },
    orderBy: { galaxusOrderDate: "desc" },
    take: args.includeFulfilled ? args.limit * 3 : args.limit * CANDIDATE_POOL_MULTIPLIER,
  });

  // Recency starves old open links: a purchase cancelled by StockX weeks ago stayed "order created" for a month
  // (03-RAY5KVXV79, 2026-12-10). Half of every run therefore goes to the open links refreshed LONGEST ago
  // (updatedAt ASC), parcel or not: each run moves its rows to the back, so every open link is re-read within
  // a few runs instead of only the ~300 most recent ones. Cancelled / refunded / delivered links are skipped.
  const stale = await prismaAny.galaxusStockxMatch.findMany({
    where: {
      ...notBackedOff,
      galaxusOrderDate: { gte: args.since },
      // Real StockX buys only: manual refs never refresh and would sit at the head of the queue for ever.
      stockxOrderNumber: { startsWith: "0" },
      updatedAt: { lt: new Date(Date.now() - STALE_LINK_AFTER_MS) },
      // NULL status included (DB_RECONCILE links): a bare NOT IN never refreshed them.
      AND: [
        stockxStatusNotTerminalWhere({
          nullable: true,
          extraTerminal: DELIVERED_STATUSES,
          extraContains: ["DELIVER"],
        }),
      ],
      order: { deliveryType: { in: [...GALAXUS_DELIVERY_TYPES] } },
    },
    select: {
      id: true,
      galaxusOrderId: true,
      galaxusOrderRef: true,
      galaxusOrderDate: true,
      galaxusOrderLineId: true,
      stockxOrderNumber: true,
      stockxChainId: true,
      stockxOrderId: true,
      stockxAwb: true,
      order: { select: { deliveryType: true } },
    },
    orderBy: { updatedAt: "asc" },
    take: Math.max(1, Math.ceil(args.limit / 2)),
  });
  const staleIds = new Set((stale as any[]).map((row) => String(row.id)));
  const seenIds = new Set<string>();
  const merged = [...(stale as any[]), ...(pool as any[])].filter((row) => {
    const id = String(row.id);
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    return true;
  });
  const stockxRows = merged.filter((row) => isRealStockxBuyRef(row.stockxOrderNumber));
  const orderIds = Array.from(new Set(stockxRows.map((row) => String(row.galaxusOrderId)).filter(Boolean)));

  // Line-level fulfilment gate: sibling line's DELR must not hide THIS line's missing AWB.
  // Match rows carry `galaxusOrderLineId`; only skip candidates whose specific line is fully shipped.
  const closedLineIds = new Set<string>();
  if (!args.includeFulfilled && orderIds.length > 0) {
    const orders = await prisma.galaxusOrder.findMany({
      where: { id: { in: orderIds } },
      select: {
        id: true,
        galaxusOrderId: true,
        lines: {
          select: {
            id: true,
            quantity: true,
            buyerPid: true,
            supplierPid: true,
            gtin: true,
            warehouseMarkedShippedAt: true,
          },
        },
      },
    });
    const orderRefs = Array.from(
      new Set(orders.map((o) => String(o.galaxusOrderId ?? "").trim()).filter(Boolean))
    );
    const [delrShipmentIds, existingItems] = await Promise.all([
      loadDelrShipmentIdsForOrders(orderIds, orderRefs),
      loadShipmentItemsForOrders(orderIds),
    ]);
    const coverage = computeShipmentCoverageForOrders(orders, existingItems, delrShipmentIds);
    for (const [lineId, cov] of Object.entries(coverage)) {
      if ((cov?.remaining ?? 0) <= 0) closedLineIds.add(lineId);
    }
  }

  const ranked = stockxRows.map((row) => ({
    ...row,
    deliveryType: row.order?.deliveryType ?? null,
  }));
  const isOpen = (row: (typeof ranked)[number]) => {
    const lineId = String(row.galaxusOrderLineId ?? "").trim();
    // Direct-delivery matches may lack ShipmentItem coverage data → keep them.
    const dt = String(row.order?.deliveryType ?? "").toLowerCase();
    if (dt === "direct_delivery") return true;
    return !lineId || !closedLineIds.has(lineId);
  };
  const recent = ranked.filter((row) => !staleIds.has(String(row.id)));
  const open = recent.filter(isOpen);
  // Closed/historical lines still missing AWB (skipped link / late AWB) stay in the queue.
  const closedMissingAwb = args.includeFulfilled
    ? []
    : recent.filter((row) => !isOpen(row) && !row.stockxAwb);
  // Longest-unrefreshed first (already updatedAt ASC), then the recent ones: missing AWB first, parcel later.
  const oldest = ranked.filter(
    (row) => staleIds.has(String(row.id)) && (isOpen(row) || (!args.includeFulfilled && !row.stockxAwb))
  );

  const picked = new Set<string>();
  return [
    ...oldest,
    ...open.filter((row) => !row.stockxAwb),
    ...closedMissingAwb,
    ...open.filter((row) => Boolean(row.stockxAwb)),
  ]
    .filter((row) => {
      const id = String(row.id);
      if (picked.has(id)) return false;
      picked.add(id);
      return true;
    })
    .slice(0, args.limit);
}

export async function runGalaxusAwbBackfill(
  options: GalaxusAwbBackfillOptions
): Promise<GalaxusAwbBackfillResult> {
  const token = String(options.token || "").trim().replace(/^bearer\s+/i, "");
  if (!token) throw new Error("Missing StockX bearer token");
  const tokenPool: string[] = [];
  const pushToken = (raw: string | null | undefined) => {
    const cleaned = String(raw ?? "").trim().replace(/^bearer\s+/i, "");
    if (cleaned && !tokenPool.includes(cleaned)) tokenPool.push(cleaned);
  };
  pushToken(token);
  for (const extra of options.extraTokens ?? []) pushToken(extra);

  const days = Math.min(Math.max(Number(options.days ?? 45) || 45, 1), 180);
  const limit = Math.min(Math.max(Number(options.limit ?? 40) || 40, 1), 200);
  const dryRun = Boolean(options.dryRun ?? false);
  const includeFulfilled = Boolean(options.includeFulfilled ?? false);

  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const candidates = await selectGalaxusAwbCandidates({ since, limit, includeFulfilled });
  const prismaAny = prisma as any;
  const deadlineAt =
    options.budgetMs != null && Number.isFinite(options.budgetMs) && options.budgetMs > 0
      ? Date.now() + Math.max(5_000, Math.floor(options.budgetMs))
      : null;

  const items: GalaxusAwbBackfillItem[] = [];
  let updated = 0;
  let authFailures = 0;
  let consecutiveAuthFailures = 0;
  let abortedReason: string | null = null;
  const indexes = new Map<string, Promise<BuyingIndex>>();
  const indexFor = (t: string) => {
    let p = indexes.get(t);
    if (!p) {
      p = buildBuyingIndex(t);
      indexes.set(t, p);
    }
    return p;
  };
  let slowLookups = 0;

  for (const [index, candidate] of candidates.entries()) {
    if (deadlineAt != null && Date.now() >= deadlineAt) {
      abortedReason = AWB_BUDGET_EXHAUSTED;
      break;
    }
    const label = {
      channel: "galaxus" as const,
      galaxusOrderRef: candidate.galaxusOrderRef ?? null,
      shopifyOrderName: candidate.galaxusOrderRef,
      stockxOrderNumber: candidate.stockxOrderNumber,
      deliveryType: candidate.deliveryType ?? null,
    };

    try {
      let snapshot: BuySnapshot | null = null;
      let httpStatus = 0;
      let error: string | null = null;
      let authFailed = false;
      let lastAuthFailedFromMissing = false;
      const needsIndex = !(String(candidate.stockxChainId ?? "").trim() && String(candidate.stockxOrderId ?? "").trim());
      for (const attemptToken of tokenPool) {
        const attempt = await loadBuySnapshot(attemptToken, candidate, {
          index: needsIndex ? await indexFor(attemptToken) : undefined,
          allowSlowLookup: slowLookups < MAX_SLOW_LOOKUPS_PER_PASS,
        });
        if (needsIndex && attempt.error === "order_number_lookup_failed") slowLookups += 1;
        if (needsIndex && attempt.snapshot && !attempt.snapshot.chainId) slowLookups += 1;
        snapshot = attempt.snapshot;
        httpStatus = attempt.httpStatus;
        error = attempt.error;
        authFailed = attempt.authFailed;
        if (snapshot) break;
        // 404 / "not found" on this token likely means the buy lives on the other
        // account — try the next token before giving up. Auth failures also fall
        // through so a stale account-A token doesn't mask account-B success.
        lastAuthFailedFromMissing = authFailed;
      }
      authFailed = lastAuthFailedFromMissing && !snapshot;

      if (!snapshot) {
        items.push({
          ...label,
          status: authFailed ? "AUTH_FAILED" : "ERROR",
          error: error || `HTTP ${httpStatus}`,
        });
        // A link that cannot be read waits longer each time (a token problem is not the link's fault).
        if (!authFailed && !dryRun) await noteRefreshFailure("galaxus", candidate.id, error || `HTTP ${httpStatus}`);
        if (authFailed) {
          authFailures += 1;
          consecutiveAuthFailures += 1;
          if (consecutiveAuthFailures >= MAX_CONSECUTIVE_AUTH_FAILURES) {
            abortedReason =
              "StockX rejected the token three times in a row. Refresh the StockX session, then retry.";
            break;
          }
        }
        continue;
      }

      consecutiveAuthFailures = 0;
      const carrier = carrierFromTrackingUrl(snapshot.trackingUrl);

      if (dryRun) {
        items.push({
          ...label,
          status: snapshot.awb ? "DRY_RUN" : "NO_TRACKING",
          awb: snapshot.awb,
          carrier,
          stockxStatus: snapshot.stockxStatus,
        });
        continue;
      }

      const patch: Record<string, unknown> = {
        updatedAt: new Date(),
        ...(snapshot.awb ? { stockxAwb: snapshot.awb, stockxTrackingUrl: snapshot.trackingUrl } : {}),
        ...(snapshot.stockxStatus ? { stockxStatus: snapshot.stockxStatus } : {}),
        ...(snapshot.checkoutType ? { stockxCheckoutType: snapshot.checkoutType } : {}),
        ...(snapshot.states ? { stockxStates: snapshot.states } : {}),
        ...(snapshot.estimatedDelivery
          ? { stockxEstimatedDelivery: snapshot.estimatedDelivery }
          : {}),
        ...(snapshot.latestEstimatedDelivery
          ? { stockxLatestEstimatedDelivery: snapshot.latestEstimatedDelivery }
          : {}),
        ...(snapshot.chainId && !candidate.stockxChainId ? { stockxChainId: snapshot.chainId } : {}),
        ...(snapshot.orderId && !candidate.stockxOrderId ? { stockxOrderId: snapshot.orderId } : {}),
      };

      // Guarded by the order number read at selection time: while this run waited for StockX the line may have
      // been re-bought (the cancelled buy replaced by a new number). The answer about the OLD buy must never be
      // written onto the NEW link (it would show the new purchase as cancelled, with the old parcel).
      const written = await prismaAny.galaxusStockxMatch.updateMany({
        where: { id: candidate.id, stockxOrderNumber: candidate.stockxOrderNumber },
        data: patch,
      });
      if (!written?.count) {
        items.push({ ...label, status: "ERROR", error: "relinked_during_refresh: link now holds another purchase, answer dropped" });
        continue;
      }
      await clearRefreshBackoff("galaxus", candidate.id);

      const unitOrderId = snapshot.orderId || candidate.stockxOrderId;
      // StockX cancelled/refunded this buy: the purchase unit must stop counting as "bought".
      if (isTerminalStockxBuyStatus(snapshot.stockxStatus)) {
        await closeStxUnitsQuiet({
          status: snapshot.stockxStatus,
          stockxOrderNumbers: [candidate.stockxOrderNumber],
          stockxOrderIds: [unitOrderId],
        });
      }
      if (
        unitOrderId &&
        (snapshot.awb || snapshot.estimatedDelivery || snapshot.latestEstimatedDelivery || snapshot.checkoutType)
      ) {
        // The StockX order API is the only clean ETA source (checkout text was garbage):
        // keep the purchase unit's window and lane current even before the AWB exists.
        await prismaAny.stxPurchaseUnit
          .updateMany({
            where: { stockxOrderId: String(unitOrderId) },
            data: {
              ...(snapshot.awb ? { awb: snapshot.awb } : {}),
              ...(snapshot.estimatedDelivery ? { etaMin: snapshot.estimatedDelivery } : {}),
              ...(snapshot.latestEstimatedDelivery ? { etaMax: snapshot.latestEstimatedDelivery } : {}),
              ...(snapshot.checkoutType ? { checkoutType: snapshot.checkoutType } : {}),
            },
          })
          .catch(() => null);
      }

      if (snapshot.awb) {
        updated += 1;
        items.push({
          ...label,
          status: "UPDATED",
          awb: snapshot.awb,
          carrier,
          stockxStatus: snapshot.stockxStatus,
        });
      } else {
        items.push({
          ...label,
          status: "NO_TRACKING",
          stockxStatus: snapshot.stockxStatus,
        });
      }
    } catch (err: any) {
      items.push({ ...label, status: "ERROR", error: err?.message || "Unknown error" });
      if (!dryRun) await noteRefreshFailure("galaxus", candidate.id, err?.message || "Unknown error");
    }

    if (index + 1 < candidates.length) {
      await sleep(DETAIL_DELAY_MS);
    }
  }

  return {
    dryRun,
    scanned: items.length,
    candidates: candidates.length,
    updated,
    emailsSent: 0,
    authFailures,
    abortedReason,
    items,
  };
}
