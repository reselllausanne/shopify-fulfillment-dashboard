/**
 * StockX buy-order lookups across several account tokens.
 *
 * Since #570 Shopify lines can be bought on the Galaxus StockX account. A buy is only
 * visible from the account that placed it: `getBuyOrder` with another account's token
 * answers HTTP 200 with a GraphQL error (`viewer.order` → 401 UNAUTHORIZED /
 * ACCESS_DENIED) and `data.viewer.order = null`. Callers that look at the HTTP status
 * only see "200, no order" and never find the AWB (prod 2026-11-27 → 2026-12-07:
 * AWB coverage collapsed, warehouse scans NOT_FOUND).
 */

export type BuyOrderFetchResult = {
  httpStatus: number;
  buyOrder: any | null;
  error: string | null;
};

export type BuyOrderFetchFn = (
  token: string,
  chainId: string,
  orderId: string
) => Promise<BuyOrderFetchResult>;

const UNAUTHORIZED_RE = /unauthori[sz]ed|access_denied|forbidden/i;

/** True when a 200 GraphQL answer carries a 401/403 on the order subgraph. */
export function isStockxGraphqlUnauthorized(json: unknown): boolean {
  const errors = (json as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return false;
  const walk = (node: unknown, depth: number): boolean => {
    if (node == null || depth > 6) return false;
    if (typeof node === "string") return UNAUTHORIZED_RE.test(node);
    if (typeof node === "number") return node === 401 || node === 403;
    if (Array.isArray(node)) return node.some((n) => walk(n, depth + 1));
    if (typeof node === "object") {
      return Object.entries(node as Record<string, unknown>).some(([k, v]) =>
        k === "httpStatusCode" || k === "message" || k === "type" || k === "code"
          ? walk(v, depth + 1)
          : typeof v === "object"
            ? walk(v, depth + 1)
            : false
      );
    }
    return false;
  };
  return walk(errors, 0);
}

/** Human-readable error for a GraphQL `errors[]` answer (null when there is none). */
export function describeStockxGraphqlError(json: unknown): string | null {
  const errors = (json as { errors?: Array<{ message?: unknown }> } | null)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  if (isStockxGraphqlUnauthorized(json)) {
    return "StockX GraphQL 401 (buy not visible from this account)";
  }
  const first = errors[0]?.message;
  return typeof first === "string" && first.trim() ? first.trim() : "StockX GraphQL error";
}

/** Primary token first, then extras; trimmed, `Bearer ` stripped, deduplicated, empties dropped. */
export function buildStockxTokenPool(
  primary: string | null | undefined,
  extras?: Array<string | null | undefined>
): string[] {
  const out: string[] = [];
  for (const raw of [primary, ...(extras ?? [])]) {
    const t = String(raw ?? "")
      .trim()
      .replace(/^bearer\s+/i, "");
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export type BuyOrderAcrossTokensResult = BuyOrderFetchResult & {
  /** Index (in `tokens`) of the account that returned the buy, null when none did. */
  tokenIndex: number | null;
  attempts: number;
};

/**
 * Try each token until one returns the buy order. `preferredIndex` is tried first
 * (the account that answered the previous candidate usually owns the next one too).
 * When no token sees the buy, the answer is the most informative failure: a
 * non-auth error over an auth error, else the last attempt.
 */
export async function fetchBuyOrderAcrossTokens(args: {
  tokens: string[];
  chainId: string;
  orderId: string;
  fetch: BuyOrderFetchFn;
  preferredIndex?: number;
  /** Stop before an attempt when it returns true (soft wall-clock budget). */
  shouldStop?: () => boolean;
}): Promise<BuyOrderAcrossTokensResult> {
  const { tokens, chainId, orderId, fetch } = args;
  if (tokens.length === 0) {
    return { httpStatus: 0, buyOrder: null, error: "Missing StockX bearer token", tokenIndex: null, attempts: 0 };
  }
  const start =
    args.preferredIndex != null && args.preferredIndex >= 0 && args.preferredIndex < tokens.length
      ? args.preferredIndex
      : 0;
  const order = [start, ...tokens.map((_, i) => i).filter((i) => i !== start)];

  let fallback: BuyOrderFetchResult | null = null;
  let attempts = 0;
  for (const index of order) {
    if (args.shouldStop?.()) break;
    attempts += 1;
    const res = await fetch(tokens[index], chainId, orderId);
    if (res.buyOrder) return { ...res, tokenIndex: index, attempts };
    const isAuth =
      res.httpStatus === 401 ||
      res.httpStatus === 403 ||
      /GraphQL 401|unauthori[sz]ed|access_denied/i.test(res.error ?? "");
    if (!fallback || (!isAuth && isAuthResult(fallback))) fallback = res;
  }
  const base = fallback ?? { httpStatus: 0, buyOrder: null, error: "budget_exhausted" };
  const error =
    attempts > 1 && base.error
      ? `${base.error} (tried ${attempts}/${tokens.length} accounts)`
      : base.error;
  return { ...base, error, tokenIndex: null, attempts };
}

function isAuthResult(res: BuyOrderFetchResult): boolean {
  return (
    res.httpStatus === 401 ||
    res.httpStatus === 403 ||
    /GraphQL 401|unauthori[sz]ed|access_denied/i.test(res.error ?? "")
  );
}
