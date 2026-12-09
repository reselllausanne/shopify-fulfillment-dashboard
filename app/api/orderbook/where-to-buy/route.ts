import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { googleShoppingSource } from "@/market-pricing/sources/googleShopping";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type WhereToBuyOffer = { seller: string | null; title: string | null; priceChf: number | null; url: string | null; isSelf: boolean };
export type WhereToBuyResult =
  | { ok: true; offers: WhereToBuyOffer[]; query: string; cached: boolean; at: string; /** Listings Google returned that do not look like this article. */ dropped: number }
  | { ok: false; error: string };

const TTL_MS = 60 * 60_000;
const cache = new Map<string, { at: number; offers: WhereToBuyOffer[]; query: string; dropped: number }>();
const OUR_NAMES = ["Resell Lausanne", "resell-lausanne", "resell lausanne"];

const STOP = new Set(["the", "and", "for", "with", "women", "womens", "men", "mens", "unisex", "kids", "gs", "ps", "td", "size", "taille", "new", "neuf", "eu", "us", "uk"]);

/** Words that tell one article from another: lower case, no accents, no size or gender in parentheses. */
export function articleWords(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/'s\b/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOP.has(t));
}

/**
 * Does the listing look like our article? Google Shopping answers a barcode with anything, so the title must
 * carry the brand (first word) and at least half of the other words of the name.
 */
export function looksLikeArticle(name: string, title: string | null | undefined): boolean {
  const want = articleWords(name);
  if (!want.length) return true;
  const have = new Set(articleWords(title ?? ""));
  if (!have.size) return false;
  const hits = want.filter((w) => have.has(w)).length;
  return have.has(want[0]) && hits >= Math.min(want.length, Math.max(2, Math.ceil(want.length / 2)));
}

/**
 * Where else a pair can be bought when StockX has none: the shops Google Shopping lists for the name, else for
 * the barcode, keeping only listings that look like the article. Proposals only; a person decides, checks the
 * size, and enters the purchase. One search an hour per article.
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const url = new URL(req.url);
  const gtin = String(url.searchParams.get("gtin") ?? "").replace(/\D/g, "");
  const name = String(url.searchParams.get("q") ?? "").trim().slice(0, 160);
  if (!gtin && !name) return NextResponse.json({ ok: false, error: "Code-barres ou nom manquant." }, { status: 400 });
  if (!googleShoppingSource.isEnabled()) return NextResponse.json({ ok: false, error: "Recherche de boutiques non configurée sur ce serveur (clé SerpAPI absente)." }, { status: 503 });

  const key = `${gtin}|${name.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) {
    return NextResponse.json({ ok: true, offers: hit.offers, query: hit.query, cached: true, at: new Date(hit.at).toISOString(), dropped: hit.dropped } satisfies WhereToBuyResult, { headers: { "Cache-Control": "no-store" } });
  }
  try {
    const cleanName = name.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
    // The name first (Google knows articles by name), the barcode as a second chance.
    const attempts: Array<{ gtin: string; term: string; label: string }> = [];
    if (cleanName) attempts.push({ gtin: "", term: cleanName, label: cleanName });
    if (gtin) attempts.push({ gtin, term: "", label: gtin });
    let offers: WhereToBuyOffer[] = [];
    let dropped = 0;
    let query = attempts[0]?.label ?? gtin;
    for (const a of attempts) {
      const r = await googleShoppingSource.lookup({ gtin: a.gtin, title: cleanName || null, brand: null, category: "sneakers", queryTerm: a.term, selfSellerNames: OUR_NAMES });
      if (!r.ok) return NextResponse.json({ ok: false, error: r.error ?? "Recherche impossible pour le moment." }, { status: 502 });
      const kept = r.offers.filter((o) => !cleanName || looksLikeArticle(cleanName, o.title));
      dropped += r.offers.length - kept.length;
      if (kept.length) {
        query = a.label;
        offers = kept
          .map((o) => ({ seller: o.seller, title: o.title ?? null, priceChf: o.priceChf, url: o.productUrl, isSelf: Boolean(o.isSelf) }))
          .sort((x, y) => (x.priceChf ?? Infinity) - (y.priceChf ?? Infinity))
          .slice(0, 20);
        break;
      }
    }
    cache.set(key, { at: Date.now(), offers, query, dropped });
    return NextResponse.json({ ok: true, offers, query, cached: false, at: new Date().toISOString(), dropped } satisfies WhereToBuyResult, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
