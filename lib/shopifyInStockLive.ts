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
      shippingLines(first: 5) {
        nodes {
          title
          isRemoved
        }
      }
      lineItems(first: 40) {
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

const CHUNK = 20;
const LIVE_BUDGET_MS = 4_000;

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
 * Batched live lookup. Orders missing from the result (API error / not found) are
 * simply absent: callers must fall back to DB state, never hide rows on failure.
 */
export async function fetchShopifyLiveOrderStatuses(
  orderIds: string[]
): Promise<Map<string, ShopifyLiveOrderStatus>> {
  const out = new Map<string, ShopifyLiveOrderStatus>();
  const ids = Array.from(new Set(orderIds.map(toOrderGid).filter(Boolean)));
  const signal = AbortSignal.timeout(LIVE_BUDGET_MS);
  for (let i = 0; i < ids.length && !signal.aborted; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    try {
      const { data, errors } = await shopifyGraphQL<{ nodes: Array<RawOrderNode | null> }>(
        QUERY,
        { ids: chunk },
        { estimatedQueryCost: 200, signal, bypassQueue: true, maxAttempts: 1 }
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
      if (signal.aborted) break;
      console.warn("[SCAN][in-stock-live] chunk failed:", err?.message || err);
    }
  }
  return out;
}
