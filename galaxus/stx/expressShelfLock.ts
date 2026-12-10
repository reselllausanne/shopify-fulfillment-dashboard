import { calcGalaxusStxSellFromSourceCost } from "@/galaxus/exports/pricing";
import { publishStxStockFromAsks } from "@/galaxus/stx/stockPublish";
import { gtinDigitsEqual } from "@/galaxus/stx/physicalImport";

/**
 * Galaxus express shelf for a handful of StockX products.
 *
 * While `manualStock` > 0 the feed publishes that qty at a locked incl-VAT shelf,
 * DirectDelivery (express). StockX sync keeps the live lanes. When the qty hits 0
 * the same product stays listed on normal delivery (no DD) at the StockX standard
 * price. `manualLock` stays false so the nightly sync can refresh that price.
 */

const GALAXUS_VAT = 0.081;

export type ExpressShelfSku = {
  /** Every GTIN width KickDB might store (EAN-13 and UPC-A). */
  gtins: string[];
  title: string;
  slug: string;
  shelfInclVatChf: number;
  qty: number;
};

export const EXPRESS_SHELF_LOCKS: ExpressShelfSku[] = [
  {
    // KickDB on the StockX slug: UPC, zero-padded UPC, JP EAN-13.
    gtins: ["711719072676", "0711719072676", "4948872417518"],
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition Black",
    slug: "sony-playstation-5-controller-grand-theft-auto-edition-black",
    shelfInclVatChf: 189,
    qty: 2,
  },
  {
    gtins: ["711719072683", "0711719072683", "4948872417495"],
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition White",
    slug: "sony-playstation-5-controller-grand-theft-auto-edition-white",
    shelfInclVatChf: 189,
    qty: 2,
  },
];

export function expressShelfProviderKeys(sku: ExpressShelfSku): string[] {
  return sku.gtins.map((gtin) => `STX_${gtin}`);
}

export function expressShelfPurchaseExVat(shelfInclVatChf: number): number {
  return Math.round((shelfInclVatChf / (1 + GALAXUS_VAT)) * 100) / 100;
}

export function findExpressShelfLock(input: {
  providerKey?: string | null;
  gtin?: string | null;
}): ExpressShelfSku | null {
  const key = String(input.providerKey ?? "")
    .trim()
    .toUpperCase();
  const gtin = String(input.gtin ?? "").trim();
  for (const sku of EXPRESS_SHELF_LOCKS) {
    if (key && expressShelfProviderKeys(sku).includes(key)) return sku;
    if (gtin && sku.gtins.some((candidate) => gtinDigitsEqual(candidate, gtin))) return sku;
  }
  return null;
}

function toIntOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) ? n : null;
}

export type ExpressShelfFeed =
  | {
      mode: "express";
      stock: number;
      purchaseExVat: number;
      srpInclVat: number;
    }
  | {
      mode: "standard";
      purchaseExVat: number | null;
      srpInclVat: number | null;
      standardAsks: number | null;
    };

export function readExpressShelfStandardAsks(note: unknown): number | null {
  if (typeof note !== "string" || !note.trim()) return null;
  try {
    const parsed = JSON.parse(note) as { expressShelfLock?: unknown; standardAsks?: unknown };
    if (parsed?.expressShelfLock !== true) return null;
    if (parsed.standardAsks == null || parsed.standardAsks === "") return null;
    const n = Number(parsed.standardAsks);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
  } catch {
    return null;
  }
}

export function mergeExpressShelfNote(existing: string | null | undefined, standardAsks: number): string {
  let base: Record<string, unknown> = {};
  if (existing && existing.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(existing) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") base = parsed;
    } catch {
      base = {};
    }
  }
  base.expressShelfLock = true;
  base.standardAsks = Math.max(0, Math.floor(standardAsks));
  return JSON.stringify(base);
}

/**
 * null = this row is not an enrolled shelf (manualStock unset).
 * express = locked qty still left. standard = those units are sold; publish StockX standard.
 */
export function resolveExpressShelfFeed(input: {
  providerKey?: string | null;
  gtin?: string | null;
  manualStock?: unknown;
  standardBuyPrice?: unknown;
  standardSuggestedRetailInclVat?: unknown;
  standardAsks?: number | null;
  deliveryType?: string | null;
  variantStock?: unknown;
}): ExpressShelfFeed | null {
  const sku = findExpressShelfLock(input);
  if (!sku) return null;
  const remainingRaw = toIntOrNull(input.manualStock);
  if (remainingRaw == null) return null;
  const remaining = Math.max(0, remainingRaw);
  if (remaining > 0) {
    return {
      mode: "express",
      stock: Math.min(remaining, sku.qty),
      purchaseExVat: expressShelfPurchaseExVat(sku.shelfInclVatChf),
      srpInclVat: sku.shelfInclVatChf,
    };
  }
  const buy = Number(input.standardBuyPrice);
  const purchaseExVat =
    Number.isFinite(buy) && buy > 0 ? calcGalaxusStxSellFromSourceCost(buy) : null;
  const srp = Number(input.standardSuggestedRetailInclVat);
  const asks =
    input.standardAsks == null
      ? null
      : Math.max(0, Math.floor(Number(input.standardAsks)));
  return {
    mode: "standard",
    purchaseExVat,
    srpInclVat: Number.isFinite(srp) && srp > 0 ? srp : null,
    standardAsks: asks != null && Number.isFinite(asks) ? asks : null,
  };
}

/** Qty the stock file should publish for a shelf decision. */
export function expressShelfPublishedStock(
  feed: ExpressShelfFeed,
  input: { deliveryType?: string | null; computedStock: number }
): number {
  if (feed.mode === "express") return feed.stock;
  if (feed.standardAsks != null) return publishStxStockFromAsks(feed.standardAsks);
  return Math.max(0, Math.floor(input.computedStock));
}

export function nextExpressShelfQty(current: number, delta: number, cap: number): number {
  const next = Math.floor(current) + Math.trunc(delta);
  return Math.max(0, Math.min(cap, next));
}

/** Direct Galaxus orders buy express. Warehouse (normal) orders buy the StockX standard lane. */
export function desiredLaneForExpressShelfOrder(
  deliveryType: string | null | undefined
): "EXPRESS" | "STANDARD" | null {
  const dt = String(deliveryType ?? "").trim().toLowerCase();
  if (dt === "direct_delivery") return "EXPRESS";
  if (dt === "warehouse_delivery") return "STANDARD";
  return null;
}
