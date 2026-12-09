import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { findBuyableOffers, type BuyableOffer, type ShopListing, type Verdict } from "@/lib/orderbook/buyElsewhere";
import { SERPAPI_KEY } from "@/market-pricing/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** A Google Shopping listing, not checked: a lead for a person. */
export type WhereToBuyOffer = ShopListing;
export type { BuyableOffer, Verdict };
export type WhereToBuyResult =
  | {
      ok: true;
      /** Shop pages read and matched: same barcode or same size, in stock, with the link to buy. Sure first. */
      offers: BuyableOffer[];
      /** The plain Google Shopping listings that look like the article, cheapest first. */
      unverified: WhereToBuyOffer[];
      query: string;
      size: string | null;
      cached: boolean;
      at: string;
      /** Listings Google returned that do not look like this article. */
      dropped: number;
      /** Shop pages that were opened and read. */
      checked: number;
      notes: string[];
    }
  | { ok: false; error: string };

type Fresh = Extract<WhereToBuyResult, { ok: true }>;
const TTL_MS = 60 * 60_000;
const cache = new Map<string, Fresh>();

/**
 * Where else a pair can be bought when StockX has none: candidate shops from Google (name, exact barcode) and
 * the shops we know, each shop page read for this barcode or this size in stock, with the link that buys it.
 * Proposals only: a person opens the link, checks and buys, then enters the purchase. One search an hour per
 * article and size.
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const url = new URL(req.url);
  const gtin = String(url.searchParams.get("gtin") ?? "").replace(/\D/g, "");
  const name = String(url.searchParams.get("q") ?? "").trim().slice(0, 160);
  const size = String(url.searchParams.get("size") ?? "").trim().slice(0, 30) || null;
  if (!gtin && !name) return NextResponse.json({ ok: false, error: "Code-barres ou nom manquant." }, { status: 400 });
  if (!SERPAPI_KEY && !String(process.env.BUY_ELSEWHERE_SHOPS ?? "").trim()) {
    return NextResponse.json({ ok: false, error: "Recherche de boutiques non configurée sur ce serveur (clé SerpAPI absente)." }, { status: 503 });
  }

  const key = `${gtin}|${size ?? ""}|${name.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - new Date(hit.at).getTime() < TTL_MS) {
    return NextResponse.json({ ...hit, cached: true } satisfies WhereToBuyResult, { headers: { "Cache-Control": "no-store" } });
  }
  try {
    const r = await findBuyableOffers({ gtin: gtin || null, name, sizeLabel: size });
    const fresh: Fresh = { ok: true, offers: r.offers, unverified: r.listings.slice(0, 20), query: r.query, size: r.size, cached: false, at: new Date().toISOString(), dropped: r.dropped, checked: r.checked, notes: r.notes };
    cache.set(key, fresh);
    return NextResponse.json(fresh satisfies WhereToBuyResult, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
