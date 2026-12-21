/**
 * Vinted monitor — what the page sends: cleaning a watch form, and turning what she typed or pasted (one search
 * per line, or Vinted links) into searches ready to save.
 */
import type { Prisma } from "@prisma/client";
import { pcktClient } from "@/pckt/client";
import { CONDITIONS, expandQueries, fold, guessCategory, matchModeOf, normSize, parseInput, queryFromTitle, searchLines } from "./core";
import { fetchRefPrices } from "./service";

function text(v: unknown, max: number): string {
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function money(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) && n >= 0 && n < 100_000 ? Math.round(n * 100) / 100 : null;
}

function list(v: unknown, max: number, each: (s: string) => string): string[] {
  const raw = Array.isArray(v) ? v : String(v ?? "").split(/[,;\n]+/);
  const out: string[] = [];
  for (const item of raw) {
    const s = each(String(item ?? "").trim());
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

const CONDITION_CODES = new Set<string>(CONDITIONS.map((c) => c.code));

export type WatchInput = Partial<{
  name: string;
  category: string | null;
  query: string;
  region: string;
  enabled: boolean;
  notify: boolean;
  matchMode: string;
  excludeWords: string[];
  sizes: string[];
  conditions: string[];
  minPrice: number | null;
  maxPrice: number | null;
  resaleMode: string;
  resalePrice: number | null;
  resalePercent: number;
  minProfit: number | null;
  stockxId: string | null;
  stockxSlug: string | null;
  sourceUrl: string | null;
}>;

/** Only the fields present in `body` are returned, cleaned. Throws a French message on a bad value. */
export function cleanWatchInput(body: Record<string, unknown>): WatchInput {
  const out: WatchInput = {};
  if ("name" in body) out.name = text(body.name, 80);
  if ("category" in body) out.category = text(body.category, 40) || null;
  if ("query" in body) {
    out.query = text(body.query, 120);
    if (expandQueries(out.query).length === 0) throw new Error("Écris au moins deux lettres à chercher.");
  }
  // She buys on vinted.fr, delivered in France: the storefront is not a choice.
  if ("region" in body) out.region = "FR";
  if ("enabled" in body) out.enabled = body.enabled === true;
  if ("notify" in body) out.notify = body.notify === true;
  if ("matchMode" in body) out.matchMode = matchModeOf(body.matchMode);
  if ("excludeWords" in body) out.excludeWords = list(body.excludeWords, 20, (s) => fold(s).slice(0, 40));
  if ("sizes" in body) out.sizes = list(body.sizes, 30, (s) => normSize(s).slice(0, 12));
  if ("conditions" in body) out.conditions = list(body.conditions, 5, (s) => (CONDITION_CODES.has(s) ? s : ""));
  if ("minPrice" in body) out.minPrice = money(body.minPrice);
  if ("maxPrice" in body) out.maxPrice = money(body.maxPrice);
  if ("resaleMode" in body) {
    const m = String(body.resaleMode ?? "").toUpperCase();
    out.resaleMode = m === "MANUAL" || m === "STOCKX" || m === "VINTED" ? m : "NONE";
  }
  if ("resalePrice" in body) out.resalePrice = money(body.resalePrice);
  if ("resalePercent" in body) {
    const n = Math.round(Number(body.resalePercent));
    out.resalePercent = Number.isFinite(n) ? Math.min(100, Math.max(10, n)) : 100;
  }
  if ("minProfit" in body) out.minProfit = money(body.minProfit);
  for (const k of ["stockxId", "stockxSlug", "sourceUrl"] as const) {
    if (k in body) out[k] = text(body[k], 500) || null;
  }
  return out;
}

function titleCase(s: string): string {
  return s.replace(/(^|[\s/])\p{L}/gu, (c) => c.toUpperCase());
}

export type WatchSeed = { name: string; query: string; category: string | null; maxPrice: number | null; minPrice: number | null; sourceUrl: string | null };

/**
 * What she typed or pasted → one search per line. A line can be words ("botte cavalière", "doudoune/puffer
 * patagonia"), a Vinted search link (its words and prices are kept) or a Vinted listing link (a search made from
 * its title, one pckt call).
 */
export async function seedsFromText(raw: string, max = 30): Promise<WatchSeed[]> {
  const seeds: WatchSeed[] = [];
  for (const line of searchLines(raw).slice(0, max)) {
    const parsed = parseInput(line);
    let query = "";
    let maxPrice: number | null = null;
    let minPrice: number | null = null;
    let sourceUrl: string | null = null;
    if (parsed.kind === "text") {
      query = parsed.query;
    } else if (parsed.kind === "vinted-search") {
      query = parsed.query;
      maxPrice = parsed.maxPrice;
      minPrice = parsed.minPrice;
      sourceUrl = parsed.url;
    } else if (parsed.kind === "vinted-item") {
      const res = await pcktClient().getVintedListing(parsed.itemId, { region: "FR", language: "FR" });
      const item = (res.item ?? {}) as Record<string, unknown>;
      const title = String(item.title ?? "").trim();
      if (!title) throw new Error("Cette annonce Vinted est introuvable (vendue ou supprimée ?).");
      const brand = String(((item.brand_dto ?? {}) as Record<string, unknown>).title ?? "").trim();
      query = queryFromTitle(title);
      if (brand && !fold(query).includes(fold(brand))) query = `${brand} ${query}`.trim();
      sourceUrl = parsed.url;
    } else {
      throw new Error("Colle un lien Vinted, ou écris ce que tu cherches.");
    }
    query = text(query.replace(/\([^)]*\)/g, " "), 120);
    if (expandQueries(query).length === 0) continue;
    if (seeds.some((s) => s.query.toLowerCase() === query.toLowerCase())) continue;
    seeds.push({ name: titleCase(query).slice(0, 80), query, category: guessCategory(query), maxPrice, minPrice, sourceUrl });
  }
  return seeds;
}

/** Database fields for a watch linked to a StockX product (reference prices fetched now). */
export async function stockxLinkData(idOrSlug: string, market: string): Promise<Prisma.VintedWatchUpdateInput> {
  const { ref, product } = await fetchRefPrices(idOrSlug, market);
  return {
    stockxId: product.id,
    stockxSlug: product.slug,
    stockxTitle: product.title,
    stockxSku: product.sku || null,
    stockxImage: product.image_url || null,
    refPrices: ref as unknown as Prisma.InputJsonValue,
  };
}
