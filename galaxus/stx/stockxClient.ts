import { redactSecrets } from "@/lib/stockxBuyer/redact";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_QUERY,
  STOCKX_GET_BUY_ORDER_OPERATION_NAME,
  STOCKX_PERSISTED_OPERATION_NAME,
  buildStockxGetBuyOrderVariables,
} from "@/app/lib/constants";
import {
  DEFAULT_STOCKX_PERSISTED_HASHES_FILE,
  readStockxPersistedHashes,
  resolveStockxPersistedHash,
  type StockxPersistedHashes,
} from "@/app/lib/stockxPersistedHashes";
import { extractAwbFromTrackingUrl } from "@/app/lib/stockxTracking";
import { paidAmountFromList } from "@/galaxus/stx/paidAmount";
import { nextScraperProxyUrl, scraperProxyPool } from "@/app/lib/scraperProxy";
import {
  GALAXUS_STOCKX_PERSISTED_HASHES_FILE,
  GALAXUS_STOCKX_SESSION_FILE,
  GALAXUS_STOCKX_SESSION_META_FILE,
} from "@/lib/stockxGalaxusAuth";

const execFileAsync = promisify(execFile);

export type StockxBuyingNode = {
  chainId: string | null;
  orderId: string | null;
  orderNumber: string | null;
  // Keeping these fields loose because StockX query returns a lot of nested data and we
  // want to log/return the full node for debugging and history export.
  purchaseDate?: string | null;
  creationDate?: string | null;
  amount?: number | null;
  currencyCode?: string | null;
  state?: {
    statusKey?: string | null;
    statusTitle?: string | null;
    changedAt?: string | null;
    updatedAt?: string | null;
  } | null;
  localizedSizeTitle?: string | null;
  localizedSizeType?: string | null;
  productVariant?: any | null;
  estimatedDeliveryDateRange?: {
    estimatedDeliveryDate?: string | null;
    latestEstimatedDeliveryDate?: string | null;
  } | null;
  checkoutType?: string | null;
};

/**
 * When GET_BUY_ORDER fails (WAF/403) but Buying list hit succeeded, synthesize the
 * same shape `applyStockxDetailsToDecathlonMatchFields` / auto-link expect.
 * The list gives the bare ask for recent buys: the fees are added (`payment.estimatedFromAsk`).
 */
export function synthesizeBuyOrderDetailsFromListNode(listNode: StockxBuyingNode): {
  order: any;
  awb: string | null;
  etaMin: Date | null;
  etaMax: Date | null;
} {
  const etaMinRaw = listNode.estimatedDeliveryDateRange?.estimatedDeliveryDate ?? null;
  const etaMaxRaw = listNode.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate ?? null;
  const paid = paidAmountFromList(listNode.amount, listNode.currencyCode);
  const amount = paid?.amount ?? null;
  const currency =
    typeof listNode.currencyCode === "string" && listNode.currencyCode.trim()
      ? listNode.currencyCode.trim()
      : null;
  const status =
    listNode.state?.statusKey != null
      ? String(listNode.state.statusKey)
      : listNode.state?.statusTitle != null
        ? String(listNode.state.statusTitle)
        : null;
  return {
    order: {
      id: listNode.orderId,
      chainId: listNode.chainId,
      orderNumber: listNode.orderNumber,
      created: listNode.purchaseDate ?? listNode.creationDate ?? null,
      status,
      checkoutType: listNode.checkoutType ?? null,
      estimatedDeliveryDateRange: listNode.estimatedDeliveryDateRange ?? null,
      product: {
        variant: listNode.productVariant ?? null,
        localizedSize: listNode.localizedSizeTitle
          ? { title: listNode.localizedSizeTitle }
          : null,
      },
      payment:
        amount != null
          ? {
              settledAmount: { value: String(amount), currency },
              ...(paid?.source === "estimated" ? { estimatedFromAsk: true } : {}),
            }
          : null,
      shipping: { shipment: { trackingUrl: null } },
    },
    awb: null,
    etaMin: etaMinRaw ? new Date(etaMinRaw) : null,
    etaMax: etaMaxRaw ? new Date(etaMaxRaw) : null,
  };
}

type StockxBuyOrder = {
  id?: string | null;
  chainId?: string | null;
  orderNumber?: string | null;
  checkoutType?: string | null;
  estimatedDeliveryDateRange?: {
    estimatedDeliveryDate?: string | null;
    latestEstimatedDeliveryDate?: string | null;
  } | null;
  shipping?: {
    shipment?: {
      trackingUrl?: string | null;
    } | null;
  } | null;
  product?: {
    variant?: {
      id?: string | null;
    } | null;
  } | null;
};

const STOCKX_GATEWAY_URL = "https://gateway.stockx.com/api/graphql";
const STOCKX_WEB_URL = "https://stockx.com/api/graphql";
const STOCKX_PRO_URL = "https://pro.stockx.com/api/graphql";
const STOCKX_FALLBACK_SESSION_META_FILE = path.join(process.cwd(), ".data", "stockx-session-meta.json");
const STOCKX_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";
const STOCKX_RATE_LIMIT_GAP_MS = Number(process.env.STOCKX_RATE_LIMIT_GAP_MS ?? "180");
const STOCKX_PAGE_GAP_MS = Number(process.env.STOCKX_PAGE_GAP_MS ?? "280");
const STOCKX_RETRY_429 = !["0", "false", "no", "off"].includes(
  String(process.env.STOCKX_RETRY_429 ?? "1").trim().toLowerCase()
);
/** always (default — scraper LemonProxy pool) | on_429 | off */
const STOCKX_PROXY_MODE = String(process.env.STOCKX_PROXY_MODE ?? "always")
  .trim()
  .toLowerCase();
