import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import {
  mergeLineItemCustomAttributes,
  parseShopifyLineItemDelivery,
} from "@/app/lib/shopifyLineItemDelivery";
import { detectShopifyExpress } from "@/lib/stockxAutoCheckout/detectShopifyExpress";

/** Live Shopify state of one order, used to clean the "in stock → ship" rail. */
export type ShopifyLiveOrderStatus = {
  cancelled: boolean;
  fulfilled: boolean;
  allLinesLoaded: boolean;
  /** Per line item GID. */
  lines: Map<string, { unfulfilledQuantity: number | null; express: boolean }>;
};

type RawAttr = { key: string; value: string | null };
type RawOrderNode = {
  id?: string;
  cancelledAt?: string | null;
  displayFulfillmentStatus?: string | null;
  shippingLines?: { nodes?: Array<{ title?: string | null; isRemoved?: boolean | null }> | null } | null;
  lineItems?: {
    pageInfo?: { hasNextPage: boolean } | null;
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
      displayFulfillmentStatus
      shippingLines(first: 5) {
        nodes {
          title
          isRemoved
        }
      }
      lineItems(first: 40) {
        pageInfo { hasNextPage }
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

const CHUNK = 40;
const LIVE_BUDGET_MS = 4_000;

export function toOrderGid(orderId: string): string {
  const raw = String(orderId ?? "").trim();
  if (!raw) return raw;
  if (raw.startsWith("gid://")) return raw;
  if (/^\d+$/.test(raw)) return `gid://shopify/Order/${raw}`;
  return raw;
}

function toLineGid(lineId: string): string {
  const raw = lineId.trim();
  return /^\d+$/.test(raw) ? `gid://shopify/LineItem/${raw}` : raw;
}

/** Null means quantity unknown, not fulfilled. Absence is conclusive only on a complete page. */
export function resolveInStockShopifyLine(live: ShopifyLiveOrderStatus | null | undefined, lineId?: string | null) {
  if (live?.cancelled || live?.fulfilled) return { remaining: 0, express: null };
  const gid = lineId ? toLineGid(lineId) : "";
  const line = gid ? live?.lines.get(gid) : undefined;
  return {
    remaining: line ? line.unfulfilledQuantity : gid && live?.allLinesLoaded ? 0 : null,
    express: line?.express ?? null,
  };
}

/** Pure: raw GraphQL order node → status (testable without Shopify). */
export function parseLiveOrderNode(node: RawOrderNode): ShopifyLiveOrderStatus {
  const shippingLineTitles = (node.shippingLines?.nodes ?? [])
    .filter((l) => !l?.isRemoved)
    .map((l) => l?.title ?? null);
  const lines: ShopifyLiveOrderStatus["lines"] = new Map();
  for (const li of node.lineItems?.nodes ?? []) {
    const delivery = parseShopifyLineItemDelivery({
      customAttributes: mergeLineItemCustomAttributes(
        li.customAttributes ?? [],
        li.lineItemGroup?.customAttributes ?? []
      ),
    });
    lines.set(toLineGid(li.id), {
      unfulfilledQuantity: li.unfulfilledQuantity == null ? null : Math.max(0, li.unfulfilledQuantity),
      express: detectShopifyExpress({
        deliveryMode: delivery.deliveryMode,
        deliveryModeLabel: delivery.deliveryModeLabel,
        shippingLineTitles,
      }),
    });
  }
  return {
    cancelled: Boolean(node.cancelledAt),
    fulfilled: node.displayFulfillmentStatus === "FULFILLED",
    allLinesLoaded: Array.isArray(node.lineItems?.nodes) && node.lineItems?.pageInfo?.hasNextPage === false,
    lines,
  };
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
        { estimatedQueryCost: 75, signal, bypassQueue: true, maxAttempts: 1 }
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
