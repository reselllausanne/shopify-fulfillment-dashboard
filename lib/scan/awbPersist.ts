import { isValidGtinChecksum } from "@/lib/warehouse/codes";

/**
 * Whether a scanned code may be written into OrderMatch.stockxAwb (the inbound StockX parcel number).
 * Only a real carrier number: never a product barcode (EAN/UPC/GTIN-14 with a valid check digit), never a code
 * sent on the GTIN path, never a SKU or a style code typed in the scan bar. Writing a barcode there makes the next
 * scan of that model hit this one order as if it were its parcel.
 */
export function isPersistableScannedAwb(code: string | null | undefined, opts: { gtinFulfill?: boolean } = {}): boolean {
  if (opts.gtinFulfill) return false;
  const raw = String(code ?? "").trim().toUpperCase();
  if (!raw) return false;
  const digits = raw.replace(/\s+/g, "");
  if (/^\d+$/.test(digits) && isValidGtinChecksum(digits)) return false;
  // A style code / SKU (letters, dash, digits) typed by hand: a carrier number has no dash.
  if (/-/.test(raw)) return false;
  // Carrier numbers are long: DHL 10+, UPS 1Z… 18, Swiss Post 18, FedEx 12+.
  return raw.replace(/\s+/g, "").length >= 9;
}
