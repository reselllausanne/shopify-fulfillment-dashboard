import type { ShopifyDeliveryMode } from "@/app/lib/shopifyLineItemDelivery";
import type { StockxDesiredLane } from "@/lib/stockxAutoCheckout/types";

const EXPRESS_RE = /\b(express|xpress)\b/i;
const STANDARD_RATE_RE = /\b(standard|normale?)\b/i;

/**
 * Checkout shipping rate titled only Standard (no Express/Xpress in the title).
 * The shop often stamps `_delivery=express` even when the rate the customer paid
 * is Standard. The rate title wins, so the buyer does not margin-check StockX Express.
 */
export function shippingRateIsStandardOnly(
  titles: Array<string | null | undefined> | null | undefined
): boolean {
  const kept = (titles ?? []).map((t) => String(t ?? "").trim()).filter(Boolean);
  if (!kept.length) return false;
  if (kept.some((t) => EXPRESS_RE.test(t))) return false;
  return kept.every((t) => STANDARD_RATE_RE.test(t));
}

/**
 * Shopify Express vs Standard for StockX lane targeting.
 * A Standard-only shipping rate overrides a line `_delivery=express` stamp.
 * Otherwise: line `_delivery` / "Mode d'expédition", then shipping titles.
 * Ambiguous → Standard (never buy StockX Express without clear Shopify Express).
 */
export function detectShopifyExpress(input: {
  deliveryMode?: ShopifyDeliveryMode | string | null;
  deliveryModeLabel?: string | null;
  shippingLineTitles?: Array<string | null | undefined> | null;
  fulfillmentPresentedNames?: Array<string | null | undefined> | null;
}): boolean {
  if (shippingRateIsStandardOnly(input.shippingLineTitles)) return false;

  const mode = String(input.deliveryMode ?? "")
    .trim()
    .toLowerCase();
  if (mode === "express") return true;
  if (mode === "standard") return false;

  const blobs = [
    input.deliveryModeLabel,
    ...(input.shippingLineTitles ?? []),
    ...(input.fulfillmentPresentedNames ?? []),
  ];
  for (const raw of blobs) {
    const t = String(raw ?? "").trim();
    if (t && EXPRESS_RE.test(t)) return true;
  }
  return false;
}

export function desiredStockxLaneFromShopify(isShopifyExpress: boolean): StockxDesiredLane {
  return isShopifyExpress ? "EXPRESS" : "STANDARD";
}
