import type { ShippingRow } from "@/lib/warehouse/shipping";

/**
 * Typed search over the open orders already on screen: instant, no server. A code is compared without spaces,
 * dashes or case (« dd1391 100 » finds DD1391-100, « u1906 » finds U1906980); several words must all be found.
 */

type Searchable = Pick<ShippingRow, "orderRef" | "productName" | "sizeLabel" | "gtin" | "sku" | "customerName" | "tracking" | "supplierRef"> &
  Partial<Pick<ShippingRow, "channelOrderId" | "styleCode" | "pair">>;

/** Lower case, accents gone, letters and digits only. */
export const squash = (v: unknown): string =>
  String(v ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");

/** The words of a search, each squashed; empty when nothing searchable was typed. */
export const searchTokens = (q: string): string[] => q.trim().split(/\s+/).map(squash).filter(Boolean);

/** Codes first (they rank), then the words around them. */
const codesOf = (r: Searchable): string[] => [r.styleCode, r.sku, r.orderRef, r.channelOrderId, r.gtin, r.tracking, r.supplierRef, r.pair?.shortRef].map(squash).filter(Boolean);
const wordsOf = (r: Searchable): string[] => [r.productName, r.sizeLabel, r.customerName, r.pair?.locationCode, r.pair?.locationShortCode].map(squash).filter(Boolean);

/** Everything a row can be found by, squashed, one field per word (a search word never spans two fields). */
export const haystackOf = (r: Searchable): string => [...codesOf(r), ...wordsOf(r)].join(" ");

/** Pure: whether a row answers every word of the search (no words: every row). */
export function rowMatches(r: Searchable, tokens: string[], haystack: string = haystackOf(r)): boolean {
  return tokens.every((t) => haystack.includes(t));
}

/**
 * Pure: how well a matching row answers, lower is better. 0: a code equals the search; 1: a code starts with it;
 * 2: found elsewhere.
 */
export function matchRank(r: Searchable, tokens: string[]): number {
  if (tokens.length !== 1) return 2;
  const t = tokens[0];
  const codes = codesOf(r);
  if (codes.some((c) => c === t)) return 0;
  if (codes.some((c) => c.startsWith(t))) return 1;
  return 2;
}

/** A typed text worth an instant search: two characters at least, and not a barcode or parcel number on its way in. */
export function isQuickQuery(q: string): boolean {
  const v = q.trim();
  if (squash(v).length < 2) return false;
  if (/^\d{9,}$/.test(v)) return false;
  return true;
}
