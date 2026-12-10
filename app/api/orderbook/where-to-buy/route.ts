import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { findBuyableOffers, type BuyableOffer, type ShopListing, type Verdict } from "@/lib/orderbook/buyElsewhere";
import { isFresh, readFreshSearch, recordSearch, whereToBuyKey, type StoredSearch } from "@/lib/orderbook/buyElsewhereStore";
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
const cache = new Map<string, Fresh>();
const NO_STORE = { "Cache-Control": "no-store" };

function toFresh(r: StoredSearch, cached: boolean): Fresh {
  return { ok: true, offers: r.offers, unverified: r.listings.slice(0, 20), query: r.query, size: r.size, cached, at: r.at, dropped: r.dropped, checked: r.checked, notes: r.notes };
}

/**
 * Where else a pair can be bought when StockX has none: candidate shops from Google (name, exact barcode) and
 * the shops we know, each shop page read for this barcode or this size in stock, with the link that buys it.
 * Proposals only: a person opens the link, checks and buys, then enters the purchase. One search an hour per
 * article and size: first the memory of this process, then the price observations of the database (they
 * outlive a deploy), and only then a paid search, whose offers are kept as price observations.
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const url = new URL(req.url);
  const gtin = String(url.searchParams.get("gtin") ?? "").replace(/\D/g, "");
  const name = String(url.searchParams.get("q") ?? "").trim().slice(0, 160);
  const size = String(url.searchParams.get("size") ?? "").trim().slice(0, 30) || null;
  const sku = String(url.searchParams.get("sku") ?? "").trim().slice(0, 64) || null;
  if (!gtin && !name) return NextResponse.json({ ok: false, error: "Code-barres ou nom manquant." }, { status: 400 });

  const key = whereToBuyKey({ gtin: gtin || null, name, size });
  const hit = cache.get(key);
  if (hit && isFresh(new Date(hit.at).getTime(), Date.now())) {
    return NextResponse.json({ ...hit, cached: true } satisfies WhereToBuyResult, { headers: NO_STORE });
  }
  if (hit) cache.delete(key);
  const stored = await readFreshSearch(prisma, { key, gtin: gtin || null }).catch(() => null);
  if (stored) {
    const fresh = toFresh(stored, true);
    cache.set(key, fresh);
    return NextResponse.json(fresh satisfies WhereToBuyResult, { headers: NO_STORE });
  }

  if (!SERPAPI_KEY && !String(process.env.BUY_ELSEWHERE_SHOPS ?? "").trim()) {
    return NextResponse.json({ ok: false, error: "Recherche de boutiques non configurée sur ce serveur (clé SerpAPI absente)." }, { status: 503 });
  }
  try {
    const r = await findBuyableOffers({ gtin: gtin || null, name, sizeLabel: size });
    const at = new Date();
    const fresh = toFresh({ ...r, at: at.toISOString() }, false);
    cache.set(key, fresh);
    // Every offer seen is kept (price history, and the answer of the next hour); never fails the search.
    await recordSearch(prisma, { key, run: randomUUID(), at, input: { gtin: gtin || null, sku, name, size }, result: r, observedBy: `ou-acheter:${role}` }).catch(() => null);
    return NextResponse.json(fresh satisfies WhereToBuyResult, { headers: NO_STORE });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