let stockxQueue = Promise.resolve();
let stockxLastCallAt = 0;

type StockxSessionMeta = {
  deviceId?: string | null;
  sessionId?: string | null;
  cookieHeader?: string | null;
};

type StockxAuthCandidate = {
  token: string;
  includeCookie: boolean;
};

function readCookieValue(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader || !name) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    if (key !== name) continue;
    const value = trimmed.slice(eqIndex + 1).trim();
    return value || null;
  }
  return null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const payloadPart = String(token || "").split(".")[1] || "";
    if (!payloadPart) return null;
    const normalized = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const json = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractTokenAccountFingerprint(token: string): string | null {
  const cleaned = String(token || "").trim().replace(/^bearer\s+/i, "");
  if (!cleaned) return null;
  const payload = decodeJwtPayload(cleaned);
  if (!payload) return null;
  const customerUuidRaw = payload["https://stockx.com/customer_uuid"];
  const customerUuid =
    typeof customerUuidRaw === "string" && customerUuidRaw.trim()
      ? customerUuidRaw.trim().toLowerCase()
      : "";
  if (customerUuid) return `customer_uuid:${customerUuid}`;
  const subRaw = payload.sub;
  const sub = typeof subRaw === "string" && subRaw.trim() ? subRaw.trim().toLowerCase() : "";
  if (sub) return `sub:${sub}`;
  return null;
}

function isSameTokenAccount(a: string, b: string): boolean {
  const af = extractTokenAccountFingerprint(a);
  const bf = extractTokenAccountFingerprint(b);
  if (!af || !bf) return false;
  return af === bf;
}

function isExpiredJwtToken(token: string, skewSeconds = 45): boolean {
  const cleaned = String(token || "").trim().replace(/^bearer\s+/i, "");
  const looksLikeJwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cleaned);
  if (!looksLikeJwt) return false;
  const payload = decodeJwtPayload(cleaned);
  const exp = typeof payload?.exp === "number" ? payload.exp : null;
  if (!exp) return false;
  const now = Math.floor(Date.now() / 1000);
  return exp <= now + skewSeconds;
}

function stockxNonJsonErrorDetail(res: Response, raw: string, operationName: string): string {
  const ct = (res.headers.get("content-type") ?? "").trim() || "none";
  const trimmed = raw.trim();
  const oneLine = trimmed.replace(/\s+/g, " ");
  const snippet = oneLine.length > 220 ? `${oneLine.slice(0, 220)}…` : oneLine;
  const authHint =
    res.status === 401 || res.status === 403
      ? " Token may be expired — run StockX login / save token for Galaxus."
      : "";
  const rateHint =
    res.status === 429 || res.status === 503
      ? " (StockX rate limit — client retries with backoff; not a CORS issue.)"
      : "";
  if (!trimmed) {
    return `empty body; content-type=${ct}; op=${operationName}.${authHint}${rateHint}`;
  }
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    return `HTML response (login/WAF/captcha), not GraphQL JSON; content-type=${ct}; op=${operationName}.${authHint}${rateHint}`;
  }
  return `content-type=${ct}; op=${operationName}; body≈ ${snippet || "(whitespace only)"}${authHint}${rateHint}`;
}

async function readStockxSessionMetaFromPlaywrightSession(
  sessionFile: string
): Promise<StockxSessionMeta | null> {
  try {
    const raw = await fs.readFile(sessionFile, "utf8");
    const parsed = JSON.parse(raw) as {
      cookies?: Array<{ name?: string; value?: string; domain?: string }>;
    };
    const cookies = Array.isArray(parsed?.cookies) ? parsed.cookies : [];
    const stockxCookies = cookies.filter((cookie) =>
      String(cookie?.domain ?? "").includes("stockx.com")
    );
    if (stockxCookies.length === 0) return null;
    const cookieHeader = stockxCookies
      .map((cookie) => `${String(cookie.name ?? "").trim()}=${String(cookie.value ?? "").trim()}`)
      .filter((part) => part !== "=" && !part.startsWith("="))
      .join("; ");
    if (!cookieHeader) return null;
    const deviceId =
      stockxCookies.find((cookie) => cookie.name === "stockx_device_id")?.value ?? null;
    const sessionId =
      stockxCookies.find((cookie) => cookie.name === "stockx_session_id")?.value ?? null;
    return { deviceId, sessionId, cookieHeader };
  } catch {
    return null;
  }
}

async function readStockxSessionMeta(): Promise<StockxSessionMeta | null> {
  const filesToTry = [GALAXUS_STOCKX_SESSION_META_FILE, STOCKX_FALLBACK_SESSION_META_FILE];
  for (const filePath of filesToTry) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as StockxSessionMeta;
      const hasUsefulData =
        Boolean(parsed?.deviceId && String(parsed.deviceId).trim()) ||
        Boolean(parsed?.sessionId && String(parsed.sessionId).trim()) ||
        Boolean(parsed?.cookieHeader && String(parsed.cookieHeader).trim());
      if (parsed && hasUsefulData) return parsed;
    } catch {
      // try next file
    }
  }
  const sessionFallbacks = [GALAXUS_STOCKX_SESSION_FILE, path.join(process.cwd(), ".data", "stockx-session.json")];
  for (const sessionFile of sessionFallbacks) {
    const fromSession = await readStockxSessionMetaFromPlaywrightSession(sessionFile);
    if (fromSession) return fromSession;
  }
  return null;
}

