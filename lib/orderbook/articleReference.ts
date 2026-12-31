/**
 * The maker's reference of an article (style and colour), the one word every serious shop writes the same way.
 * 2026-12-30, #8265: the Saint Laurent Bump 757319 00NAE 9051 has no barcode in our catalogue, so only its StockX name
 * was searched and no shop came out; its reference gives eight shops at once. StockX writes it glued
 * ("75731900NAE9051"), which neither Google nor GOAT find.
 */

/** Saint Laurent, Gucci, Balenciaga, Bottega Veneta, Alexander McQueen: 6 digits, 5 characters, 4 digits. */
const KERING = /^(\d{6})([A-Z0-9]{5})(\d{4})$/;

/** Pure: letters and digits only, upper case: "757319-00NAE-9051" and "757319 00nae 9051" are the same reference. */
export const referenceKey = (raw: string | null | undefined): string => String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Pure: the reference as shops write it: "75731900NAE9051" → "757319 00NAE 9051"; any other one unchanged. */
export function spacedReference(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  const m = KERING.exec(referenceKey(s));
  return m ? `${m[1]} ${m[2]} ${m[3]}` : s;
}

/**
 * Pure: the references in a sku of ours ("JR4743-43 1/3", "687995WIC939061/687995WIDN59061-38"), without its size.
 * Empty for a generated id, a supplier key (STX_…) or anything too short to name one article.
 */
export function referencesOf(sku: string | null | undefined, sizeLabel: string | null | undefined): string[] {
  let s = String(sku ?? "").trim();
  if (!s || /^[a-z]{2,4}_/i.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return [];
  const size = String(sizeLabel ?? "").trim();
  if (size && s.toUpperCase().endsWith(`-${size.toUpperCase()}`)) s = s.slice(0, -(size.length + 1));
  const out = s.split("/").map((p) => p.trim()).filter((p) => { const k = referenceKey(p); return k.length >= 6 && k.length <= 20 && /\d{3}/.test(k); });
  return [...new Map(out.map((p) => [referenceKey(p), p])).values()];
}

/** Pure: is one of these references written in this text, alone (never inside a longer code)? */
export function hasReference(text: string | null | undefined, refs: readonly string[]): boolean {
  const hay = String(text ?? "").toUpperCase();
  return refs.some((r) => {
    const parts = spacedReference(r).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
    return parts.length > 0 && new RegExp(`(?<![A-Z0-9])${parts.join("[^A-Z0-9]{0,3}")}(?![A-Z0-9])`).test(hay);
  });
}

type VariantDb = { supplierVariant: { findFirst(args: object): Promise<{ supplierSku: string | null } | null> } };

/**
 * The sku that carries the reference: the unit's own, else the one of the StockX catalogue for its barcode (a Galaxus
 * line only has our key, "STX_0195…"). Best effort: a database that does not answer leaves the search without it.
 */
export async function skuWithReference(db: VariantDb, input: { sku?: string | null; gtin?: string | null; size?: string | null }): Promise<string | null> {
  const own = input.sku ?? null;
  if (referencesOf(own, input.size).length) return own;
  const digits = String(input.gtin ?? "").replace(/\D/g, "");
  if (digits.length < 11) return own;
  const bare = digits.replace(/^0+/, "");
  const forms = [...new Set([digits, bare, bare.padStart(12, "0"), bare.padStart(13, "0"), bare.padStart(14, "0")])];
  const v = await db.supplierVariant
    .findFirst({ where: { gtin: { in: forms }, supplierVariantId: { startsWith: "stx_" }, supplierSku: { not: null } }, select: { supplierSku: true } })
    .catch(() => null);
  return v?.supplierSku && referencesOf(v.supplierSku, null).length ? v.supplierSku : own;
}
