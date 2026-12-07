import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import {
  mergeLineItemCustomAttributes,
  parseShopifyLineItemDelivery,
} from "@/app/lib/shopifyLineItemDelivery";
import { detectShopifyExpress } from "@/lib/stockxAutoCheckout/detectShopifyExpress";

/** Live Shopify state of one order, used to clean the "in stock → ship" rail. */
export type ShopifyLiveOrderStatus = {
  cancelled: boolean;
  /** Per line item GID. */
  lines: Map<string, { unfulfilledQuantity: number; express: boolean }>;
};

type RawAttr = { key: string; value: string | null };
type RawOrderNode = {
  id?: string;
  cancelledAt?: string | null;
  shippingLines?: { nodes?: Array<{ title?: string | null; isRemoved?: boolean | null }> | null } | null;
  lineItems?: {
    nodes?: Array<{
      id: string;
      unfulfilledQuantity?: number | null;
      customAttributes?: RawAttr[] | null;
      lineItemGroup?: { customAttributes?: RawAttr[] | null } | null;
    }> | null;
  } | null;
};

const QUERY = /* GraphQL */ `
query InStockLive($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Order {
      id
      cancelledAt
      shippingLines(first: 3) {
        nodes {
          title
          isRemoved
        }
      }
      lineItems(first: 20) {
        nodes {
          id
          unfulfilledQuantity
          customAttributes {
            key
            value
          }
          lineItemGroup {
            customAttributes {
              key
              value
            }
          }
        }
      }
    }
  }
}
`;

const CHUNK = 10;
/** Default wall-clock budget for the whole live lookup (scan rail must answer well under nginx's 60 s). */
export const DEFAULT_LIVE_BUDGET_MS = 8_000;

export type LiveLookupOptions = {
  /** Stop issuing chunks once this many ms elapsed; orders not fetched stay absent (DB fallback). */
  budgetMs?: number;
  chunkSize?: number;
  now?: () => number;
};

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`live lookup budget exhausted (${ms}ms)`)), Math.max(0, ms));
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

export function toOrderGid(orderId: string): string {
  const raw = String(orderId ?? "").trim();
  if (!raw) return raw;
  if (raw.startsWith("gid://")) return raw;
  if (/^\d+$/.test(raw)) return `gid://shopify/Order/${raw}`;
  return raw;
}

/** Pure: raw GraphQL order node → status (testable without Shopify). */
export function parseLiveOrderNode(node: RawOrderNode): ShopifyLiveOrderStatus {
  const shippingLineTitles = (node.shippingLines?.nodes ?? [])
    .filter((l) => !l?.isRemoved)
    .map((l) => l?.title ?? null);
  const lines = new Map<string, { unfulfilledQuantity: number; express: boolean }>();
  for (const li of node.lineItems?.nodes ?? []) {
    const delivery = parseShopifyLineItemDelivery({
      customAttributes: mergeLineItemCustomAttributes(
        li.customAttributes ?? [],
        li.lineItemGroup?.customAttributes ?? []
      ),
    });
    lines.set(li.id, {
      unfulfilledQuantity: Math.max(0, Number(li.unfulfilledQuantity ?? 0)),
      express: detectShopifyExpress({
        deliveryMode: delivery.deliveryMode,
        deliveryModeLabel: delivery.deliveryModeLabel,
        shippingLineTitles,
      }),
    });
  }
  return { cancelled: Boolean(node.cancelledAt), lines };
}

/**
 * Batched live lookup. Orders missing from the result (API error / not found / budget
 * exhausted) are simply absent: callers must fall back to DB state, never hide rows on failure.
 *
 * Bypasses the process-wide Shopify serial queue and retries at most once: when a background
 * job (price publisher, location mirror) drains the Admin API bucket, this must degrade to the
 * DB view instead of holding the /scan rail past nginx's 60 s.
 */
export async function fetchShopifyLiveOrderStatuses(
  orderIds: string[],
  options: LiveLookupOptions = {}
): Promise<Map<string, ShopifyLiveOrderStatus>> {
  const out = new Map<string, ShopifyLiveOrderStatus>();
  const ids = Array.from(new Set(orderIds.map(toOrderGid).filter(Boolean)));
  const now = options.now ?? Date.now;
  const budgetMs = Math.max(0, options.budgetMs ?? DEFAULT_LIVE_BUDGET_MS);
  const chunkSize = Math.max(1, options.chunkSize ?? CHUNK);
  const deadlineAt = now() + budgetMs;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const remainingMs = deadlineAt - now();
    if (remainingMs <= 0) {
      console.warn("[SCAN][in-stock-live] budget exhausted", { fetched: out.size, pending: ids.length - i });
      break;
    }
    const chunk = ids.slice(i, i + chunkSize);
    try {
      const { data, errors } = await withDeadline(
        shopifyGraphQL<{ nodes: Array<RawOrderNode | null> }>(
          QUERY,
          { ids: chunk },
          { estimatedQueryCost: 120, bypassQueue: true, maxAttempts: 2 }
        ),
        remainingMs
      );
      if (errors?.length || !data?.nodes) {
        console.warn("[SCAN][in-stock-live] shopify errors", JSON.stringify(errors ?? []).slice(0, 300));
        continue;
      }
      for (const node of data.nodes) {
        if (!node?.id) continue;
        out.set(node.id, parseLiveOrderNode(node));
      }
    } catch (err: any) {
      console.warn("[SCAN][in-stock-live] chunk failed:", err?.message || err);
      if (deadlineAt - now() <= 0) break;
    }
  }
  return out;
}