async function readStockxPersistedHashesForSync(): Promise<StockxPersistedHashes> {
  const [fallbackHashes, galaxusHashes] = await Promise.all([
    readStockxPersistedHashes(DEFAULT_STOCKX_PERSISTED_HASHES_FILE),
    readStockxPersistedHashes(GALAXUS_STOCKX_PERSISTED_HASHES_FILE),
  ]);
  return { ...fallbackHashes, ...galaxusHashes };
}

async function resolvePersistedHashForSync(operationName: string): Promise<string | null> {
  const hashes = await readStockxPersistedHashesForSync();
  return resolveStockxPersistedHash(operationName, hashes);
}

export function normalizeOrderNumberKey(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/^#+/, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/** Loose match for manual lookup (user may paste partial order #). */
export function buyOrderNumbersMatch(stored: string | null | undefined, search: string | null | undefined): boolean {
  const a = normalizeOrderNumberKey(String(stored ?? ""));
  const b = normalizeOrderNumberKey(String(search ?? ""));
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * Pure: an answer without viewer.buying (PersistedQueryNotFound once StockX renames the query, a logged-out
 * viewer…) means the list could not be read. Throw, so callers keep "unreadable" apart from "no order".
 */
export function assertBuyingListReadable(response: unknown, operationName: string): void {
  const r = response as {
    data?: { viewer?: { buying?: unknown } | null } | null;
    errors?: Array<{ message?: unknown }>;
  } | null;
  if (r?.data?.viewer?.buying) return;
  const msgs = Array.isArray(r?.errors) ? r.errors.map((e) => String(e?.message ?? "")).filter(Boolean) : [];
  if (!msgs.length && r?.data?.viewer) return;
  throw new Error(`StockX ${operationName}: buying list unreadable (${msgs.join("; ") || "no viewer"})`);
}

export async function fetchRecentStockxBuyingOrders(
  token: string,
  options?: {
    first?: number;
    maxPages?: number;
    state?: string | null;
    query?: string | null;
    /** Stop requesting further pages once true (e.g. all needed variants seen). */
    shouldStop?: (nodes: StockxBuyingNode[]) => boolean;
  }
): Promise<StockxBuyingNode[]> {
  const first = Math.max(1, Math.min(options?.first ?? 100, 100));
  const maxPages = Math.max(1, options?.maxPages ?? 4);
  const out: StockxBuyingNode[] = [];
  const seen = new Set<string>();
  let after = "";
  let lastCursor = "";
  /** `undefined` → PENDING; explicit `null` = any buying state (used when searching by order #). */
  const stateForQuery = options?.state === undefined ? "PENDING" : options.state;
  const queryFilter =
    typeof options?.query === "string" && options.query.trim().length > 0
      ? options.query.trim()
      : null;
  const buyingPersistedHash = await resolvePersistedHashForSync(STOCKX_PERSISTED_OPERATION_NAME);
  if (!buyingPersistedHash) {
    throw new Error("Missing persisted hash for FetchCurrentBids");
  }
  const buyingReferer =
    stateForQuery === "HISTORICAL"
      ? "https://stockx.com/buying/history"
      : "https://stockx.com/buying/orders";

  for (let page = 0; page < maxPages; page += 1) {
    if (page > 0 && Number.isFinite(STOCKX_PAGE_GAP_MS) && STOCKX_PAGE_GAP_MS > 0) {
      await sleepMs(STOCKX_PAGE_GAP_MS);
    }
    const variables: Record<string, unknown> = {
      first,
      after,
      // Keep explicit null (= any state). Do not coalesce null → PENDING.
      state: stateForQuery === undefined ? "PENDING" : stateForQuery,
      sort: "MATCHED_AT",
      order: "DESC",
      currencyCode: "CHF",
      market: "CH",
      country: "CH",
    };
    if (queryFilter) variables.query = queryFilter;
    const response = await callStockx<any>(
      token,
      STOCKX_PERSISTED_OPERATION_NAME,
      "",
      variables,
      {
        url: STOCKX_GATEWAY_URL,
        includeQuery: false,
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: buyingPersistedHash,
          },
        },
        headers: {
          origin: "https://stockx.com",
          referer: buyingReferer,
          "x-operation-name": STOCKX_PERSISTED_OPERATION_NAME,
          "selected-country": "CH",
          "apollographql-client-name": "Iron",
          "apollographql-client-version": "2026.04.19.00",
          "app-platform": "Iron",
          "app-version": "2026.04.19.00",
        },
      }
    );
    const buying = response?.data?.viewer?.buying;
    // An error answer is an unreadable list, never "no orders": a buyer that reads it as empty rebuys pairs it already paid.
    assertBuyingListReadable(response, STOCKX_PERSISTED_OPERATION_NAME);
    const edges = Array.isArray(buying?.edges) ? buying.edges : [];
    for (const edge of edges) {
      const node = edge?.node;
      if (!node) continue;
      const chainKey = String(node.chainId ?? "").trim();
      const orderKey = String(node.orderId ?? "").trim();
      const numberKey = String(node.orderNumber ?? "").trim().toUpperCase();
      const key = `${chainKey}::${orderKey}::${numberKey}`;
      if ((chainKey || orderKey || numberKey) && seen.has(key)) continue;
      if (chainKey || orderKey || numberKey) seen.add(key);
      // Keep the full node payload (but ensure expected root keys exist).
      out.push({
        ...node,
        chainId: node.chainId ?? null,
        orderId: node.orderId ?? null,
        orderNumber: node.orderNumber ?? null,
      });
    }
    if (typeof options?.shouldStop === "function" && options.shouldStop(out)) {
      break;
    }
    const pageInfo = buying?.pageInfo;
    const hasNext = Boolean(pageInfo?.hasNextPage);
    const nextCursor = typeof pageInfo?.endCursor === "string" ? pageInfo.endCursor : "";
    if (!hasNext || !nextCursor || nextCursor === after || nextCursor === lastCursor) break;
    lastCursor = after;
    after = nextCursor;
  }

  return out;
}

