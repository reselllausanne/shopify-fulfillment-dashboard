import { validateGtin } from "@/app/lib/normalize";

/**
 * Marketplace return helpers (offer SKU → barcode, return offer kind).
 *
 * The restock of a returned pair no longer happens here. The warehouse is the single stock: the pair is scanned at
 * the returns desk (/warehouse/returns), goes back on the shelves as our own pair (or the depositor's, at its price)
 * and asks for a look at its price on « Prix du stock ». Nothing writes manualLock / manualStock / manualPrice on the
 * STX SupplierVariant any more (the old 25 % cut and its locks are gone).
 */

export function extractGtinFromOfferSku(offerSku: string | null): string | null {
  if (!offerSku) return null;
  const parts = offerSku.split("_");
  if (parts.length < 2) return null;
  const candidate = parts.slice(1).join("_").trim();
  return validateGtin(candidate) ? candidate : null;
}

export function roundToCents(value: number | null): number | null {
  if (!Number.isFinite(value as number)) return null;
  return Math.round((value as number) * 100) / 100;
}

export type ReturnOfferKind = "STX" | "NER" | "OTHER";

export function classifyReturnOffer(offerSku: string | null | undefined): ReturnOfferKind {
  const value = String(offerSku ?? "").trim().toLowerCase();
  if (value.startsWith("stx_")) return "STX";
  if (value.startsWith("ner_") || value.startsWith("ner:")) return "NER";
  return "OTHER";
}

/** Where a returned pair is put back in stock now, for the screens that used to offer a restock button. */
export const RETURN_RESTOCK_MOVED_MESSAGE = "La remise en stock se fait à l'entrepôt : scanner la paire dans Retours (/warehouse/returns). Plus aucun prix ni stock n'est écrit d'ici.";
