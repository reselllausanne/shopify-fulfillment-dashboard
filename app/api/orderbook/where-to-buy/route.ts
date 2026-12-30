import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { countriesFromEnv, exactOffers, findBuyableOffers, type BuyableOffer, type ShopListing, type Verdict } from "@/lib/orderbook/buyElsewhere";
import { isFresh, readFreshSearch, recordSearch, whereToBuyKey, type StoredSearch } from "@/lib/orderbook/buyElsewhereStore";
import { skuWithReference } from "@/lib/orderbook/articleReference";
import { SERPAPI_KEY } from "@/market-pricing/config";
import { aubonneShelfForGtin } from "@/lib/aubonne/opportunity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export type { BuyableOffer, Verdict };
export type WhereToBuyResult =
  | {
      ok: true;
      /** Shop pages read with this very barcode, with the link to buy. Sure first. */
      offers: BuyableOffer[];
      query: string;
      size: string | null;
      cached: boolean;
      at: string;
      /** Shop pages that were opened and read. */
      checked: number;
      notes: string[];
      /** Google Shopping listings of every country searched, cheapest first: leads a person checks. */
      listings: ShopListing[];
    }
  | { ok: false; error: string };

type Fresh = Extract<WhereToBuyResult, { ok: true }>;
const cache = new Map<string, Fresh>();
const NO_STORE = { "Cache-Control": "no-store" };

function toFresh(r: StoredSearch, cached: boolean, want: { gtin: string | null; name: string }): Fresh {
  return { ok: true, offers: exactOffers(r.offers, want), query: r.query, size: r.size, cached, at: r.at, checked: r.checked, notes: r.notes, listings: r.listings.filter((l) => !l.isSelf).sort((a, b) => (a.priceChf ?? Infinity) - (b.priceChf ?? Infinity)).slice(0, 15) };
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
  const askedSku = String(url.searchParams.get("sku") ?? "").trim().slice(0, 64) || null;
  if (!gtin && !name) return NextResponse.json({ ok: false, error: "Code-barres ou nom manquant." }, { status: 400 });
  // The Nike Factory Store Aubonne shelf, from our store scan: a shop to visit, never a sure pair.
  const aubonne = gtin ? await aubonneOffer(gtin).catch(() => null) : null;
  // Aubonne is read live each time (its shelf changes daily), never from the cached or stored answer.
  const withAubonne = (f: Fresh): Fresh => {
    const rest = f.offers.filter((o) => o.seller !== AUBONNE_SELLER);
    return { ...f, offers: aubonne ? [aubonne, ...rest] : rest };
  };

  const key = whereToBuyKey({ gtin: gtin || null, name, size });
  const hit = cache.get(key);
  if (hit && isFresh(new Date(hit.at).getTime(), Date.now())) {
    return NextResponse.json({ ...withAubonne(hit), cached: true } satisfies WhereToBuyResult, { headers: NO_STORE });
  }
  if (hit) cache.delete(key);
  const stored = await readFreshSearch(prisma, { key, gtin: gtin || null }).catch(() => null);
  if (stored) {
    const fresh = toFresh(stored, true, { gtin: gtin || null, name });
    cache.set(key, fresh);
    return NextResponse.json(withAubonne(fresh) satisfies WhereToBuyResult, { headers: NO_STORE });
  }

  if (!SERPAPI_KEY && !String(process.env.BUY_ELSEWHERE_SHOPS ?? "").trim()) {
    if (aubonne) {
      const only: Fresh = { ok: true, offers: [aubonne], query: name, size, cached: false, at: new Date().toISOString(), checked: 0, notes: ["Recherche Google non configurée sur ce serveur : seul le magasin Nike Aubonne est proposé."], listings: [] };
      return NextResponse.json(only satisfies WhereToBuyResult, { headers: { "Cache-Control": "no-store" } });
    }
    return NextResponse.json({ ok: false, error: "Recherche de boutiques non configurée sur ce serveur (clé SerpAPI absente)." }, { status: 503 });
  }
  try {
    // Google Shopping of every country of BUY_ELSEWHERE_COUNTRIES (Théo 2026-12-20: "Google Shopping monde").
    const sku = await skuWithReference(prisma, { sku: askedSku, gtin, size });
    const r = await findBuyableOffers({ gtin: gtin || null, name, sizeLabel: size, sku }, { countries: countriesFromEnv(), budgetMs: 45_000 });
    const at = new Date();
    const fresh = toFresh({ ...r, at: at.toISOString() }, false, { gtin: gtin || null, name });
    cache.set(key, fresh);
    // Every offer seen is kept (price history, and the answer of the next hour); never fails the search.
    await recordSearch(prisma, { key, run: randomUUID(), at, input: { gtin: gtin || null, sku, name, size }, result: r, observedBy: `ou-acheter:${role}` }).catch(() => null);
    return NextResponse.json(withAubonne(fresh) satisfies WhereToBuyResult, { headers: NO_STORE });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}

const AUBONNE_SELLER = "Nike Factory Store Aubonne (magasin)";

/** The Aubonne line: the pair is on the shelf (Nike level, not a count). Buy on site, nothing is reserved. */
async function aubonneOffer(gtin: string): Promise<BuyableOffer | null> {
  const shelf = await aubonneShelfForGtin(gtin);
  if (!shelf) return null;
  return {
    seller: AUBONNE_SELLER,
    title: shelf.name,
    url: `/aubonne/scanner?code=${encodeURIComponent(gtin)}`,
    // Opens our scanner on this pair: highest tag price worth paying.
    checkoutUrl: `/aubonne/scanner?code=${encodeURIComponent(gtin)}`,
    direct: false,
    // A Nike level from a scan up to two days old, sold to walk-in customers: never "sure in stock".
    verdict: "UNVERIFIED",
    price: null,
    currency: "CHF",
    sizeSeen: shelf.sizeEu,
    evidence: `En rayon chez Nike Aubonne : niveau ${shelf.level}, vu le ${new Date(shelf.lastCheckedAt).toLocaleDateString("fr-CH")}. Pas de réservation : à acheter sur place, le scanner donne le prix maximum.`,
    isSelf: false,
  };
}