/**
 * Find a buying list node by human-readable order number (search + scan).
 * Tries all states + common closed states with query, then recent PENDING pages.
 * Manual link is identity-only — product mismatch is allowed.
 */
export async function findBuyOrderListNodeByOrderNumber(
  token: string,
  orderNumber: string
): Promise<StockxBuyingNode | null> {
  const needle = String(orderNumber ?? "")
    .trim()
    .replace(/^#+/, "")
    .trim();
  if (!needle) return null;

  const key = (n: StockxBuyingNode) => `${String(n.chainId ?? "")}::${String(n.orderId ?? "")}`;
  const seen = new Set<string>();
  const merged: StockxBuyingNode[] = [];

  const addBatch = (batch: StockxBuyingNode[]) => {
    for (const n of batch) {
      const k = key(n);
      if (!n.orderId || seen.has(k)) continue;
      seen.add(k);
      merged.push(n);
    }
  };

  const findHit = () => merged.find((n) => buyOrderNumbersMatch(n.orderNumber, needle)) ?? null;

  // Any state + query (Pro Buying) — includes completed / shipped / authenticated.
  addBatch(
    await fetchRecentStockxBuyingOrders(token, {
      first: 100,
      maxPages: 12,
      state: null,
      query: needle,
    })
  );
  let hit = findHit();
  if (hit) return hit;

  // StockX has two lists only: HISTORICAL (delivered, cancelled, refunded: left out of `state: null`) and PENDING.
  // Any other state name is refused by their API and made the whole lookup unreadable.
  for (const state of ["HISTORICAL", "PENDING"] as const) {
    addBatch(await fetchRecentStockxBuyingOrders(token, { first: 100, maxPages: 4, state, query: needle }));
    hit = findHit();
    if (hit) return hit;
  }

  // The search by number can miss a closed purchase: read the lists themselves, as far back as the sync does.
  for (const [state, maxPages] of [["PENDING", 8], ["HISTORICAL", 30]] as const) {
    addBatch(
      await fetchRecentStockxBuyingOrders(token, {
        first: 100,
        maxPages,
        state,
        shouldStop: (nodes) => nodes.some((n) => buyOrderNumbersMatch(n.orderNumber, needle)),
      })
    );
    hit = findHit();
    if (hit) return hit;
  }
  return null;
}

async function fetchStockxBuyOrderPersisted(
  token: string,
  params: { chainId: string; orderId?: string | null }
): Promise<any> {
  const buyOrderHash = await resolvePersistedHashForSync(STOCKX_GET_BUY_ORDER_OPERATION_NAME);
  if (!buyOrderHash) {
    throw new Error("Missing persisted hash for GET_BUY_ORDER");
  }
  const variables = buildStockxGetBuyOrderVariables({
    chainId: params.chainId,
    orderId: params.orderId,
  });
  return callStockx<any>(
    token,
    STOCKX_GET_BUY_ORDER_OPERATION_NAME,
    "",
    variables,
    {
      url: STOCKX_GATEWAY_URL,
      includeQuery: false,
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: buyOrderHash,
        },
      },
      headers: {
        origin: "https://stockx.com",
        referer: "https://stockx.com/buying/orders",
        "x-operation-name": STOCKX_GET_BUY_ORDER_OPERATION_NAME,
        "selected-country": "CH",
        "apollographql-client-name": "Iron",
        "apollographql-client-version": "2026.04.19.00",
        "app-platform": "Iron",
        "app-version": "2026.04.19.00",
      },
    }
  );
}

function shouldFallbackToLegacyOrderFetch(
  order: any,
  params: { orderId?: string | null }
): boolean {
  if (!order) return true;
  const wanted = String(params.orderId ?? "").trim();
  if (!wanted) return false;
  const got = String(order?.id ?? "").trim();
  return Boolean(got && got !== wanted);
}

