/**
 * Shopify side of the unified queue: open paid orders with no StockX link, plus
 * cancelled StockX orders that deserve a rebuy.
 * Order lines are cached on disk: lines never change after the sale, and the Shopify
 * API throttle (~150 points) makes re-scanning 400+ orders take minutes.
 */
import { MAX_LOSS_PCT } from "@/lib/stockxAutoCheckout/types";
import { stripUsTitlePrefix } from "@/galaxus/kickdb/sizeResolve";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { isPackageProtectionShopifyLine } from "@/app/utils/matching";
import { detectShopifyExpress } from "@/lib/stockxAutoCheckout/detectShopifyExpress";
import { isClearlyNotStockxBuyable } from "@/lib/stockxAutoCheckout/nonStockxBuyable";
import { loadOwnedStockIndex, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { BUYER_DIR, readJson, writeJsonAtomic } from "@/lib/stockxBuyer/ledger";
import { jobKey, shouldRebuyCancelled } from "@/lib/stockxBuyer/policy";
import { lineIsFulfilled, REBUY_WINDOW_DAYS, rebuyJobKey, rebuyWindowAllows } from "@/lib/stockxBuyer/rebuyWindow";
import { recordVerdict } from "@/lib/stockxBuyer/verdictStore";
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/terminalStatus";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { slugKindConflict } from "@/lib/stockxBuyer/slugSanity";
import { loadBuyerExchangeView } from "@/lib/sav/exchangeBuyer";
import { lineBoughtByHand, lineLockedByExchange, type BuyerExchangeView } from "@/lib/sav/exchangeState";

export type ShopifyJob = {
  key: string;
  source: "shopify";
  orderName: string;
  orderRef: string;
  lineItemId: string | null;
  title: string;
  sku: string;
  slug: string;
  sizeEU: string;
  express: boolean;
  createdAt: number;
  saleChf: number | null;
  /** Rebuy of a cancelled StockX order (relink over the cancelled match). */
  rebuyOfCancelled: boolean;
  /** Line barcode when Shopify has one: exact StockX size match for the live pre-check. */
  gtin?: string | null;
};

export type CachedLine = {
  lineItemId: string | null;
  title: string;
  sku: string;
  gtin?: string | null;
  /** Shopify product gid (absent on entries cached before this field existed). */
  productId?: string | null;
  productHandle?: string | null;
  sizeEU: string;
  express: boolean;
  skip: boolean;
  /** Cancel or refund in flight: do not queue a StockX buy. */
  buyBlockReason?: string | null;
  saleChf: number | null;
  /** Units ordered on the line. Absent on entries cached before this field existed (= 1). */
  quantity?: number;
};

const LINES_CACHE = path.join(BUYER_DIR, "shopify-lines-cache.json");

export function normName(n: string): string {
  const t = String(n || "").trim();
  return t.startsWith("#") ? t : `#${t}`;
}

/**
 * Pure. Style ids are colour-coded (DM1275-250, HQ2592-005, 672521116-13), so the first
 * hyphen segment alone misses the KickDB row. Strip a trailing size, then try the full
 * id and progressively shorter hyphen prefixes.
 */
export function skuCandidates(raw: string): string[] {
  const sku = String(raw || "").trim();
  if (!sku) return [];
  const stripped = sku
    .replace(/-(\d{2}(?:\s*[12]\s*\/\s*3|\.\d+)?|OS)\s*$/i, "")
    .replace(/-(XX?S|S|M|L|XX?L|XXXL|[2-4]XL)\s*$/i, "");
  const parts = (stripped || sku).split("-").filter(Boolean);
  const out: string[] = [];
  for (let i = parts.length; i >= 1; i -= 1) out.push(parts.slice(0, i).join("-"));
  if (!out.includes(sku)) out.unshift(sku);
  return out;
}

/** Shopify line SKUs are often `<kickdbProductId>-<size>`, not a style id. */
export function kickdbIdFromSupplierSku(sku: string | null | undefined): string | null {
  const m = String(sku || "").match(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
  );
  return m ? m[0].toLowerCase() : null;
}

const titleTokens = (s: string) =>
  new Set(
    String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter(Boolean)
  );

/**
 * Pure. Several StockX products can carry the same style id (FV5029-010 = Jordan 4 Black Cat
 * AND a Black Cat basketball). Pick the one whose name is the ordered title: exact name, or a
 * clear best token overlap. Otherwise ambiguous: never guess (2026-12-01 #7900 paid a ball,
 * because "most recently updated row" won).
 */
export function pickUrlKeyByTitle(
  rows: Array<{ urlKey: string | null; name: string | null }>,
  title: string | null | undefined
): { urlKey: string | null; ambiguous: boolean } {
  const byKey = new Map<string, string>();
  for (const r of rows) {
    const k = r.urlKey?.trim();
    if (k && !byKey.has(k)) byKey.set(k, String(r.name ?? ""));
  }
  if (byKey.size <= 1) return { urlKey: [...byKey.keys()][0] ?? null, ambiguous: false };
  // Shopify titles may end with the size ("… Low Black - 45").
  const bare = String(title ?? "").replace(/\s+-\s+[\w.,/ ]{1,8}$/, "");
  const t = titleTokens(bare);
  if (!t.size) return { urlKey: null, ambiguous: true };
  const key = (s: Set<string>) => [...s].join(" ");
  const exact = [...byKey].filter(([, name]) => key(titleTokens(name)) === key(t));
  if (exact.length === 1) return { urlKey: exact[0]![0], ambiguous: false };
  if (exact.length > 1) return { urlKey: null, ambiguous: true };
  const scored = [...byKey].map(([urlKey, name]) => {
    const n = titleTokens(name);
    let both = 0;
    for (const w of t) if (n.has(w)) both += 1;
    return { urlKey, score: both / (t.size + n.size - both || 1) };
  });
  scored.sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (best && best.score >= 0.6 && best.score - (second?.score ?? 0) >= 0.15) return { urlKey: best.urlKey, ambiguous: false };
  return { urlKey: null, ambiguous: true };
}

/** SKU (+ ordered title) → StockX url key. `ambiguous`: several products, none clearly the order. */
export async function resolveUrlKeyForSku(
  sku: string,
  title?: string | null
): Promise<{ urlKey: string | null; ambiguous: boolean }> {
  const kickdbId = kickdbIdFromSupplierSku(sku);
  if (kickdbId) {
    const byId = await prisma.kickDBProduct.findFirst({
      where: { kickdbProductId: kickdbId, urlKey: { not: null } },
      select: { urlKey: true },
    });
    const fromId = byId?.urlKey?.trim();
    if (fromId) return { urlKey: fromId, ambiguous: false };
  }
  const select = { urlKey: true, name: true } as const;
  for (const styleId of skuCandidates(sku)) {
    const rows = await prisma.kickDBProduct.findMany({
      where: { styleId: { equals: styleId, mode: "insensitive" }, urlKey: { not: null } },
      select,
      take: 50,
    });
    if (rows.length) return pickUrlKeyByTitle(rows, title);
  }
  // KickDB stores multi-colour-way styles as one string ("A / B / C"); Shopify SKUs may carry
  // any single part. Match a part inside the stored style id (never a fragment shorter than 8 chars).
  for (const part of skuStyleParts(sku)) {
    const rows = await prisma.kickDBProduct.findMany({
      where: { styleId: { contains: part, mode: "insensitive" }, urlKey: { not: null } },
      select,
      take: 50,
    });
    if (rows.length) return pickUrlKeyByTitle(rows, title);
  }
  return { urlKey: null, ambiguous: false };
}

/**
 * The Shopify product was created from one KickDB product (ShopifySyncState): that is the StockX
 * product sold, no guess. 2026-12-01 #7900: the line pointed at air-jordan-4-retro-black-cat-2025,
 * the SKU guess bought a basketball. Then the variant GTIN, then the SKU + title.
 */
export async function resolveUrlKeyForLine(line: {
  productId?: string | null;
  productHandle?: string | null;
  gtin?: string | null;
  sku?: string | null;
  title?: string | null;
}): Promise<{ urlKey: string | null; ambiguous: boolean }> {
  if (line.productId) {
    const rows = await prisma.shopifySyncState
      .findMany({ where: { shopifyProductId: line.productId }, select: { product: { select: { urlKey: true } } }, take: 5 })
      .catch(() => []);
    const keys = [...new Set(rows.map((r) => r.product?.urlKey?.trim()).filter((k): k is string => Boolean(k)))];
    // A Shopify product can be synced from two KickDB rows (men/women, adult/kids): its handle decides.
    const k = keys.length === 1 ? keys[0] : keys.find((x) => x === line.productHandle);
    if (k) return { urlKey: k, ambiguous: false };
  }
  const gtin = String(line.gtin ?? "").replace(/\D/g, "");
  if (gtin.length >= 8) {
    const rows = await prisma.kickDBVariant
      .findMany({ where: { gtin }, select: { product: { select: { urlKey: true } } }, take: 5 })
      .catch(() => []);
    const keys = [...new Set(rows.map((r) => r.product?.urlKey?.trim()).filter((k): k is string => Boolean(k)))];
    if (keys.length === 1) return { urlKey: keys[0]!, ambiguous: false };
  }
  return line.sku ? resolveUrlKeyForSku(line.sku, line.title) : { urlKey: null, ambiguous: false };
}

export async function urlKeyForSku(sku: string, title?: string | null): Promise<string | null> {
  return (await resolveUrlKeyForSku(sku, title)).urlKey;
}

/** Pure: style-id parts of a compound SKU ("553770 WHGP7 9061 / 553770 WIEF1 9061-38"), size stripped. */
export function skuStyleParts(raw: string): string[] {
  const out: string[] = [];
  for (const piece of String(raw || "").split("/")) {
    const p = piece
      .trim()
      .replace(/-(\d{2}(?:\s*[12]\s*\/\s*3|\.\d+)?|OS|XX?S|S|M|L|XX?L|XXXL|[2-4]XL)\s*$/i, "")
      .trim();
    if (p.replace(/\s+/g, "").length >= 8 && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Pure: is this Shopify order worth a StockX buy? Paid, not cancelled, not fully refunded. */
export function orderIsBuyable(o: {
  financialStatus?: string | null;
  netSalesChf?: unknown;
  totalSalesChf?: unknown;
  refundedAmountChf?: unknown;
}): boolean {
  const fin = String(o.financialStatus || "").toUpperCase();
  if (fin.includes("REFUND") && !fin.includes("PARTIAL")) return false;
  const net = Number(o.netSalesChf ?? o.totalSalesChf ?? 0);
  const refunded = Number(o.refundedAmountChf ?? 0);
  const gross = Number(o.totalSalesChf ?? 0);
  if (!(net > 0)) return false;
  if (gross > 0 && refunded >= gross - 0.01) return false;
  return true;
}

/** `shipCountry`: ISO code of the delivery address, null = order without address. Absent = not read yet. */
type Cache = Record<string, { at: number; lines: CachedLine[]; shipCountry?: string | null }>;

/** Countries the buyer serves on its own. Elsewhere Théo handles each order by hand (decision 2026-12-22). */
const AUTO_BUY_COUNTRIES: ReadonlySet<string> = new Set(["CH", "LI"]);

/** One phone alert per line, not one per day (the alert store forgets a key after 30 days). */
const BY_HAND_ALERT_TTL_MS = 30 * 24 * 3600_000;

/** Pure. An order without a delivery address (in-store sale, pickup) is a Swiss one. */
export function shipsOutsideAutoBuy(country: string | null | undefined): boolean {
  const code = String(country ?? "").trim().toUpperCase();
  return Boolean(code) && !AUTO_BUY_COUNTRIES.has(code);
}

/** Delivery country of an order, live from Shopify. Throws on API failure: the caller skips the order this cycle. */
async function fetchShipCountry(shopifyOrderId: string): Promise<string | null> {
  const id = shopifyOrderId.startsWith("gid://") ? shopifyOrderId : `gid://shopify/Order/${shopifyOrderId.replace(/\D/g, "")}`;
  const res = await shopifyGraphQL<{ order: { shippingAddress: { countryCodeV2: string | null } | null } | null }>(
    `query($id:ID!){ order(id:$id){ shippingAddress { countryCodeV2 } } }`,
    { id },
    { estimatedQueryCost: 3 }
  );
  if (!res.data?.order) throw new Error("order country unreadable");
  return res.data.order.shippingAddress?.countryCodeV2 ?? null;
}

/**
 * Pure. order-by-name answers `{ lineItems: [] }` for a genuinely empty order (fulfilled,
 * cancelled) but `{ error }` / non-2xx on API trouble. The error case used to be read as
 * "no lines" and cached empty, hiding a live order from the buyer. Throw instead so the
 * caller skips the order this cycle and nothing gets cached.
 */
export function parseLineItemsResponse(ok: boolean, json: any): any[] {
  if (!ok || json == null || json.error) {
    throw new Error(`order-by-name failed: ${String(json?.error ?? "no body").slice(0, 120)}`);
  }
  if (!Array.isArray(json.lineItems)) throw new Error("order-by-name: lineItems missing");
  return json.lineItems;
}

async function fetchLines(orderName: string): Promise<CachedLine[]> {
  const { POST } = await import("@/app/api/shopify/order-by-name/route");
  const res = await POST(
    new Request("http://local/api/shopify/order-by-name", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderName }),
    }) as any
  );
  const json: any = await res.json().catch(() => null);
  const lines = parseLineItemsResponse(res.ok, json);
  return lines.map((line): CachedLine => {
    const title = String(line.title || "");
    const sku = String(line.sku || "").trim();
    const skip =
      isPackageProtectionShopifyLine(title, sku) ||
      Boolean(line.isStorePickup) ||
      (line.physicalStockQty != null && Number(line.physicalStockQty) > 0);
    return {
      lineItemId: String(line.lineItemId || "") || null,
      title,
      sku,
      gtin: String(line.gtin || "").trim() || null,
      productId: String(line.productId || "") || null,
      productHandle: String(line.productHandle || "") || null,
      // "US 9" (footwear with no EU chart) is read as the plain US number, like the old bare titles.
      sizeEU: stripUsTitlePrefix(String(line.sizeEU || line.variantTitle || ""))
        .replace(/^EU\s*/i, "")
        .trim(),
      express: detectShopifyExpress({
        deliveryMode: line.deliveryMode ?? null,
        deliveryModeLabel: line.deliveryModeLabel ?? null,
        shippingLineTitles: line.shippingLineTitles ?? null,
      }),
      skip,
      buyBlockReason: line.buyBlockReason ? String(line.buyBlockReason) : null,
      saleChf:
        String(line.currencyCode || "CHF").toUpperCase() === "CHF" && Number.isFinite(Number(line.price))
          ? Number(line.price)
          : null,
      quantity: Math.max(1, Math.floor(Number(line.quantity)) || 1),
    };
  });
}

/** An order with zero lines (fulfilled/removed) is re-checked after this, not every cycle. */
export const EMPTY_LINES_TTL_MS = 6 * 3600_000;
/**
 * A young order can read empty only because Shopify search has not indexed it yet. Do not
 * hide a fresh (often Express) order for 6 h on that: re-check it quickly.
 */
export const YOUNG_ORDER_MS = 48 * 3600_000;
export const EMPTY_LINES_YOUNG_TTL_MS = 10 * 60_000;

/** Pure: is the cached entry usable right now? Non-empty never expires; empty expires. */
export function cacheEntryFresh(
  hit: { at: number; lines: unknown[] } | undefined,
  now: number,
  orderCreatedAt?: number | null
): hit is { at: number; lines: CachedLine[] } {
  if (!hit) return false;
  if (hit.lines.length) return true;
  const young = orderCreatedAt != null && now - orderCreatedAt < YOUNG_ORDER_MS;
  return now - hit.at < (young ? EMPTY_LINES_YOUNG_TTL_MS : EMPTY_LINES_TTL_MS);
}

/** Lines for an order, from cache when present. Throws on API failure (caller skips order this cycle). */
export async function loadOrderLines(
  orderName: string,
  cache: Cache,
  orderCreatedAt?: number | null
): Promise<CachedLine[]> {
  const hit = cache[orderName];
  if (cacheEntryFresh(hit, Date.now(), orderCreatedAt)) return hit.lines;
  const lines = await fetchLines(orderName);
  cache[orderName] = { at: Date.now(), lines };
  return lines;
}

/**
 * 'bought'    → live StockX order linked.
 * 'cancelled' → linked StockX order was cancelled: only the rebuy sweep may touch it
 *               (open queue must skip it, or the same line is queued twice).
 * 'none'      → never linked.
 */
export async function lineLinkState(lineItemId: string): Promise<"bought" | "cancelled" | "none"> {
  const ids = [lineItemId, lineItemId.replace(/\D/g, "")].filter(Boolean);
  const hit = await prisma.orderMatch.findFirst({
    where: {
      shopifyLineItemId: { in: ids },
      stockxOrderNumber: { not: "" },
      NOT: { stockxOrderNumber: { startsWith: "pp:" } },
    },
    select: { stockxOrderNumber: true, stockxStatus: true },
  });
  if (!hit?.stockxOrderNumber?.trim()) return "none";
  return isCancelledStatus(hit.stockxStatus) ? "cancelled" : "bought";
}

/** Pure. */
export function isCancelledStatus(status: string | null | undefined): boolean {
  return isTerminalStockxBuyStatus(status);
}

export type BuildOpts = {
  since: Date;
  /** Restrict to these order names (#7661). */
  only?: Set<string> | null;
  /** Hard cap on Shopify API loads per call for UNLINKED orders (the ones that need a buy). */
  maxApiLoads?: number;
  /** Scan budget while no job is ready yet (initial cache warm-up). */
  maxApiLoadsWhenEmpty?: number;
  /** Extra budget for already-linked orders (multi-line check). Low priority. */
  maxLinkedApiLoads?: number;
  /** Stop scanning once this many jobs are ready, so buying starts fast. */
  stopAfterJobs?: number;
  log?: (msg: string) => void;
};

/** Manual never-buy list: STOCKX_BUYER_SHOPIFY_SKIP_ORDERS="#7780,#7821". Survives cache refresh. */
export function shopifySkipOrders(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    String(env.STOCKX_BUYER_SHOPIFY_SKIP_ORDERS || "")
      .split(/[\s,]+/)
      .map((n) => n.trim())
      .filter(Boolean)
      .map((n) => normName(n))
  );
}

