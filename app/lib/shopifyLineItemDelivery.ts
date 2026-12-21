export type ShopifyDeliveryMode = "express" | "standard";

/**
 * What the customer was promised at checkout. Three cases: the storefront sells "Express 48H" (pair held
 * in our warehouse) and "Express 2 à 5 jours ouvrés" with the same `_delivery=express`, so the mode alone
 * cannot tell them apart. For what we say to the customer only: buying and Swiss Post labels keep using
 * `deliveryMode`.
 */
export type DeliveryPromise = "h48" | "express" | "standard";

export type ShopifyLineItemDeliveryInfo = {
  deliveryMode: ShopifyDeliveryMode | null;
  /** Null when the line carries no delivery attribute at all (old orders, draft orders). */
  deliveryPromise: DeliveryPromise | null;
  deliveryModeLabel: string | null;
  deliveryEstimate: string | null;
  expressAvailable: boolean | null;
  /** Express price actually charged on this line (express orders only). */
  expressPrice: string | null;
  /** Express price configured on the variant metafield. */
  variantExpressPrice: string | null;
};

type CustomAttribute = { key: string; value: string | null };

/** Shopify stores checkout delivery props on lineItemGroup, not always on the line item itself. */
export function mergeLineItemCustomAttributes(
  lineItemAttrs: CustomAttribute[] | null | undefined,
  lineItemGroupAttrs: CustomAttribute[] | null | undefined
): CustomAttribute[] {
  const merged = new Map<string, CustomAttribute>();
  for (const attr of lineItemGroupAttrs ?? []) {
    if (attr?.key) merged.set(attr.key, attr);
  }
  for (const attr of lineItemAttrs ?? []) {
    if (attr?.key) merged.set(attr.key, attr);
  }
  return Array.from(merged.values());
}

function attrValue(attrs: CustomAttribute[] | null | undefined, key: string): string | null {
  const found = (attrs ?? []).find((a) => a.key === key);
  const value = found?.value;
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function normalizeDeliveryMode(raw: string | null | undefined): ShopifyDeliveryMode | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes("express")) return "express";
  if (lower.includes("standard") || lower.includes("normale") || lower.includes("normal")) return "standard";
  return null;
}

const IS_48H = /48\s*h/i;

/**
 * The promise shown to the customer on this line. Order of trust: the estimate written on the line at
 * checkout, then the visible shipping label, then the variant's `custom.delivery_48h` flag (current
 * state of the stock, so only used when the line itself says express and nothing more).
 */
export function resolveDeliveryPromise(input: {
  customAttributes?: CustomAttribute[] | null;
  delivery48hMetafield?: string | boolean | null;
}): DeliveryPromise | null {
  const attrs = input.customAttributes ?? [];
  const estimate = attrValue(attrs, "_estimation_livraison") ?? attrValue(attrs, "Estimation livraison");
  const label = attrValue(attrs, "Mode d'expédition");
  if ((estimate && IS_48H.test(estimate)) || (label && IS_48H.test(label))) return "h48";
  const mode = normalizeDeliveryMode(attrValue(attrs, "_delivery")) ?? normalizeDeliveryMode(label);
  if (mode === "standard") return "standard";
  if (mode === "express") {
    const flag = String(input.delivery48hMetafield ?? "").trim().toLowerCase() === "true";
    return !estimate && !label && flag ? "h48" : "express";
  }
  return null;
}

function parseExpressPriceMetafield(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const cents = Number(trimmed);
    if (Number.isFinite(cents) && cents > 0) {
      return `CHF ${(cents / 100).toFixed(2)}`;
    }
  }

  try {
    const parsed = JSON.parse(trimmed) as
      | { amount?: string | number; currency_code?: string }
      | number;
    if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) {
      return `CHF ${(parsed / 100).toFixed(2)}`;
    }
    const amount = parsed && typeof parsed === "object" ? parsed.amount : null;
    if (amount == null || amount === "") return null;
    const currency =
      parsed && typeof parsed === "object" ? parsed.currency_code ?? "CHF" : "CHF";
    return `${currency} ${Number(amount).toFixed(2)}`;
  } catch {
    return trimmed;
  }
}

export function parseShopifyLineItemDelivery(input: {
  customAttributes?: CustomAttribute[] | null;
  expressAvailableMetafield?: string | null;
  expressPriceMetafield?: string | null;
  delivery48hMetafield?: string | boolean | null;
}): ShopifyLineItemDeliveryInfo {
  const attrs = input.customAttributes ?? [];
  const deliveryFromHidden = normalizeDeliveryMode(attrValue(attrs, "_delivery"));
  const deliveryFromLabel = normalizeDeliveryMode(attrValue(attrs, "Mode d'expédition"));
  const deliveryMode = deliveryFromHidden ?? deliveryFromLabel;

  const deliveryModeLabel =
    attrValue(attrs, "Mode d'expédition") ??
    (deliveryMode === "express" ? "Express" : deliveryMode === "standard" ? "Standard" : null);

  // The storefront writes the hidden `_estimation_livraison`; the older visible key is kept as a fallback.
  const deliveryEstimate =
    attrValue(attrs, "_estimation_livraison") ?? attrValue(attrs, "Estimation livraison");
  const deliveryPromise = resolveDeliveryPromise({
    customAttributes: attrs,
    delivery48hMetafield: input.delivery48hMetafield,
  });

  const expressPriceFromAttr = attrValue(attrs, "_express_price");
  const variantExpressPrice = parseExpressPriceMetafield(input.expressPriceMetafield);
  const expressPrice =
    deliveryMode === "express"
      ? parseExpressPriceMetafield(expressPriceFromAttr) ?? variantExpressPrice
      : null;

  let expressAvailable: boolean | null = null;
  const expressAvailableRaw = input.expressAvailableMetafield;
  if (expressAvailableRaw != null && String(expressAvailableRaw).trim() !== "") {
    expressAvailable = String(expressAvailableRaw).trim().toLowerCase() === "true";
  }

  return {
    deliveryMode,
    deliveryPromise,
    deliveryModeLabel,
    deliveryEstimate,
    expressAvailable,
    expressPrice,
    variantExpressPrice,
  };
}

export function formatShopifyDeliveryModeLabel(mode: ShopifyDeliveryMode | null | undefined): string {
  if (mode === "express") return "Express";
  if (mode === "standard") return "Standard";
  return "—";
}