export async function fetchStockxBuyOrderDetails(
  token: string,
  params: { chainId: string; orderId: string }
): Promise<{
  order: StockxBuyOrder | null;
  awb: string | null;
  etaMin: Date | null;
  etaMax: Date | null;
}> {
  const chainId = String(params.chainId ?? "").trim();
  const orderId = String(params.orderId ?? "").trim();
  let response: any = null;
  try {
    response = await fetchStockxBuyOrderPersisted(token, { chainId, orderId });
  } catch {
    response = null;
  }
  let order = (response?.data?.viewer?.order ?? null) as StockxBuyOrder | null;
  if (shouldFallbackToLegacyOrderFetch(order, { orderId })) {
    response = await callStockx<any>(token, "GET_BUY_ORDER", GET_BUY_ORDER_QUERY, {
      ...buildStockxGetBuyOrderVariables({ chainId, orderId }),
    }, { url: "https://stockx.com/api/p/e" });
    order = (response?.data?.viewer?.order ?? null) as StockxBuyOrder | null;
  }
  const trackingUrl = order?.shipping?.shipment?.trackingUrl ?? null;
  const etaMinRaw = order?.estimatedDeliveryDateRange?.estimatedDeliveryDate ?? null;
  const etaMaxRaw = order?.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate ?? null;
  return {
    order,
    awb: extractAwbFromTrackingUrl(trackingUrl),
    etaMin: etaMinRaw ? new Date(etaMinRaw) : null,
    etaMax: etaMaxRaw ? new Date(etaMaxRaw) : null,
  };
}

export async function fetchStockxBuyOrderDetailsFull(
  token: string,
  params: { chainId: string; orderId: string }
): Promise<{
  order: any | null;
  awb: string | null;
  etaMin: Date | null;
  etaMax: Date | null;
}> {
  const extractAwbLoose = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    const normalize = (value: string): string | null => {
      const trimmed = value.trim();
      if (!trimmed) return null;
      const first = trimmed.split(/[,\s|;]+/)[0] || "";
      const cleaned = first.replace(/[^A-Z0-9]/gi, "").toUpperCase();
      if (!cleaned) return null;
      if (/^1Z[0-9A-Z]{16}$/.test(cleaned)) return cleaned;
      if (/^\d{13,}$/.test(cleaned)) return cleaned.slice(-12);
      if (/^[A-Z0-9]{8,}$/.test(cleaned)) return cleaned;
      return null;
    };
    // Try URL-based extraction first.
    const urlAwb = extractAwbFromTrackingUrl(raw);
    if (urlAwb) return urlAwb;
    // Fallback: raw strings like "DPD\n123456789" or "tracking: 1Z...."
    const tokens = raw.split(/[\s\r\n]+/).filter(Boolean);
    for (const token of tokens) {
      const hit = normalize(token);
      if (hit) return hit;
    }
    return null;
  };

  const chainId = String(params.chainId ?? "").trim();
  const orderId = String(params.orderId ?? "").trim();
  let response: any = null;
  try {
    response = await fetchStockxBuyOrderPersisted(token, { chainId, orderId });
  } catch {
    response = null;
  }
  let order = (response?.data?.viewer?.order ?? null) as any | null;
  const needsLegacyDetailShape = shouldFallbackToLegacyOrderFetch(order, { orderId });
  if (needsLegacyDetailShape) {
    response = await callStockx<any>(token, "GET_BUY_ORDER", GET_BUY_ORDER_FULL_QUERY, {
      ...buildStockxGetBuyOrderVariables({ chainId, orderId }),
    }, { url: "https://stockx.com/api/p/e" });
    order = (response?.data?.viewer?.order ?? null) as any | null;
  }
  const trackingUrl = order?.shipping?.shipment?.trackingUrl ?? null;
  const returnTrackingUrl = order?.shipping?.returnShipment?.trackingUrl ?? null;
  const tradeInvoiceUrl =
    order?.tradeInvoice?.transactions?.[0]?.locationUrl ??
    order?.tradeInvoice?.transactions?.[0]?.locationURL ??
    null;
  const etaMinRaw = order?.estimatedDeliveryDateRange?.estimatedDeliveryDate ?? null;
  const etaMaxRaw = order?.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate ?? null;
  return {
    order,
    awb:
      extractAwbLoose(trackingUrl) ||
      extractAwbLoose(returnTrackingUrl) ||
      extractAwbLoose(tradeInvoiceUrl),
    etaMin: etaMinRaw ? new Date(etaMinRaw) : null,
    etaMax: etaMaxRaw ? new Date(etaMaxRaw) : null,
  };
}

export function extractStockxVariantId(
  listNode: StockxBuyingNode | null | undefined,
  buyOrder: StockxBuyOrder | null | undefined
): string | null {
  const fromList = listNode?.productVariant?.id ?? null;
  const fromDetails = buyOrder?.product?.variant?.id ?? null;
  const candidate = fromList ?? fromDetails;
  if (typeof candidate !== "string") return null;
  const normalized = candidate.trim();
  return normalized.length > 0 ? normalized : null;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Dead sticky / CONNECT 400 is a transport miss, not a StockX verdict. */
function isProxyTransportError(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message || err || "");
  return /CONNECT tunnel failed|curl: \((?:6|7|18|28|35|52|55|56|97)\)|Proxy CONNECT|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
    msg
  );
}

function stockxProxyEnabled(): boolean {
  if (STOCKX_PROXY_MODE === "off" || STOCKX_PROXY_MODE === "0" || STOCKX_PROXY_MODE === "false") {
    return false;
  }
  return scraperProxyPool().length > 0 || Boolean(nextScraperProxyUrl("STOCKX"));
}

type StockxHttpResult = { status: number; raw: string; headers: Headers };

async function stockxPostDirect(
  url: string,
  headers: Record<string, string>,
  body: string
): Promise<StockxHttpResult> {
  const res = await fetch(url, { method: "POST", headers, body });
  const raw = await res.text();
  return { status: res.status, raw, headers: res.headers };
}

