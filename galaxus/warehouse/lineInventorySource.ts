import { resolveGalaxusBuySourceOverride } from "@/galaxus/warehouse/buySourceOverride";

/**
 * Crocs Lightning McQueen GTINs. Still not an auto-link / warehouse reserve
 * (isGalaxusStxSupplierLine stays false). Direct-delivery STX_ lines are
 * bought on StockX via isCrocsMcQueenStxPurchase.
 */
const CROCS_LIGHTNING_MCQUEEN_GTINS = new Set([
  "191448430891",
  "191448430907",
  "191448430921",
  "191448430938",
  "191448430945",
  "191448430952",
]);

function digitsNoLeadingZeros(raw: string | null | undefined): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return digits.replace(/^0+/, "") || "";
}

/** Crocs Lightning McQueen. Do not reserve or auto-link; purchase uses isCrocsMcQueenStxPurchase. */
export function isCrocsLightningMcQueenLine(line: {
  productName?: string | null;
  description?: string | null;
  gtin?: string | null;
  providerKey?: string | null;
  supplierSku?: string | null;
  supplierPid?: string | null;
}): boolean {
  const gtin = digitsNoLeadingZeros(line.gtin);
  if (gtin && CROCS_LIGHTNING_MCQUEEN_GTINS.has(gtin)) return true;
  for (const raw of [line.providerKey, line.supplierPid, line.supplierSku]) {
    const key = digitsNoLeadingZeros(raw);
    if (key && CROCS_LIGHTNING_MCQUEEN_GTINS.has(key)) return true;
  }
  const title = `${line.productName ?? ""} ${line.description ?? ""}`;
  return /lightning\s*mcqueen/i.test(title) && /crocs/i.test(title);
}

/** STX_-listed Lightning McQueen: the buyer may purchase it. Auto-link stays off. */
export function isCrocsMcQueenStxPurchase(line: {
  productName?: string | null;
  description?: string | null;
  gtin?: string | null;
  providerKey?: string | null;
  supplierSku?: string | null;
  supplierPid?: string | null;
  supplierVariantId?: string | null;
}): boolean {
  if (!isCrocsLightningMcQueenLine(line)) return false;
  const hay = [line.providerKey, line.supplierPid, line.supplierSku, line.supplierVariantId]
    .map((v) => String(v ?? "").toUpperCase())
    .join(" ");
  return hay.includes("STX_");
}

/** True when the Galaxus line is the StockX (STX) supplier channel (vs TRM/GLD, etc.). */
export function isGalaxusStxSupplierLine(line: {
  supplierPid?: string | null;
  supplierVariantId?: string | null;
  providerKey?: string | null;
  gtin?: string | null;
  offerSupplierSku?: string | null;
  productName?: string | null;
  description?: string | null;
  supplierSku?: string | null;
}): boolean {
  // Listed as STX but buy-source override → treat as non-STX for auto-link / reserve.
  if (resolveGalaxusBuySourceOverride(line)) return false;
  if (isCrocsLightningMcQueenLine(line)) return false;
  if (isGalaxusGldSupplierLine(line)) return false;
  const supplierPid = String(line?.supplierPid ?? "").trim().toUpperCase();
  if (supplierPid.startsWith("STX_")) return true;
  const supplierVariantId = String(line?.supplierVariantId ?? "").trim().toLowerCase();
  if (supplierVariantId.startsWith("stx_")) return true;
  const providerKeyRaw = String(line?.providerKey ?? "").trim().toUpperCase();
  if (providerKeyRaw === "STX" || providerKeyRaw.startsWith("STX_")) return true;
  return false;
}

/** Golden / GLD dropship — not StockX. Stock file country is Switzerland. */
export function isGalaxusGldSupplierLine(line: {
  supplierPid?: string | null;
  supplierVariantId?: string | null;
  providerKey?: string | null;
  supplierSku?: string | null;
}): boolean {
  const supplierPid = String(line?.supplierPid ?? "").trim().toUpperCase();
  if (supplierPid.startsWith("GLD_") || supplierPid === "GLD") return true;
  const providerKey = String(line?.providerKey ?? "").trim().toUpperCase();
  if (providerKey.startsWith("GLD_") || providerKey === "GLD") return true;
  const supplierSku = String(line?.supplierSku ?? "").trim().toUpperCase();
  if (supplierSku.startsWith("GLD_")) return true;
  const supplierVariantId = String(line?.supplierVariantId ?? "").trim().toLowerCase();
  if (supplierVariantId.startsWith("golden:") || supplierVariantId.startsWith("gld:")) return true;
  return false;
}

/**
 * Galaxus offer / provider prefix:
 * - `THE_` — own in-stock (no StockX)
 * - `NER_` — partner in-stock (no StockX)
 * - `GLD_` / `golden:` — Golden dropship (manual order later; no StockX)
 */
export type GalaxusWarehouseStockHint = "MAISON" | "NER_STOCK" | "GOLDEN";

export function isTheWarehouseSupplierSku(sku: string | null | undefined): boolean {
  return /^THE_/i.test(String(sku ?? "").trim());
}

export function isNerWarehouseSupplierSku(sku: string | null | undefined): boolean {
  return /^NER_/i.test(String(sku ?? "").trim());
}

export function isGldWarehouseSupplierSku(sku: string | null | undefined): boolean {
  return /^GLD_/i.test(String(sku ?? "").trim()) || String(sku ?? "").trim().toUpperCase() === "GLD";
}

/** Galaxus offer SKU (NER_/THE_/GLD_ prefix or providerKey), not catalog style id. */
export function resolveGalaxusLineOfferSupplierSku(line: {
  supplierSku?: string | null;
  providerKey?: string | null;
}): string | null {
  const rawLineSku = String(line?.supplierSku ?? "").trim();
  const providerKey = String(line?.providerKey ?? "").trim();
  if (
    isTheWarehouseSupplierSku(rawLineSku) ||
    isNerWarehouseSupplierSku(rawLineSku) ||
    isGldWarehouseSupplierSku(rawLineSku)
  ) {
    return rawLineSku;
  }
  if (
    isTheWarehouseSupplierSku(providerKey) ||
    isNerWarehouseSupplierSku(providerKey) ||
    isGldWarehouseSupplierSku(providerKey)
  ) {
    return providerKey;
  }
  return rawLineSku || providerKey || null;
}

export function galaxusLineWarehouseStockHint(line: {
  supplierSku?: string | null;
  providerKey?: string | null;
  offerSupplierSku?: string | null;
  supplierPid?: string | null;
  supplierVariantId?: string | null;
  gtin?: string | null;
}): GalaxusWarehouseStockHint | null {
  const buyOverride = resolveGalaxusBuySourceOverride(line);
  if (buyOverride?.hint === "GOLDEN") return "GOLDEN";
  if (isGalaxusGldSupplierLine(line)) return "GOLDEN";
  const offer =
    String(line?.offerSupplierSku ?? "").trim() ||
    resolveGalaxusLineOfferSupplierSku({
      supplierSku: line.supplierSku,
      providerKey: line.providerKey,
    });
  if (!offer) return null;
  if (isTheWarehouseSupplierSku(offer)) return "MAISON";
  if (isNerWarehouseSupplierSku(offer)) return "NER_STOCK";
  if (isGldWarehouseSupplierSku(offer)) return "GOLDEN";
  return null;
}