/** Open Shopify lines that need a StockX buy. Oldest first (caller re-orders with Express). */
export async function buildShopifyJobs(opts: BuildOpts): Promise<ShopifyJob[]> {
  const log = opts.log ?? (() => undefined);
  const owned = await loadOwnedStockIndex().catch((e: Error) => {
    log(`shopify owned-stock lookup failed: ${e.message}`);
    return null;
  });
  const cache = await readJson<Cache>(LINES_CACHE, {});
  const names = opts.only ? Array.from(new Set([...opts.only].flatMap((n) => [n, n.replace(/^#/, ""), normName(n)]))) : null;
  // Size exchanges (lib/sav/exchange.ts): a new size handed over is bought even on an order older than the window;
  // a new size not handed over yet (pair not back and checked ok, difference not paid) is never bought, nor one a
  // person buys elsewhere. Throws when they cannot be read, like the SAV cancellations below: the caller stops the
  // pass, a line that must not be bought here is never bought by mistake.
  const exchanges: BuyerExchangeView = await loadBuyerExchangeView();
  const exchangeOrders = [...exchanges.released.keys()].flatMap((n) => [n, n.replace(/^#/, "")]);
  const orders = await prisma.shopifyOrder.findMany({
    where: {
      cancelledAt: null,
      ...(names ? { orderName: { in: names } } : {}),
      OR: [{ createdAt: { gte: opts.since } }, ...(exchangeOrders.length ? [{ orderName: { in: exchangeOrders } }] : [])],
    },
    select: {
      shopifyOrderId: true,
      orderName: true,
      createdAt: true,
      netSalesChf: true,
      financialStatus: true,
      refundedAmountChf: true,
      totalSalesChf: true,
    },
    orderBy: { createdAt: "asc" },
  });
  const linkedNames = new Set(
    (
      await prisma.orderMatch.findMany({
        where: {
          shopifyOrderName: { in: orders.map((o) => o.orderName) },
          stockxOrderNumber: { not: "" },
          NOT: { stockxOrderNumber: { startsWith: "pp:" } },
        },
        select: { shopifyOrderName: true },
      })
    ).map((m) => m.shopifyOrderName)
  );

  const jobs: ShopifyJob[] = [];
  let apiLoads = 0;
  let linkedLoads = 0;
  const maxLoads = opts.maxApiLoads ?? 12;
  // Nothing ready yet: keep scanning (cache warm-up) up to this many loads instead of idling.
  const maxLoadsWhenEmpty = Math.max(maxLoads, opts.maxApiLoadsWhenEmpty ?? 60);
  const maxLinked = opts.maxLinkedApiLoads ?? 4;
  const stopAfter = opts.stopAfterJobs ?? Number.POSITIVE_INFINITY;
  let cacheDirty = false;

  // Unlinked orders first (they need a buy). Linked ones only for the multi-line check.
  // Among unlinked, orders never loaded come before stale caches: the load cap must not leave
  // today's orders (Express) behind old ones whose cache expired. The caller re-orders jobs.
  const buyable = orders.filter(orderIsBuyable);
  const unlinked = buyable.filter((o) => !linkedNames.has(o.orderName));
  const ordered = [
    ...unlinked.filter((o) => !cache[normName(o.orderName)]),
    ...unlinked.filter((o) => cache[normName(o.orderName)]),
    ...buyable.filter((o) => linkedNames.has(o.orderName)),
  ];

  const skipOrders = shopifySkipOrders();
  const savCancelled = await loadSavCancelledLines(ordered.map((o) => o.orderName));
  for (const order of ordered) {
    if (jobs.length >= stopAfter) break;
    const orderName = normName(order.orderName);
    if (skipOrders.has(orderName)) continue;
    const isLinked = linkedNames.has(order.orderName);
    // Lines read before a size exchange was handed over do not have the new size: read again.
    const releasedAt = exchanges.released.get(orderName) ?? 0;
    if (cache[orderName] && cache[orderName]!.at < releasedAt) delete cache[orderName];
    let lines: CachedLine[] | undefined = cacheEntryFresh(cache[orderName], Date.now(), order.createdAt.getTime())
      ? cache[orderName]!.lines
      : undefined;
    // A refund can land after the lines were cached. Re-read before any buy decision.
    const refundedNow = String(order.financialStatus || "").toUpperCase().includes("REFUND");
    if (lines && (refundedNow || lines.some((l) => l.buyBlockReason))) lines = undefined;
    if (!lines) {
      const cap = jobs.length ? maxLoads : maxLoadsWhenEmpty;
      if (isLinked ? linkedLoads >= maxLinked : apiLoads >= cap) continue;
      if (isLinked) linkedLoads += 1;
      else apiLoads += 1;
      try {
        lines = await loadOrderLines(orderName, cache, order.createdAt.getTime());
        cacheDirty = true;
      } catch (e: any) {
        log(`shopify load fail ${orderName}: ${e?.message || e}`);
        continue;
      }
    }
    if (!lines.length) {
      log(`shopify skip ${orderName} no_lines`);
      continue;
    }
    for (const line of lines) {
      if (line.skip) {
        log(`shopify skip ${orderName} line_skip ${line.title.slice(0, 60)}`);
        continue;
      }
      if (line.buyBlockReason) {
        log(`shopify skip ${orderName} ${line.buyBlockReason} ${line.title.slice(0, 60)}`);
        continue;
      }
      if (lineCancelledBySav(savCancelled, line.lineItemId)) {
        log(`shopify skip ${orderName} cancelled_by_sav ${line.title.slice(0, 60)}`);
        continue;
      }
      if (lineLockedByExchange(exchanges, orderName, { lineItemId: line.lineItemId, sku: line.sku })) {
        log(`shopify skip ${orderName} exchange_not_released ${line.title.slice(0, 60)}`);
        continue;
      }
      if (owned && ownedStockBlocks(owned, { gtin: line.gtin, sku: line.sku })) {
        log(`shopify skip ${orderName} local_stock ${line.title.slice(0, 60)}`);
        continue;
      }
      // Lines that never become jobs still get a DB verdict (deduped 24 h): the ops console
      // must see "taille introuvable" / "pas sur StockX" instead of nothing.
      const queueSkip = async (status: string, reason: string, detail: string | null, link?: string | null) => {
        // Never let an order sit silently for days: push one alert per line per day.
        if (reason === "abroad_by_hand" || reason === "exchange_by_hand") {
          const abroad = reason === "abroad_by_hand";
          await notifyNtfy({
            title: abroad ? `Commande ${orderName} hors Suisse: achat manuel` : `Échange ${orderName} : à acheter à la main`,
            message: `${line.title.slice(0, 80)} (${line.sizeEU || "?"}) — ${detail ?? ""}`,
            priority: "default",
            tags: [abroad ? "earth_africa" : "arrows_counterclockwise"],
            dedupeKey: `queueskip:${line.lineItemId ?? orderName}:${reason}`,
            dedupeTtlMs: BY_HAND_ALERT_TTL_MS,
            ...(link ? { click: link } : {}),
          }).catch(() => undefined);
        }
        return recordVerdict({
          channel: "shopify",
          orderRef: orderName,
          lineKey: jobKey("shopify", { lineItemId: line.lineItemId, orderRef: orderName }),
          status,
          reason,
          detail,
          express: line.express,
          title: line.title,
          sellChf: line.saleChf,
          source: "queue_skip",
        });
      };
      const nb = isClearlyNotStockxBuyable({ title: line.title, sku: line.sku, gtin: line.gtin ?? null });
      if (nb.notBuyable) {
        log(`shopify skip ${orderName} not_stockx ${line.sku}`);
        await queueSkip("not_stockx", "non_stockx", nb.label ?? line.sku);
        continue;
      }
      if (line.lineItemId && (await lineLinkState(line.lineItemId)) !== "none") continue;
      // Exchange the SAV recorded as « achat à la main » (cheaper elsewhere): never bought here at the StockX price.
      const byHand = opts.only ? null : lineBoughtByHand(exchanges, orderName, { sku: line.sku });
      if (byHand) {
        log(`shopify skip ${orderName} exchange_by_hand ${line.title.slice(0, 60)}`);
        await queueSkip("needs_review", "exchange_by_hand", `Paire revenue et contrôlée. ${byHand.seenAt ? `Vu à ${byHand.seenAt} à l'échange.` : "Moins cher ailleurs que sur StockX."}`, byHand.url);
        continue;
      }
      // Orders delivered abroad are bought by hand. A run started on named orders (`--orders=#8231`) is that hand.
      if (!opts.only) {
        const entry = cache[orderName];
        let country = entry?.shipCountry;
        if (country === undefined) {
          try {
            country = await fetchShipCountry(order.shopifyOrderId);
          } catch (e: any) {
            log(`shopify country fail ${orderName}: ${e?.message || e}`);
            break;
          }
          if (entry) {
            entry.shipCountry = country;
            cacheDirty = true;
          }
        }
        if (shipsOutsideAutoBuy(country)) {
          log(`shopify skip ${orderName} abroad_by_hand ${country}`);
          await queueSkip("needs_review", "abroad_by_hand", `Livraison ${country}`);
          continue;
        }
      }
      if (!line.sizeEU) {
        log(`shopify skip ${orderName} no_size ${line.sku}`);
        await queueSkip("needs_review", "no_size", line.sku || null);
        continue;
      }
      const resolved = await resolveUrlKeyForLine({ productId: line.productId, productHandle: line.productHandle, gtin: line.gtin, sku: line.sku, title: line.title });
      const slug = resolved.urlKey;
      if (!slug) {
        const why = resolved.ambiguous ? "slug_ambiguous" : "no_slug";
        log(`shopify skip ${orderName} ${why} ${line.sku}`);
        if (why === "no_slug") await queueSkip("needs_review", "no_slug", line.sku || null);
        else await queueSkip("needs_review", "slug", `slug_ambiguous: ${line.sku} "${line.title ?? ""}"`.slice(0, 200));
        continue;
      }
      const kindConflict = slugKindConflict(line.title, slug);
      if (kindConflict) {
        log(`shopify skip ${orderName} slug_mismatch ${kindConflict}`);
        await queueSkip("needs_review", "slug", `slug_mismatch: ${kindConflict}`);
        continue;
      }
      jobs.push({
        key: jobKey("shopify", { lineItemId: line.lineItemId, orderRef: orderName }),
        source: "shopify",
        orderName,
        orderRef: orderName,
        lineItemId: line.lineItemId,
        title: line.title,
        sku: line.sku,
        slug,
        sizeEU: line.sizeEU,
        express: line.express,
        createdAt: order.createdAt.getTime(),
        saleChf: line.saleChf,
        rebuyOfCancelled: false,
        gtin: line.gtin ?? null,
      });
      // One OrderMatch per line item: the buyer buys ONE unit and the others are invisible.
      // Until multi-unit links exist, each extra unit gets a verdict so the console shows
      // « 2 paires commandées, 1 achetée » instead of nothing (spec §0.10 A).
      const qty = line.quantity ?? 1;
      for (let u = 1; u < qty && u < 10; u += 1) {
        await recordVerdict({
          channel: "shopify",
          orderRef: orderName,
          lineKey: `${jobKey("shopify", { lineItemId: line.lineItemId, orderRef: orderName })}:u${u}`,
          unitIndex: u,
          status: "needs_review",
          reason: "qty_gt_1",
          detail: `${qty} unités commandées, 1 achetée automatiquement`,
          express: line.express,
          title: line.title,
          sellChf: line.saleChf,
          source: "queue_skip",
        });
      }
    }
  }
  if (cacheDirty) await writeJsonAtomic(LINES_CACHE, cache).catch(() => undefined);
  return jobs;
}

/**
 * Cancelled StockX orders (Shopify order still alive) that should be bought again.
 * Sold-out / over-margin / excluded pairs are NOT rebought (see shouldRebuyCancelled).
 */
const MATCH_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function lineGid(id: string): string {
  return id.startsWith("gid://") ? id : `gid://shopify/LineItem/${id.replace(/\D/g, "")}`;
}

/** Live line fulfillment. Empty map on failure: unknown does not block a rebuy. */
export async function fulfillmentByLineId(ids: string[]): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  const gids = [...new Set(ids.map(lineGid).filter((id) => id.length > "gid://shopify/LineItem/".length))];
  for (let i = 0; i < gids.length; i += 40) {
    const chunk = gids.slice(i, i + 40);
    const res = await shopifyGraphQL<{ nodes: Array<{ id?: string; fulfillmentStatus?: string | null } | null> }>(
      `query($ids:[ID!]!){ nodes(ids:$ids){ ... on LineItem { id fulfillmentStatus } } }`,
      { ids: chunk },
      { estimatedQueryCost: 15 }
    );
    for (const n of res.data?.nodes ?? []) {
      if (!n?.id) continue;
      map.set(n.id, n.fulfillmentStatus ?? null);
      map.set(n.id.replace(/\D/g, ""), n.fulfillmentStatus ?? null);
    }
  }
  return map;
}

/**
 * Lines the SAV cancelled and refunded from the order sheet (SavAction, lib/sav/actions.ts). The lines of an order are
 * cached without expiry, and a cancelled supplier order is bought again on its own: a line paid back to the customer
 * must never be bought after that. Numeric ids. Throws when the table cannot be read: the caller stops the pass.
 */
export async function loadSavCancelledLines(orderNames: string[]): Promise<Set<string>> {
  const names = [...new Set(orderNames.map(normName))];
  if (!names.length) return new Set();
  const rows = await prisma.savAction.findMany({
    where: { action: "CANCEL", status: "DONE", orderName: { in: names } },
    select: { lineId: true },
  });
  return new Set(rows.map((r) => String(r.lineId ?? "").replace(/\D/g, "")).filter(Boolean));
}

/** Pure. */
export function lineCancelledBySav(cancelled: ReadonlySet<string>, lineItemId: string | null | undefined): boolean {
  const id = String(lineItemId ?? "").replace(/\D/g, "");
  return Boolean(id) && cancelled.has(id);
}

const cleanSize = (raw: string | null | undefined): string =>
  stripUsTitlePrefix(String(raw ?? "")).replace(/^EU\s*/i, "").trim();

/**
 * EU size of a cancelled line to re-buy. Some old lines carry no Shopify size (title "… - 45 1/3"): fall back to
 * the size the first StockX buy used, then to the size at the end of the SKU ("IE7165-45 1/3").
 */
export function rebuySizeEU(m: { shopifySizeEU?: string | null; stockxSizeEU?: string | null; shopifySku?: string | null }): string {
  const own = cleanSize(m.shopifySizeEU);
  if (own) return own;
  const stx = cleanSize(m.stockxSizeEU);
  if (/^\d/.test(stx)) return stx;
  const tail = /-(\d{2}(?:[.,]5| [12]\/3)?)$/.exec(String(m.shopifySku ?? "").trim());
  return tail ? tail[1].replace(",", ".") : "";
}

export async function buildCancelRebuyJobs(opts: {
  sinceDays?: number;
  log?: (msg: string) => void;
}): Promise<ShopifyJob[]> {
  const log = opts.log ?? (() => undefined);
  const windowDays = opts.sinceDays ?? REBUY_WINDOW_DAYS;
  const now = Date.now();
  const lookback = new Date(now - windowDays * 2 * 86_400_000);
  const cancelSince = new Date(now - windowDays * 86_400_000);
  const recentAlerts = await prisma.stockxOrderAlert.findMany({
    where: {
      scope: "shopify",
      alertType: { in: ["CANCELLED", "REFUNDED"] },
      sentAt: { gte: cancelSince },
    },
    select: { refKey: true, sentAt: true },
  });
  const cancelAtById = new Map<string, number>();
  const extraIds: string[] = [];
  for (const a of recentAlerts) {
    if (!MATCH_UUID.test(a.refKey)) continue;
    extraIds.push(a.refKey);
    const ts = a.sentAt.getTime();
    const prev = cancelAtById.get(a.refKey);
    if (prev == null || ts < prev) cancelAtById.set(a.refKey, ts);
  }
  const cancelledWhere = {
    OR: [
      { stockxStatus: { contains: "CANCEL", mode: "insensitive" as const } },
      { stockxStatus: { contains: "REFUND", mode: "insensitive" as const } },
    ],
    stockxOrderNumber: { not: "" },
    NOT: { stockxOrderNumber: { startsWith: "pp:" } },
  };
  const select = {
    id: true,
    shopifyOrderName: true,
    shopifyLineItemId: true,
    shopifyProductTitle: true,
    shopifySku: true,
    shopifySizeEU: true,
    stockxSizeEU: true,
    shopifyCreatedAt: true,
    shopifyTotalPrice: true,
    stockxStatus: true,
    stockxOrderNumber: true,
  };
  const [byAge, byAlert] = await Promise.all([
    prisma.orderMatch.findMany({
      where: { ...cancelledWhere, shopifyCreatedAt: { gte: lookback } },
      select,
      orderBy: { shopifyCreatedAt: "asc" },
    }),
    extraIds.length
      ? prisma.orderMatch.findMany({ where: { ...cancelledWhere, id: { in: extraIds } }, select })
      : Promise.resolve([]),
  ]);
  const savCancelled = await loadSavCancelledLines([...byAge, ...byAlert].map((m) => m.shopifyOrderName));
  const seen = new Set<string>();
  const matches = [...byAge, ...byAlert].filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  const out: ShopifyJob[] = [];
  const ready: typeof matches = [];
  for (const m of matches) {
    if (lineCancelledBySav(savCancelled, m.shopifyLineItemId)) {
      log(`rebuy skip ${m.shopifyOrderName}: cancelled_by_sav`);
      continue;
    }
    const window = rebuyWindowAllows({
      orderCreatedAt: m.shopifyCreatedAt ? m.shopifyCreatedAt.getTime() : null,
      cancelledAt: cancelAtById.get(m.id) ?? null,
      now,
      windowDays,
    });
    const rebuySkip = (reason: string, detail: string | null) =>
      recordVerdict({
        channel: "shopify",
        orderRef: m.shopifyOrderName,
        lineKey: rebuyJobKey(jobKey("shopify", { lineItemId: m.shopifyLineItemId, orderRef: m.shopifyOrderName }), m.id, m.stockxOrderNumber),
        status: "needs_review",
        reason: `rebuy_${reason}`,
        detail,
        title: m.shopifyProductTitle ?? null,
        sellChf: Number(m.shopifyTotalPrice) || null,
        stockxOrderNumber: m.stockxOrderNumber ?? null,
        source: "rebuy_sweep",
      });
    if (!window.ok) {
      log(`rebuy skip ${m.shopifyOrderName}: ${window.reason}`);
      await rebuySkip("window", window.reason);
      continue;
    }
    const order = await prisma.shopifyOrder.findFirst({
      where: { orderName: { in: [m.shopifyOrderName, normName(m.shopifyOrderName)] } },
      select: { cancelledAt: true, netSalesChf: true, totalSalesChf: true, financialStatus: true, refundedAmountChf: true },
    });
    if (!order) {
      log(`rebuy skip ${m.shopifyOrderName}: no_shopify_order`);
      continue;
    }
    if (order.cancelledAt || !orderIsBuyable(order)) {
      log(`rebuy skip ${m.shopifyOrderName}: shopify_not_buyable`);
      continue;
    }
    const sku = m.shopifySku ?? "";
    const sizeEU = rebuySizeEU(m);
    if (!sku || !sizeEU) {
      log(`rebuy skip ${m.shopifyOrderName}: no_sku_or_size`);
      await rebuySkip("no_sku_or_size", sku || null);
      continue;
    }
    const slug = await urlKeyForSku(sku, m.shopifyProductTitle);
    if (!slug) {
      log(`rebuy skip ${m.shopifyOrderName}: no_slug ${sku}`);
      await rebuySkip("no_slug", sku);
      continue;
    }
    const kindConflict = slugKindConflict(m.shopifyProductTitle, slug);
    if (kindConflict) {
      log(`rebuy skip ${m.shopifyOrderName}: slug_mismatch ${kindConflict}`);
      await rebuySkip("slug_mismatch", kindConflict);
      continue;
    }
    ready.push(m);
  }
  let fulfilled = new Map<string, string | null>();
  try {
    fulfilled = await fulfillmentByLineId(ready.map((m) => m.shopifyLineItemId));
  } catch (e: any) {
    log(`rebuy fulfillment unknown ${e?.message || e}`);
  }
  const { precheckStockxBuyability } = await import("@/lib/stockxAutoCheckout/precheckAvailability");
  for (const m of ready) {
    const sku = m.shopifySku ?? "";
    const sizeEU = rebuySizeEU(m);
    const slug = await urlKeyForSku(sku, m.shopifyProductTitle);
    if (!slug) continue;
    const lineStatus = fulfilled.get(m.shopifyLineItemId) ?? fulfilled.get(m.shopifyLineItemId.replace(/\D/g, ""));
    if (lineIsFulfilled(lineStatus)) {
      log(`rebuy skip ${m.shopifyOrderName}: shopify_fulfilled`);
      // The console must know this cancelled buy is closed (line already shipped), not pending.
      await recordVerdict({
        channel: "shopify",
        orderRef: m.shopifyOrderName,
        lineKey: rebuyJobKey(jobKey("shopify", { lineItemId: m.shopifyLineItemId, orderRef: m.shopifyOrderName }), m.id, m.stockxOrderNumber),
        status: "done",
        reason: "rebuy_fulfilled",
        detail: lineStatus ?? null,
        title: m.shopifyProductTitle ?? null,
        stockxOrderNumber: m.stockxOrderNumber ?? null,
        source: "rebuy_sweep",
      });
      continue;
    }
    let precheck: string | null = null;
    try {
      // A rebuy may lose up to MAX_LOSS_PCT (10 %) of the sale, like the checkout's own cap (Théo, 2026-12-19);
      // the precheck's default floor (+5 % margin) refused rebuys the checkout would have made.
      const p = await precheckStockxBuyability({
        line: { sku, sizeEU, title: m.shopifyProductTitle, saleChf: Number(m.shopifyTotalPrice) || null },
        desiredLane: "STANDARD",
        marginFloorPct: -MAX_LOSS_PCT,
      });
      precheck = p.status;
    } catch (e: any) {
      log(`rebuy precheck fail ${m.shopifyOrderName}: ${e?.message || e}`);
    }
    const verdict = shouldRebuyCancelled({
      stockxStatus: m.stockxStatus,
      shopifyCancelled: false,
      precheckStatus: precheck,
      alreadyRebought: false,
    });
    if (!verdict.rebuy) {
      log(`rebuy skip ${m.shopifyOrderName}: ${verdict.reason}`);
      await recordVerdict({
        channel: "shopify",
        orderRef: m.shopifyOrderName,
        lineKey: rebuyJobKey(jobKey("shopify", { lineItemId: m.shopifyLineItemId, orderRef: m.shopifyOrderName }), m.id, m.stockxOrderNumber),
        status: precheck === "too_expensive" ? "too_expensive" : precheck === "oos_no_ask" ? "no_sellers" : "needs_review",
        reason: `rebuy_${verdict.reason}`,
        detail: precheck,
        title: m.shopifyProductTitle ?? null,
        sellChf: Number(m.shopifyTotalPrice) || null,
        stockxOrderNumber: m.stockxOrderNumber ?? null,
        source: "rebuy_sweep",
      });
      continue;
    }
    out.push({
      key: rebuyJobKey(jobKey("shopify", { lineItemId: m.shopifyLineItemId, orderRef: m.shopifyOrderName }), m.id, m.stockxOrderNumber),
      source: "shopify",
      orderName: normName(m.shopifyOrderName),
      orderRef: normName(m.shopifyOrderName),
      lineItemId: m.shopifyLineItemId,
      title: m.shopifyProductTitle,
      sku,
      slug,
      sizeEU,
      express: false,
      createdAt: (m.shopifyCreatedAt ?? new Date()).getTime(),
      saleChf: Number(m.shopifyTotalPrice) || null,
      rebuyOfCancelled: true,
    });
  }
  return out;
}