/** POST GraphQL via residential proxy (curl). Rotates pool per call. */
async function stockxPostViaProxy(
  url: string,
  headers: Record<string, string>,
  body: string
): Promise<StockxHttpResult> {
  const proxy = nextScraperProxyUrl("STOCKX") || nextScraperProxyUrl();
  if (!proxy) {
    throw new Error("StockX proxy requested but SCRAPER_PROXY* pool is empty");
  }
  const args = [
    "-sS",
    "--compressed",
    "--max-time",
    "45",
    "-X",
    "POST",
    "--proxy",
    proxy,
    "-w",
    "\n__STOCKX_CURL_HTTP__:%{http_code}",
  ];
  for (const [k, v] of Object.entries(headers)) {
    if (!v) continue;
    args.push("-H", `${k}: ${v}`);
  }
  args.push("--data-binary", body, url);
  const { stdout } = await execFileAsync("curl", args, {
    maxBuffer: 25 * 1024 * 1024,
    encoding: "utf8",
  });
  const marker = "\n__STOCKX_CURL_HTTP__:";
  const idx = stdout.lastIndexOf(marker);
  const raw = idx >= 0 ? stdout.slice(0, idx) : stdout;
  const status = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 0;
  return { status: Number.isFinite(status) ? status : 0, raw, headers: new Headers() };
}

