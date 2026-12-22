import { gtinEquals } from "@/shopify/restock/gtinNormalize";
import type { SearchResult } from "@/shopify/restock/findBrandPageByGtin";

/**
 * A shop page that publishes schema.org Product / ProductGroup: the barcode of THIS size,
 * the size label, the photo, a readable name. Used when Google only names a foreign shop title.
 */

export type PageVariant = {
  gtin: string;
  name: string;
  brand: string | null;
  styleCode: string | null;
  colorway: string | null;
  sizeLabel: string | null;
  imageUrl: string | null;
};

const SIZE_QUERY = /[?&]size=([a-z0-9]+)/i;
const APPAREL = /^(xxs|xs|s|m|l|xl|xxl|2xl|3xl|4xl)$/i;

function asArray<T>(v: T | T[] | null | undefined): T[] {
  return v == null ? [] : Array.isArray(v) ? v : [v];
}

function text(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number") return String(v);
  if (v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string") {
    const n = String((v as { name: string }).name).trim();
    return n || null;
  }
  return null;
}

function firstImage(v: unknown): string | null {
  for (const item of asArray(v as string | string[] | null)) {
    if (typeof item === "string" && /^https?:\/\//.test(item)) return item;
    if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
      const url = String((item as { url: string }).url);
      if (/^https?:\/\//.test(url)) return url;
    }
  }
  return null;
}

function jsonLdBlocks(html: string): unknown[] {
  const out: unknown[] = [];
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      out.push(JSON.parse(m[1].trim()));
    } catch {
      // Broken shop markup: skip that block.
    }
  }
  return out;
}

function walk(node: unknown, visit: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  visit(o);
  if (o["@graph"]) walk(o["@graph"], visit);
  if (o.hasVariant) walk(o.hasVariant, visit);
}

function sizeFromUrl(url: string | null): string | null {
  if (!url) return null;
  const m = SIZE_QUERY.exec(url);
  if (!m) return null;
  const raw = m[1].toUpperCase();
  return APPAREL.test(raw) ? raw : raw;
}

function offerUrl(offers: unknown): string | null {
  for (const offer of asArray(offers as Record<string, unknown> | Record<string, unknown>[] | null)) {
    if (!offer || typeof offer !== "object") continue;
    const url = text((offer as Record<string, unknown>).url);
    if (url) return url;
  }
  return null;
}

/** Drop shop-language prefixes and the size stuffed into the title. */
export function cleanRetailName(name: string, brand: string | null, colorway: string | null): string {
  let out = name.replace(/\s+/g, " ").trim();
  out = out.replace(/^(?:šortky|sortky|shorts|kraťasy|kratasy)\s+/i, "");
  out = out.replace(/\s+ve[lľ]kos[tť]\s+\S+$/i, "");
  out = out.replace(/\s+[A-Z]{1,2}\d{4,5}-\d{3}\b/gi, "");
  out = out.replace(/\s{2,}/g, " ").trim();
  if (brand && !out.toLowerCase().startsWith(brand.toLowerCase())) out = `${brand} ${out}`;
  if (colorway && !out.toLowerCase().includes(colorway.toLowerCase())) out = `${out} ${colorway}`;
  return out.replace(/\s+/g, " ").trim();
}

function styleCodeOf(...values: unknown[]): string | null {
  for (const value of values) {
    const raw = text(value);
    if (raw && /[A-Za-z]/.test(raw) && /\d/.test(raw)) return raw.toUpperCase();
  }
  return null;
}

function colorLabel(raw: string | null): string | null {
  if (!raw) return null;
  const map: Record<string, string> = { white: "White", black: "Black", blue: "Blue", red: "Red", green: "Green" };
  return map[raw.toLowerCase()] ?? raw;
}

/** Every sized barcode published on the page. */
export function variantsFromProductHtml(html: string): PageVariant[] {
  const out: PageVariant[] = [];
  const seen = new Set<string>();
  for (const block of jsonLdBlocks(html)) {
    let groupName: string | null = null;
    let groupBrand: string | null = null;
    let groupStyle: string | null = null;
    let groupColor: string | null = null;
    let groupImage: string | null = null;
    walk(block, (o) => {
      const types = asArray(o["@type"] as string | string[] | undefined).map(String);
      if (types.some((t) => /ProductGroup/i.test(t))) {
        groupName = text(o.name) ?? groupName;
        groupBrand = text(o.brand) ?? groupBrand;
        groupStyle = text(o.productID) ?? text(o.sku) ?? text(o.mpn) ?? groupStyle;
        groupColor = text(o.color) ?? groupColor;
        groupImage = firstImage(o.image) ?? groupImage;
      }
    });
    walk(block, (o) => {
      const gtin = text(o.gtin) ?? text(o.gtin12) ?? text(o.gtin13) ?? text(o.gtin14);
      if (!gtin || !/^\d{8,14}$/.test(gtin)) return;
      const key = gtin.replace(/^0+/, "");
      if (seen.has(key)) return;
      seen.add(key);
      const url = offerUrl(o.offers) ?? text(o.url);
      const brand = text(o.brand) ?? groupBrand;
      const colorway = colorLabel(text(o.color) ?? groupColor);
      const rawName = text(o.name) ?? groupName ?? "";
      out.push({
        gtin,
        name: cleanRetailName(rawName, brand, colorway),
        brand,
        styleCode: styleCodeOf(o.mpn, groupStyle, o.sku, o.productID),
        colorway,
        sizeLabel: text(o.size) ?? sizeFromUrl(url),
        imageUrl: firstImage(o.image) ?? groupImage,
      });
    });
  }
  return out;
}

export function variantForGtin(html: string, gtin: string): PageVariant | null {
  return variantsFromProductHtml(html).find((v) => gtinEquals(v.gtin, gtin)) ?? null;
}

const PAGE_BUDGET_MS = 4_000;

/** 11teamsports.ie is Cloudflare-blocked from the warehouse server; the .sk shop serves the same product path. */
export function fetchableShopUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "11teamsports.ie" || u.hostname === "www.11teamsports.ie") u.hostname = "11teamsports.sk";
    return u.toString();
  } catch {
    return url;
  }
}

export async function fetchShopHtml(url: string): Promise<string | null> {
  const target = fetchableShopUrl(url);
  try {
    const res = await fetch(target, {
      headers: { Accept: "text/html", "User-Agent": "Mozilla/5.0 ResellLausanneWarehouse/1.0" },
      signal: AbortSignal.timeout(PAGE_BUDGET_MS),
      redirect: "follow",
    });
    if (!res.ok) return null;
    const html = await res.text();
    return html.length > 500 ? html : null;
  } catch {
    return null;
  }
}

export function productLinks(results: SearchResult[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    try {
      const host = new URL(r.link).hostname.toLowerCase();
      if (/(^|\.)(google|facebook|instagram|youtube|bing)\./.test(host)) continue;
      if (!out.includes(r.link)) out.push(r.link);
    } catch {
      // Ignore a result without a usable URL.
    }
    if (out.length >= 4) break;
  }
  return out;
}
