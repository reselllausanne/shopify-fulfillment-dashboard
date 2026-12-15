/**
 * Whether a scanned code may be written into OrderMatch.stockxAwb (the inbound StockX parcel number).
 * Only a real carrier number: never a code sent on the GTIN path, never a code the caller says not to keep (a
 * purchase tracking of another supplier), never a SKU / style code typed in the scan bar, never a product barcode
 * our catalogue knows. A check digit alone proves nothing (about 1 in 10 FedEx 12-digit numbers has a valid GTIN
 * check digit), so a numeric code is refused only when the catalogue knows it as a product barcode.
 */

export type PersistOpts = { gtinFulfill?: boolean; persistAwb?: boolean };

/** Shape only (pure): the code could be a carrier number. */
export function isPersistableAwbShape(code: string | null | undefined, opts: PersistOpts = {}): boolean {
  if (opts.gtinFulfill || opts.persistAwb === false) return false;
  const raw = String(code ?? "").trim().toUpperCase();
  if (!raw) return false;
  // A style code / SKU (letters, dash, digits) typed by hand: a carrier number has no dash.
  if (/-/.test(raw)) return false;
  // Carrier numbers are long: DHL 10+, UPS 1Z… 18, Swiss Post 18, FedEx 12+.
  return raw.replace(/\s+/g, "").length >= 9;
}

/** The written forms a barcode may have in the catalogue (with or without leading zeros, GTIN-12/13/14). */
export function gtinVariants(code: string): string[] {
  const d = String(code ?? "").replace(/\s+/g, "");
  if (!/^\d{8}$|^\d{12,14}$/.test(d)) return [];
  const core = d.replace(/^0+/, "");
  const out = new Set<string>([d, core]);
  for (const n of [12, 13, 14]) if (core.length <= n) out.add(core.padStart(n, "0"));
  return [...out].filter(Boolean);
}

/**
 * Shape first, then the catalogue: `isKnownGtin` answers whether one of the variants is a product barcode we know.
 * A catalogue that cannot be read keeps the code (the AWB backfill is a convenience, a lost FedEx number is not).
 */
export async function isPersistableScannedAwb(code: string | null | undefined, opts: PersistOpts, isKnownGtin: (variants: string[]) => Promise<boolean>): Promise<boolean> {
  if (!isPersistableAwbShape(code, opts)) return false;
  const variants = gtinVariants(String(code ?? ""));
  if (!variants.length) return true;
  try {
    return !(await isKnownGtin(variants));
  } catch {
    return true;
  }
}