async function withStockxRateLimit<T>(fn: () => Promise<T>): Promise<T> {
  if (!Number.isFinite(STOCKX_RATE_LIMIT_GAP_MS) || STOCKX_RATE_LIMIT_GAP_MS <= 0) {
    return fn();
  }
  const run = stockxQueue.then(async () => {
    const now = Date.now();
    const gap = STOCKX_RATE_LIMIT_GAP_MS - (now - stockxLastCallAt);
    if (gap > 0) {
      await sleepMs(gap);
    }
    stockxLastCallAt = Date.now();
    return fn();
  });
  stockxQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function retryAfterMsFromResponse(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(n * 1000, 120_000);
}

function isTransientStockxStatus(status: number): boolean {
  if (status === 502 || status === 503) return true;
  if (status === 429) return STOCKX_RETRY_429;
  return false;
}

// Full detail query used for “A+B” enrichment exports and debugging.
const GET_BUY_ORDER_FULL_QUERY = `
  query GET_BUY_ORDER(
    $chainId: String
    $orderId: String
    $country: String
    $market: String
    $isShipByDateEnabled: Boolean!
    $isDFSUpdatesEnabled: Boolean!
  ) {
    viewer {
      order(chainId: $chainId, orderId: $orderId) {
        ... on BuyOrder {
          id
          chainId
          orderNumber
          created
          sourceType
          guestOrderTransferMessage
          estimatedDeliveryDateRange {
            estimatedDeliveryDate
            latestEstimatedDeliveryDate
            estimatedDeliveryStatus
          }
          tradeInvoice @include(if: $isDFSUpdatesEnabled) {
            transactions {
              id
              locationUrl
            }
          }
          deliveredDate
          actionCode
          referenceType
          sellerShipByDateRange @include(if: $isShipByDateEnabled) {
            start
            end
            actual
          }
          status
          currentStatus {
            key
            completionStatus
          }
          user {
            shippingAddress {
              address1
              address2
              city
              region
              country
              zipCode
            }
          }
          product {
            localizedSize {
              title
            }
            variant {
              id
              traits {
                size
                sizeDescriptor
              }
              sizeChart {
                baseSize
                baseType
                displayOptions {
                  size
                  type
                }
              }
              market(currencyCode: USD) {
                state(country: $country, market: $market) {
                  lowestAsk { amount }
                  highestBid { amount }
                }
              }
              product {
                id
                title
                primaryTitle
                secondaryTitle
                listingType
                sizeDescriptor
                productCategory
                urlKey
                defaultSizeConversion { name type }
                media { thumbUrl smallImageUrl imageUrl }
                brand
                primaryCategory
                browseVerticals
                contentGroup
              }
            }
          }
          checkoutType
          states {
            title
            subtitle
            status
            progress
            meta
            sourceType
          }
          currency { code }
          returnDetails { refundMechanism type }
          return {
            returnDetails { refundMechanism type }
            shipping {
              shipment {
                documents { returnInstructions }
              }
            }
            pricing {
              finalized {
                local {
                  credit {
                    total
                    adjustments {
                      name
                      amount
                      percentage
                      translationKey
                      excludedFromTotal
                      item
                      groupInternal
                    }
                  }
                }
              }
            }
          }
          returnInfo {
            eligibilityDays
            returnEligibilityStatus
            returnEligibilityEndDate
            returnByDate
            orderDeliveredDate
            orderReturnedDate
          }
          pricing {
            finalized {
              local {
                credit {
                  total
                  adjustments {
                    name
                    amount
                    percentage
                    translationKey
                    excludedFromTotal
                    item
                    groupInternal
                  }
                }
                subtotal
                total
                adjustments {
                  name
                  amount
                  excludedFromTotal
                  translationKey
                  groupInternal
                }
              }
            }
          }
          payment {
            id
            settledAmount { value currency }
            authorizedAmount { value currency }
            transactions {
              paymentInstrument { descriptor type cardType }
              authorizedAmount { value currency }
              settledAmount { value currency }
              provider
              id
              token
              status
              method { id type }
            }
          }
          shipping {
            shipment {
              trackingUrl
              deliveryDate
            }
            returnShipment {
              documents { returnInstructions }
              trackingUrl
            }
          }
          resellNoFee { eligible expiresAt eligibilityDays }
          returnInfo {
            eligibilityDays
            returnEligibilityEndDate
            returnEligibilityStatus
            returnByDate
          }
          pickUpDetails {
            locationId
            locationName
            address {
              address1
              address2
              city
              region
              country
              zipCode
              latitude
              longitude
            }
            pickUpFirstName
            pickUpLastName
            openingHours {
              monday { open close }
              tuesday { open close }
              wednesday { open close }
              thursday { open close }
              friday { open close }
              saturday { open close }
              sunday { open close }
            }
          }
        }
      }
    }
  }
`;

const GET_BUY_ORDER_QUERY = `
  query GET_BUY_ORDER(
    $chainId: String
    $orderId: String
    $country: String
    $market: String
    $isShipByDateEnabled: Boolean!
    $isDFSUpdatesEnabled: Boolean!
  ) {
    viewer {
      order(chainId: $chainId, orderId: $orderId) {
        ... on BuyOrder {
          id
          chainId
          orderNumber
          checkoutType
          estimatedDeliveryDateRange {
            estimatedDeliveryDate
            latestEstimatedDeliveryDate
          }
          shipping {
            shipment {
              trackingUrl
            }
          }
          product {
            variant {
              id
            }
          }
        }
      }
    }
  }
`;

type StockxCallOptions = {
  url?: string;
  includeQuery?: boolean;
  extensions?: Record<string, unknown>;
  headers?: Record<string, string>;
};

function isLikelyAuthGraphqlError(messages: string[]): boolean {
  return messages.some((msg) => {
    const s = String(msg ?? "").toLowerCase();
    if (!s) return false;
    return (
      s.includes("unauthorized") ||
      s.includes("forbidden") ||
      s.includes("not authorized") ||
      s.includes("authentication") ||
      s.includes("invalid token") ||
      s.includes("expired token")
    );
  });
}

function buildStockxAuthCandidates(primaryToken: string, cookieHeader: string): StockxAuthCandidate[] {
  const inputBearer = String(primaryToken || "").trim().replace(/^bearer\s+/i, "");
  const cookieToken = readCookieValue(cookieHeader, "token")?.trim() || "";
  const hasInputBearer = Boolean(inputBearer);
  const hasCookieBearer = Boolean(cookieToken);
  const sameBearer = hasInputBearer && hasCookieBearer && inputBearer === cookieToken;
  const sameAccount = hasInputBearer && hasCookieBearer && isSameTokenAccount(inputBearer, cookieToken);
  const accountMismatch = hasInputBearer && hasCookieBearer && !sameBearer && !sameAccount;
  const out: StockxAuthCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (candidateToken: string, includeCookie: boolean) => {
    const cleaned = String(candidateToken || "").trim().replace(/^bearer\s+/i, "");
    if (!cleaned) return;
    if (isExpiredJwtToken(cleaned)) return;
    const key = `${cleaned}::${includeCookie ? "cookie" : "nocookie"}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ token: cleaned, includeCookie });
  };

  if (hasInputBearer) {
    // Mirror dashboard behavior: try clean token first, then cookie-assisted request.
    pushCandidate(inputBearer, false);
    if (cookieHeader && !accountMismatch) {
      pushCandidate(inputBearer, true);
    }
    if (hasCookieBearer) {
      pushCandidate(cookieToken, true);
    }
    return out;
  }

  if (hasCookieBearer) {
    pushCandidate(cookieToken, true);
  }
  return out;
}

function buildStockxHeaders(args: {
  token: string;
  operationName: string;
  sessionDeviceId: string;
  sessionId: string;
  cookieFromSession: string;
  includeCookie: boolean;
  extraHeaders?: Record<string, string>;
}): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "accept-language": "en-US",
    "content-type": "application/json",
    authorization: `Bearer ${args.token}`,
    origin: "https://stockx.com",
    referer: "https://stockx.com/buying/orders",
    "apollographql-client-name": "Iron",
    "apollographql-client-version": "2026.04.19.00",
    "app-platform": "Iron",
    "app-version": "2026.04.19.00",
    "selected-country": "CH",
    "x-operation-name": args.operationName,
    "user-agent": STOCKX_USER_AGENT,
  };
  if (args.sessionDeviceId) headers["x-stockx-device-id"] = args.sessionDeviceId;
  if (args.sessionId) headers["x-stockx-session-id"] = args.sessionId;
  if (args.includeCookie && args.cookieFromSession) {
    headers.cookie = args.cookieFromSession;
  } else if (args.token) {
    const cookieParts = [`token=${args.token}`];
    if (args.sessionDeviceId) cookieParts.push(`stockx_device_id=${args.sessionDeviceId}`);
    if (args.sessionId) cookieParts.push(`stockx_session_id=${args.sessionId}`);
    headers.cookie = cookieParts.join("; ");
  }
  Object.assign(headers, args.extraHeaders ?? {});
  return headers;
}

async function callStockx<T>(
  token: string,
  operationName: string,
  query: string,
  variables: Record<string, unknown>,
  options?: StockxCallOptions
): Promise<T> {
  const maxAttempts = 6;
  const payload: Record<string, unknown> = { operationName, variables };
  if (options?.includeQuery !== false) {
    payload.query = query;
  }
  if (options?.extensions && typeof options.extensions === "object") {
    payload.extensions = options.extensions;
  }
  const body = JSON.stringify(payload);
  const session = await readStockxSessionMeta();
  const sessionDeviceId =
    typeof session?.deviceId === "string" && session.deviceId.trim()
      ? session.deviceId.trim()
      : "";
  const sessionId =
    typeof session?.sessionId === "string" && session.sessionId.trim()
      ? session.sessionId.trim()
      : "";
  const cookieFromSession =
    typeof session?.cookieHeader === "string" && session.cookieHeader.trim()
      ? session.cookieHeader.trim()
      : "";
  const authCandidates = buildStockxAuthCandidates(token, cookieFromSession);
  if (authCandidates.length === 0) {
    throw new Error("Missing StockX auth token or token expired");
  }
  const url = options?.url || STOCKX_WEB_URL;
  let lastError: Error | null = null;

  for (let candidateIndex = 0; candidateIndex < authCandidates.length; candidateIndex += 1) {
    const candidate = authCandidates[candidateIndex];
    const hasFallbackCandidate = candidateIndex < authCandidates.length - 1;
    const headers = buildStockxHeaders({
      token: candidate.token,
      operationName,
      sessionDeviceId,
      sessionId,
      cookieFromSession,
      includeCookie: candidate.includeCookie,
      extraHeaders: options?.headers,
    });

    let preferProxy = STOCKX_PROXY_MODE === "always" && stockxProxyEnabled();

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const useProxy = preferProxy && stockxProxyEnabled();
      let http: StockxHttpResult;
      try {
        http = await withStockxRateLimit(() =>
          useProxy ? stockxPostViaProxy(url, headers, body) : stockxPostDirect(url, headers, body)
        );
      } catch (err) {
        if (useProxy && isProxyTransportError(err) && attempt < maxAttempts) {
          preferProxy = false;
          console.warn("[STOCKX] proxy transport failed → direct", {
            operationName,
            attempt,
            error: redactSecrets(String((err as { message?: string })?.message || err)).slice(0, 180),
          });
          continue;
        }
        throw err;
      }

      const raw = http.raw;
      const status = http.status;
      const transient = isTransientStockxStatus(status);
      const authStatus = status === 401 || status === 403;
      const fakeRes = { status, headers: http.headers } as Response;

      if (
        status === 429 &&
        !preferProxy &&
        STOCKX_PROXY_MODE !== "off" &&
        stockxProxyEnabled()
      ) {
        preferProxy = true;
        console.warn("[STOCKX] 429 → switching to proxy pool", { operationName, attempt });
      }

      let data: any;
      try {
        data = JSON.parse(raw);
      } catch {
        if (transient && attempt < maxAttempts) {
          const wait =
            retryAfterMsFromResponse(fakeRes) ??
            Math.min(1_500 * 2 ** (attempt - 1), 25_000) + Math.floor(Math.random() * 600);
          await sleepMs(wait);
          continue;
        }
        const parseError = new Error(
          `StockX non-JSON response (HTTP ${status}): ${stockxNonJsonErrorDetail(fakeRes, raw, operationName)}`
        );
        if (authStatus && hasFallbackCandidate) {
          lastError = parseError;
          break;
        }
        throw parseError;
      }

      if (status < 200 || status >= 300) {
        if (transient && attempt < maxAttempts) {
          const wait =
            retryAfterMsFromResponse(fakeRes) ??
            Math.min(1_500 * 2 ** (attempt - 1), 25_000) + Math.floor(Math.random() * 600);
          await sleepMs(wait);
          continue;
        }
        const message =
          (Array.isArray(data?.errors) && data.errors[0]?.message) ||
          data?.error ||
          `StockX request failed (HTTP ${status})`;
        const requestError = new Error(String(message));
        if (authStatus && hasFallbackCandidate) {
          lastError = requestError;
          break;
        }
        throw requestError;
      }

      const gqlMsgs = Array.isArray(data?.errors)
        ? data.errors.map((e: any) => String(e?.message ?? ""))
        : [];
      const gqlRateLimited = gqlMsgs.some((m: string) => {
        const s = m.toLowerCase();
        return s.includes("rate") || s.includes("throttl") || s.includes("too many") || /\b429\b/.test(s);
      });
      if (gqlRateLimited) {
        if (
          !preferProxy &&
          STOCKX_PROXY_MODE !== "off" &&
          stockxProxyEnabled()
        ) {
          preferProxy = true;
          console.warn("[STOCKX] GraphQL rate-limit → switching to proxy pool", {
            operationName,
            attempt,
          });
        }
        if (STOCKX_RETRY_429 && attempt < maxAttempts) {
          const wait =
            Math.min(2_000 * 2 ** (attempt - 1), 25_000) + Math.floor(Math.random() * 600);
          await sleepMs(wait);
          continue;
        }
        throw new Error(
          `StockX ${operationName}: rate limited after ${attempt} attempts — ${
            gqlMsgs.filter(Boolean).join("; ") || "GraphQL errors"
          }`
        );
      }

      if (gqlMsgs.length > 0 && isLikelyAuthGraphqlError(gqlMsgs) && hasFallbackCandidate) {
        lastError = new Error(`StockX ${operationName}: ${gqlMsgs.filter(Boolean).join("; ") || "auth_failed"}`);
        break;
      }

      return data as T;
    }
  }
  if (lastError) {
    throw lastError;
  }
  throw new Error(`StockX ${operationName}: retry loop exhausted (please report)`);
}


