import { sizeValue } from "./message";

/**
 * Sizes of a model to restock, from the site and the StockX catalogue (see restockCatalog.ts). Pure and client-safe:
 * the order page merges them with the warehouse stock the same way.
 */

export type CatalogSize = {
  /** Stable pick key: the Shopify variant, else the StockX size. */
  key: string;
  sizeLabel: string;
  gtin: string | null;
  sku: string | null;
  /** On a product page of the site; false = only in the StockX catalogue. */
  onSite: boolean;
};

export type CatalogProduct = {
  key: string;
  title: string;
  /** ACTIVE / DRAFT / ARCHIVED on the site, null when only StockX knows it. */
  status: string | null;
  imageUrl: string | null;
  styleCode: string | null;
  sizes: CatalogSize[];
};

const APPAREL = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL"];
export const squash = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");
/** Barcode without leading zeros (UPC-A, EAN-13 and GTIN-14 of one size compare equal). */
export const gtinKey = (v: unknown) => digits(v).replace(/^0+/, "");
export const cleanGtin = (v: unknown): string | null => {
  const d = digits(v);
  return d.length >= 8 && d.length <= 14 ? d : null;
};

/** Pure: the Shopify product search for a filter, a barcode or a style code; null when there is nothing to look for. */
export function catalogSearchQuery(input: { q?: string | null; gtin?: string | null; style?: string | null }): string | null {
  const gtin = cleanGtin(input.gtin);
  if (gtin) return `barcode:${gtin}`;
  const style = squash(input.style).replace(/[^A-Za-z0-9 \-]/g, "");
  if (style.length >= 4) return `sku:${style}*`;
  const q = squash(input.q);
  if (/^\d{8,14}$/.test(q)) return `barcode:${q}`;
  const text = squash(q.replace(/[:()"'\\*]/g, " "));
  return text.length >= 2 ? text.slice(0, 120) : null;
}

/** Pure: "EU 42" → "42", "US XXS" → "XXS", "2XL" → "XXL": the same size read the same way on both sources. */
export function catalogSizeKey(label: string | null | undefined): string {
  const s = squash(label).toUpperCase().replace(/^(EU|US)\s+/, "");
  const multi = /^([2-3])XL$/.exec(s);
  if (multi) return `${"X".repeat(Number(multi[1]) - 1)}XL`;
  return s;
}

/** Pure: the size of a StockX catalogue row as the site writes it (EU number for shoes, the word for clothes). */
export function stockxSizeLabel(sizeEu: string | null | undefined, sizeUs: string | null | undefined): string | null {
  const eu = squash(sizeEu).replace(/^EU\s+/i, "");
  if (eu) return eu;
  const us = squash(sizeUs);
  if (!us) return null;
  const word = us.replace(/^US\s+/i, "").toUpperCase();
  return APPAREL.includes(word) ? word : us;
}

/** Pure: "192SU242051F-XS" → "192SU242051F"; a generated id (uuid-…-L) is no style code. */
export function styleFromSku(sku: string | null | undefined, sizeLabel: string | null | undefined): string | null {
  let s = squash(sku);
  const size = squash(sizeLabel);
  if (size && s.toUpperCase().endsWith(`-${size.toUpperCase()}`)) s = s.slice(0, -(size.length + 1));
  s = s.trim();
  if (!s || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return null;
  return /^[A-Za-z0-9][A-Za-z0-9 \-]{3,40}$/.test(s) ? s.toUpperCase() : null;
}

export type StockxRow = { styleId: string; name: string | null; imageUrl: string | null; variantId: string; sizeUs: string | null; sizeEu: string | null; gtin: string | null };

/** Pure: the StockX sizes a product page lacks (same barcode or same size already there are kept once). */
export function addStockxSizes(sizes: CatalogSize[], rows: StockxRow[]): CatalogSize[] {
  const out = [...sizes];
  const gtins = new Set(out.map((s) => gtinKey(s.gtin)).filter(Boolean));
  const labels = new Set(out.map((s) => catalogSizeKey(s.sizeLabel)));
  for (const r of rows) {
    const label = stockxSizeLabel(r.sizeEu, r.sizeUs);
    if (!label) continue;
    const g = gtinKey(r.gtin);
    if ((g && gtins.has(g)) || labels.has(catalogSizeKey(label))) continue;
    out.push({ key: `stx:${r.variantId}`, sizeLabel: label, gtin: cleanGtin(r.gtin), sku: r.styleId, onSite: false });
    if (g) gtins.add(g);
    labels.add(catalogSizeKey(label));
  }
  return out.sort((a, b) => sizeValue(a.sizeLabel) - sizeValue(b.sizeLabel) || a.sizeLabel.localeCompare(b.sizeLabel));
}

/**
 * Pure: the model's code without the size some warehouse articles carry in it ("ID2064-36-2-3" for EU 36 2/3,
 * "BQ5453-001-23.5" for 23.5), so every size of one model lands in one card.
 */
export function modelCode(styleCode: string | null | undefined, sizeLabel: string | null | undefined): string | null {
  const s = squash(styleCode).toUpperCase();
  if (!s) return null;
  const size = squash(sizeLabel).toUpperCase().replace(/^(EU|US)\s+/, "");
  if (!size) return s;
  const forms = new Set([size, size.replace(/\s+/g, "-").replace(/\//g, "-"), size.replace(/\s+/g, ""), size.replace(/[.,]/g, "-")]);
  for (const f of forms) if (f && s.length > f.length + 1 && s.endsWith(`-${f}`)) return s.slice(0, -(f.length + 1));
  return s;
}
