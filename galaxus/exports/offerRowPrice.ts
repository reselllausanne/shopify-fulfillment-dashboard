import { calcGalaxusStxSellFromSourceCost } from "@/galaxus/exports/pricing";
import {
  readExpressShelfStandardAsks,
  resolveExpressShelfFeed,
} from "@/galaxus/stx/expressShelfLock";
import { classifyProductPricingKind, computeChannelVariantPrice } from "@/inventory/pricingPolicy";

/**
 * Final Galaxus price (CHF, ex VAT) of the offer elected for a barcode, WITHOUT any warehouse price: the number
 * the price file publishes for that row when the warehouse mirror is off. One function for the price file and the
 * stock file, so the « our pair or the elected offer » choice (lib/warehouseChannelStock/feedRules) is taken on the
 * same number in both. PURE.
 */

export function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object" && "toString" in value) {
    const parsed = Number.parseFloat(String(value));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** What the row publishes (may be NaN / <= 0 when the candidate has no usable price: the caller skips it). */
export function resolveGalaxusRowPriceExVat(candidate: any): number {
  const variant = candidate?.variant as any;
  const providerKey = String(candidate?.providerKey ?? "");
  const shelf = resolveExpressShelfFeed({
    providerKey,
    gtin: candidate?.gtin ?? candidate?.mapping?.gtin ?? variant?.gtin,
    manualStock: variant?.manualStock,
    standardBuyPrice: variant?.standardBuyPrice,
    standardSuggestedRetailInclVat: variant?.standardSuggestedRetailPriceInclVat,
    standardAsks: readExpressShelfStandardAsks(variant?.manualNote),
    deliveryType: variant?.deliveryType,
    variantStock: variant?.stock,
  });
  // Express allocation: locked shelf. Sold out: StockX standard lane, not the express ask.
  if (shelf?.mode === "express") return shelf.purchaseExVat;
  if (shelf?.mode === "standard" && shelf.purchaseExVat != null && shelf.purchaseExVat > 0) {
    return shelf.purchaseExVat;
  }
  const manualLock = Boolean(variant?.manualLock);
  const manualPrice = parseNumber(variant?.manualPrice);
  const sellPrice = Number(candidate?.sellPriceExVat);
  // manualPrice is the final Galaxus PurchasePriceExclVat — never strip VAT / never re-margin.
  const lockedFinalExVat = manualLock && manualPrice && manualPrice > 0 ? manualPrice : null;
  const channelClassification = classifyProductPricingKind({
    title: candidate?.product?.name ?? variant?.supplierProductName ?? null,
    sizeRaw: variant?.sizeRaw ?? null,
    sizeNormalized: variant?.sizeNormalized ?? null,
    sizeEu: candidate?.kickdbVariant?.sizeEu ?? null,
    sizeUs: candidate?.kickdbVariant?.sizeUs ?? null,
  });
  // Galaxus feed price must use margin-adjusted sell (from gtinSelection), not raw DB buy.
  // Locked manual price is already final — skip channel multipliers.
  const baseForChannel = lockedFinalExVat && lockedFinalExVat > 0 ? lockedFinalExVat : sellPrice;
  const channelAdjustedPrice = lockedFinalExVat
    ? lockedFinalExVat
    : computeChannelVariantPrice({
        channel: "GALAXUS",
        basePrice: baseForChannel,
        classification: channelClassification,
      });
  let priceValue =
    channelAdjustedPrice && channelAdjustedPrice > 0
      ? channelAdjustedPrice
      : baseForChannel && baseForChannel > 0
        ? baseForChannel
        : sellPrice;
  const supplierVariantId = String(variant?.supplierVariantId ?? "");
  const isStx = supplierVariantId.startsWith("stx_") || providerKey.startsWith("STX_");
  // Hard floor: never publish STX PurchasePrice below source buy (stale snapshot / bad lock).
  // Locked manualPrice is the invoice. StockX ask must not raise it (hoodie 69 vs ask 225).
  if (isStx && !lockedFinalExVat && Number.isFinite(priceValue) && priceValue > 0) {
    const buy = parseNumber(variant?.price);
    if (buy != null && buy > 0 && priceValue < buy) {
      const floor = calcGalaxusStxSellFromSourceCost(buy);
      priceValue = floor != null && floor >= buy ? floor : buy;
    }
  }
  return priceValue;
}
