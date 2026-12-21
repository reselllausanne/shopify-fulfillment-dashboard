import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import {
  mergeLineItemCustomAttributes,
  resolveDeliveryPromise,
  type DeliveryPromise,
} from "@/app/lib/shopifyLineItemDelivery";

const ORDER_LOCALE_QUERY = /* GraphQL */ `
  query OrderCustomerLocale($id: ID!) {
    order(id: $id) {
      customerLocale
    }
  }
`;

const successCache = new Map<string, string>();

function toOrderGid(orderId: string): string | null {
  const raw = orderId.trim();
  if (!raw) return null;
  if (raw.startsWith("gid://")) return raw;
  if (/^\d+$/.test(raw)) return `gid://shopify/Order/${raw}`;
  return raw;
}

/** Shopify checkout locale for the order. Null if missing or the lookup fails. */
export async function fetchShopifyCustomerLocale(
  orderId: string | null | undefined
): Promise<string | null> {
  const id = toOrderGid(String(orderId || ""));
  if (!id) return null;
  const cached = successCache.get(id);
  if (cached) return cached;
  try {
    const result = await shopifyGraphQL<{
      order: { customerLocale?: string | null } | null;
    }>(ORDER_LOCALE_QUERY, { id });
    const locale = String(result.data?.order?.customerLocale || "").trim();
    if (!locale) return null;
    successCache.set(id, locale);
    return locale;
  } catch (error) {
    console.warn(
      "[EMAIL] customerLocale lookup failed",
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

const ORDER_PROMISES_QUERY = /* GraphQL */ `
  query OrderDeliveryPromises($id: ID!) {
    order(id: $id) {
      lineItems(first: 100) {
        nodes {
          id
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
          variant {
            delivery48h: metafield(namespace: "custom", key: "delivery_48h") {
              value
            }
          }
        }
      }
    }
  }
`;

type PromiseLine = {
  id: string;
  customAttributes?: Array<{ key: string; value: string | null }> | null;
  lineItemGroup?: { customAttributes?: Array<{ key: string; value: string | null }> | null } | null;
  variant?: { delivery48h?: { value?: string | null } | null } | null;
};

const promiseCache = new Map<string, Map<string, DeliveryPromise>>();

const numericId = (id: string) => String(id || "").split("/").pop() || "";

/**
 * What the customer paid for on one line of the order (48 h, express, standard), read on the Shopify line.
 * Null when the line says nothing or the lookup fails: the mail then leaves the row out rather than guess.
 */
export async function fetchShopifyLineDeliveryPromise(
  orderId: string | null | undefined,
  lineItemId: string | null | undefined
): Promise<DeliveryPromise | null> {
  const id = toOrderGid(String(orderId || ""));
  const line = numericId(String(lineItemId || ""));
  if (!id || !line) return null;
  let byLine = promiseCache.get(id);
  if (!byLine) {
    try {
      const result = await shopifyGraphQL<{ order: { lineItems?: { nodes?: PromiseLine[] } } | null }>(
        ORDER_PROMISES_QUERY,
        { id }
      );
      byLine = new Map();
      for (const li of result.data?.order?.lineItems?.nodes ?? []) {
        const promise = resolveDeliveryPromise({
          customAttributes: mergeLineItemCustomAttributes(li.customAttributes, li.lineItemGroup?.customAttributes),
          delivery48hMetafield: li.variant?.delivery48h?.value ?? null,
        });
        if (promise) byLine.set(numericId(li.id), promise);
      }
      promiseCache.set(id, byLine);
    } catch (error) {
      console.warn("[EMAIL] delivery promise lookup failed", error instanceof Error ? error.message : error);
      return null;
    }
  }
  return byLine.get(line) ?? null;
}
