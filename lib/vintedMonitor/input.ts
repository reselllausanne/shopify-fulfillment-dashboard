/**
 * Vinted monitor — what the page sends: cleaning a watch form, and turning a pasted link or words into a
 * ready-to-save suggestion (with StockX products to pick a price reference from).
 */
import type { Prisma } from "@prisma/client";
import { pcktClient } from "@/pckt/client";
import { CONDITIONS, parseInput, queryFromTitle, fold, normSize, type RefPrices } from "./core";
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
  strictWords: boolean;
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
  stockxTitle: string | null;
  stockxSku: string | null;
  stockxImage: string | null;
  sourceUrl: string | null;
}>;

/** Only the fields present in `body` are returned, cleaned. Throws a French message on a bad value. */
export function cleanWatchInput(body: Record<string, unknown>): WatchInput {
  const out: WatchInput = {};
  if ("name" in body) out.name = text(body.name, 80);
  if ("category" in body) out.category = text(body.category, 40) || null;
  if ("query" in body) {
    out.query = text(body.query, 120);
    if (out.query.length < 2) throw new Error("Écris au moins deux lettres à chercher.");
  }
  // She buys on vinted.fr, delivered in France: the storefront is not a choice.
  if ("region" in body) out.region = "FR";
  if ("enabled" in body) out.enabled = body.enabled === true;
  if ("strictWords" in body) out.strictWords = body.strictWords !== false;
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
  for (const k of ["stockxId", "stockxSlug", "stockxTitle", "stockxSku", "stockxImage", "sourceUrl"] as const) {
    if (k in body) out[k] = text(body[k], 500) || null;
  }
  return out;
}

export type StockxCandidate = { id: string; slug: string; title: string; sku: string | null; image: string | null; lowestAsk: number | null };

export type Suggestion = {
  kind: "vinted-item" | "vinted-search" | "stockx" | "text";
  name: string;
  query: string;
  region: string;
  minPrice: number | null;
  maxPrice: number | null;
  sourceUrl: string | null;
  note: string | null;
  /** Set when a StockX link was pasted: the reference is already chosen. */
  stockx: (StockxCandidate & { refPrices: RefPrices }) | null;
  candidates: StockxCandidate[];
  currency: string;
};

/**
 * StockX products matching the words. The KicksDB-compatible search is the one that ranks by relevance (the cached
 * catalog search returns loosely related products, and only answers for the US and DE markets).
 */
async function findStockxCandidates(query: string, market: string): Promise<StockxCandidate[]> {
  if (query.length < 3) return [];
  try {
    const res = await pcktClient().searchKdb(query, { market, limit: 6 });
    return (res.data ?? [])
      .filter((r) => r && typeof r.id === "string" && typeof r.slug === "string")
      .slice(0, 6)
      .map((r) => ({
        id: String(r.id),
        slug: String(r.slug),
        title: String(r.title ?? r.slug),
        sku: r.sku ? String(r.sku) : null,
        image: r.image ? String(r.image) : r.image_url ? String(r.image_url) : null,
        lowestAsk: Number(r.min_price) > 0 ? Number(r.min_price) : null,
      }));
  } catch {
    return [];
  }
}

function titleCase(s: string): string {
  return s.replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase());
}

/**
 * A pasted link or a few words → a watch she only has to confirm. `withStockx` also looks the words up on StockX
 * (asked only when she picks a StockX price reference: most of her searches are second-hand goods StockX ignores).
 */
export async function suggestFrom(raw: string, market: string, currency: string, withStockx = false): Promise<Suggestion> {
  const parsed = parseInput(raw);
  const stockxCandidates = withStockx ? findStockxCandidates : async () => [] as StockxCandidate[];
  const base: Suggestion = { kind: parsed.kind, name: "", query: "", region: "FR", minPrice: null, maxPrice: null, sourceUrl: null, note: null, stockx: null, candidates: [], currency };

  if (parsed.kind === "stockx") {
    const { ref, product } = await fetchRefPrices(parsed.slug, market);
    const query = queryFromTitle(product.title);
    return {
      ...base,
      name: product.title.slice(0, 80),
      query,
      sourceUrl: parsed.url,
      note: "Les vendeurs Vinted n'écrivent pas le nom officiel : garde seulement les mots qu'ils utilisent vraiment (ex. « dunk low panda »).",
      stockx: { id: product.id, slug: product.slug, title: product.title, sku: product.sku || null, image: product.image_url || null, lowestAsk: ref.fallback, refPrices: ref },
    };
  }

  if (parsed.kind === "vinted-item") {
    const res = await pcktClient().getVintedListing(parsed.itemId, { region: parsed.region, language: "FR" });
    const item = (res.item ?? {}) as Record<string, unknown>;
    const title = String(item.title ?? "").trim();
    if (!title) throw new Error("Cette annonce Vinted est introuvable (vendue ou supprimée ?).");
    const brand = String(((item.brand_dto ?? {}) as Record<string, unknown>).title ?? "").trim();
    let query = queryFromTitle(title);
    if (brand && !fold(query).includes(fold(brand))) query = `${brand} ${query}`.trim();
    return {
      ...base,
      name: titleCase(query).slice(0, 80),
      query,
      sourceUrl: parsed.url,
      note: "Recherche créée à partir du titre de l'annonce : corrige les mots si besoin.",
      candidates: await stockxCandidates(query, market),
    };
  }

  if (parsed.kind === "vinted-search") {
    if (!parsed.query) throw new Error("Ce lien Vinted ne contient pas de mots recherchés. Écris les mots à chercher.");
    return {
      ...base,
      name: titleCase(parsed.query).slice(0, 80),
      query: parsed.query,
      minPrice: parsed.minPrice,
      maxPrice: parsed.maxPrice,
      sourceUrl: parsed.url,
      note: parsed.ignoredFilters ? "Les filtres du lien (marque, catégorie, taille) ne sont pas repris : règle la taille et l'état ici." : null,
      candidates: await stockxCandidates(parsed.query, market),
    };
  }

  if (parsed.query.length < 2) throw new Error("Colle un lien Vinted ou StockX, ou écris ce que tu cherches.");
  return { ...base, name: titleCase(parsed.query).slice(0, 80), query: parsed.query, candidates: await stockxCandidates(parsed.query, market) };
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
