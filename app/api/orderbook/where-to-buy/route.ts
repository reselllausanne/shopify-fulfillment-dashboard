import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { googleShoppingSource } from "@/market-pricing/sources/googleShopping";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type WhereToBuyOffer = { seller: string | null; priceChf: number | null; url: string | null; isSelf: boolean };
export type WhereToBuyResult = { ok: true; offers: WhereToBuyOffer[]; query: string; cached: boolean; at: string } | { ok: false; error: string };

const TTL_MS = 60 * 60_000;
const cache = new Map<string, { at: number; offers: WhereToBuyOffer[]; query: string }>();
const OUR_NAMES = ["Resell Lausanne", "resell-lausanne", "resell lausanne"];

/**
 * Where else a pair can be bought when StockX has none: the shops Google Shopping lists for the barcode, or
 * for the name. Proposals only; a person decides and enters the purchase. One search an hour per article.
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
    return NextResponse.json({ ok: true, offers: hit.offers, query: hit.query, cached: true, at: new Date(hit.at).toISOString() } satisfies WhereToBuyResult, { headers: { "Cache-Control": "no-store" } });
  }
  try {
    const r = await googleShoppingSource.lookup({ gtin, title: name || null, brand: null, category: "sneakers", queryTerm: name || gtin, selfSellerNames: OUR_NAMES });
    if (!r.ok) return NextResponse.json({ ok: false, error: r.error ?? "Recherche impossible pour le moment." }, { status: 502 });
    const offers: WhereToBuyOffer[] = r.offers
      .map((o) => ({ seller: o.seller, priceChf: o.priceChf, url: o.productUrl, isSelf: Boolean(o.isSelf) }))
      .sort((a, b) => (a.priceChf ?? Infinity) - (b.priceChf ?? Infinity))
      .slice(0, 20);
    cache.set(key, { at: Date.now(), offers, query: gtin || name });
    return NextResponse.json({ ok: true, offers, query: gtin || name, cached: false, at: new Date().toISOString() } satisfies WhereToBuyResult, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
