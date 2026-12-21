/**
 * The rules of the any-barcode scan (lib/market/anyScan.ts), without any server import: the scanner page uses
 * them to answer at the tag price typed in the shop.
 */
import type { MarketPrices } from "./resalePrices";

/** Swiss VAT on Galaxus prices; the saldo rate is what we pay on a sale (no input VAT back). */
export const CH_VAT = 0.081;
export const SALDO_VAT = 0.023;
/** We list this much under the cheapest shop to be the cheapest. */
const UNDERCUT = 0.01;

export type VolumeTier = "FORT" | "MOYEN" | "FAIBLE" | "INCONNU";

export type ShopOffer = {
  seller: string;
  priceChf: number;
  url: string | null;
  title: string | null;
};

export type AmazonHit = {
  title: string;
  priceChf: number | null;
  rating: number | null;
  reviews: number | null;
  /** "1K+ bought in past month" → 1000. */
  boughtLastMonth: number | null;
  url: string;
  imageUrl: string | null;
};

export type Signals = {
  amazonBought: number | null;
  amazonReviews: number | null;
  /** Distinct shops selling it in Switzerland. */
  shopsCh: number;
  /** Units we sold of this barcode over 180 days. */
  ourSales180: number;
  /** StockX + GOAT sales of this size per 30 days, when it is a pair. */
  pairSales30: number | null;
};

export type Advice = {
  /** What we can hope to sell it for (CHF, VAT included). */
  sellInclChf: number | null;
  /** The cheapest price seen anywhere (marketplaces and Amazon included): the risk under our price. */
  cheapest: { seller: string; priceChf: number } | null;
  /** Where that price comes from, in a few words. */
  basis: string | null;
  /** What one Galaxus sale leaves us before buying it: sell ex VAT − saldo VAT − box and shipping. */
  netChf: number | null;
  volume: VolumeTier;
  volumeWhy: string[];
  /** The profit asked at this volume. */
  minProfitChf: number | null;
  /** Highest tag price (whole francs) that still leaves that profit. */
  maxTagChf: number | null;
};

export type AnyScan = {
  gtin: string;
  name: string | null;
  imageUrl: string | null;
  /** Shops in Switzerland, cheapest first (same article only, far-off prices dropped). */
  shops: ShopOffer[];
  amazon: AmazonHit | null;
  /** StockX / GOAT / Google lines of a pair (style + size known). */
  pair: MarketPrices | null;
  signals: Signals;
  advice: Advice;
  at: string;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Pure: "1K+ bought in past month", "100+ Mal im letzten Monat gekauft", "2.000+ …" → a number; else null. */
export function parseBought(raw: string | null | undefined): number | null {
  const m = String(raw ?? "").match(
    /(\d+(?:[.,']\d{3})*(?:[.,]\d+)?)\s*([kK])?\s*\+/,
  );
  if (!m) return null;
  let n = Number(m[1].replace(/[.,'](?=\d{3}\b)/g, "").replace(",", "."));
  if (m[2]) n *= 1000;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** Pure: one offer per shop (its cheapest), prices under half or over twice the median dropped, cheapest first. */
export function cleanShops(offers: ShopOffer[]): ShopOffer[] {
  const best = new Map<string, ShopOffer>();
  for (const o of offers) {
    if (!(o.priceChf > 0)) continue;
    const k = o.seller.trim().toLowerCase();
    const cur = best.get(k);
    if (!cur || o.priceChf < cur.priceChf) best.set(k, o);
  }
  const list = [...best.values()];
  const m = median(list.map((o) => o.priceChf));
  return m == null
    ? []
    : list
        .filter((o) => o.priceChf >= m / 2 && o.priceChf <= m * 2)
        .sort((a, b) => a.priceChf - b.priceChf);
}

/** Pure: StockX + GOAT sales of a size per 30 days (each line's own pace over the days it covers). */
export function pairSalesPer30(pair: MarketPrices | null): number | null {
  if (!pair) return null;
  const lines = pair.lines.filter((l) => l.kind === "sales");
  if (!lines.length) return null;
  return Math.round(
    lines.reduce(
      (sum, l) =>
        sum +
        (l.summary.count && l.summary.days
          ? (l.summary.count * 30) / Math.max(l.summary.days, 1)
          : 0),
      0,
    ),
  );
}

/** Pure: how well it may sell, and why. */
export function volumeTier(s: Signals): { tier: VolumeTier; why: string[] } {
  const why: string[] = [];
  if (s.amazonBought != null)
    why.push(`Amazon : ${s.amazonBought}+ achetés le mois dernier`);
  else if (s.amazonReviews != null && s.amazonReviews > 0)
    why.push(`Amazon : ${s.amazonReviews} avis`);
  if (s.pairSales30 != null && s.pairSales30 > 0)
    why.push(
      `StockX + GOAT : ~${s.pairSales30} ventes par mois dans cette taille`,
    );
  if (s.shopsCh > 0)
    why.push(`${s.shopsCh} boutique${s.shopsCh > 1 ? "s" : ""} en Suisse`);
  if (s.ourSales180 > 0)
    why.push(
      `Nous : ${s.ourSales180} vendu${s.ourSales180 > 1 ? "s" : ""} en 180 j`,
    );
  const bought = s.amazonBought ?? 0;
  const pair = s.pairSales30 ?? 0;
  if (bought >= 100 || s.ourSales180 >= 3 || pair >= 30)
    return { tier: "FORT", why };
  if (
    bought >= 20 ||
    (s.amazonReviews ?? 0) >= 200 ||
    s.ourSales180 >= 1 ||
    s.shopsCh >= 8 ||
    pair >= 5
  )
    return { tier: "MOYEN", why };
  if (s.shopsCh > 0 || (s.amazonReviews ?? 0) > 0 || pair > 0)
    return { tier: "FAIBLE", why };
  return {
    tier: "INCONNU",
    why: why.length ? why : ["Aucun signal de vente trouvé"],
  };
}

/** The profit a buy must leave, by volume: the slower it sells, the more it must earn. */
export const MIN_PROFIT: Record<VolumeTier, { chf: number; ofSell: number }> = {
  FORT: { chf: 10, ofSell: 0.1 },
  MOYEN: { chf: 15, ofSell: 0.15 },
  FAIBLE: { chf: 25, ofSell: 0.25 },
  INCONNU: { chf: 30, ofSell: 0.3 },
};

/** Pure: what one sale leaves us before buying, from a price VAT included. */
export function netFromSell(sellInclChf: number, shipChf: number): number {
  return round2((sellInclChf / (1 + CH_VAT)) * (1 - SALDO_VAT) - shipChf);
}

/** Marketplaces and resale sites: their price is a risk to show, not the price a Galaxus buyer compares with. */
const MARKETPLACE =
  /\b(ebay|stockx|goat|amazon|aliexpress|temu|wish|ricardo|tutti|vinted|kleinanzeigen|rakuten|cdiscount|kaufland)\b/i;
const GALAXUS = /\b(galaxus|digitec)\b/i;

/**
 * Pure: the price we can hope for and what it leaves. Galaxus's own price when it sells it (we list 1 % under),
 * else the cheapest shop that is not a marketplace; without any, the pair's sales (StockX, GOAT), then Amazon.
 */
export function adviseResale(input: {
  shops: ShopOffer[];
  amazonChf: number | null;
  pairEstimateChf: number | null;
  signals: Signals;
  shipChf: number;
}): Advice {
  const { tier, why } = volumeTier(input.signals);
  let sell: number | null = null;
  let basis: string | null = null;
  const anywhere =
    [
      ...input.shops.map((o) => ({ seller: o.seller, priceChf: o.priceChf })),
      ...(input.amazonChf != null
        ? [{ seller: "Amazon.de", priceChf: input.amazonChf }]
        : []),
    ].sort((a, b) => a.priceChf - b.priceChf)[0] ?? null;
  const shops = input.shops.filter((o) => !MARKETPLACE.test(o.seller));
  const galaxus = shops.find((o) => GALAXUS.test(o.seller));
  const ref = galaxus ?? shops[0];
  if (ref) {
    sell = round2(ref.priceChf * (1 - UNDERCUT));
    basis = galaxus
      ? `1 % sous le prix Galaxus actuel (${Math.round(ref.priceChf)} CHF)`
      : `1 % sous ${ref.seller} (${Math.round(ref.priceChf)} CHF), la boutique la moins chère`;
  } else if (input.pairEstimateChf != null) {
    sell = input.pairEstimateChf;
    basis = "ventes StockX / GOAT de la taille";
  } else if (input.amazonChf != null) {
    sell = input.amazonChf;
    basis = "prix Amazon (aucune boutique suisse trouvée)";
  }
  const cheapest =
    anywhere && sell != null && anywhere.priceChf < sell ? anywhere : null;
  if (sell == null)
    return {
      sellInclChf: null,
      cheapest: anywhere,
      basis: null,
      netChf: null,
      volume: tier,
      volumeWhy: why,
      minProfitChf: null,
      maxTagChf: null,
    };
  const net = netFromSell(sell, input.shipChf);
  const rule = MIN_PROFIT[tier];
  const minProfit = round2(
    Math.max(rule.chf, rule.ofSell * (sell / (1 + CH_VAT))),
  );
  const maxTag = Math.floor(net - minProfit);
  return {
    sellInclChf: sell,
    cheapest,
    basis,
    netChf: net,
    volume: tier,
    volumeWhy: why,
    minProfitChf: minProfit,
    maxTagChf: maxTag > 0 ? maxTag : null,
  };
}

/** A price seen elsewhere under this share of ours turns « ACHETER » into « POTENTIEL ». */
export const UNDERCUT_RISK = 0.6;

export type TagVerdict = {
  code: "ACHETER" | "POTENTIEL" | "NON" | "PRIX";
  profitChf: number | null;
  marginPct: number | null;
};

/** Pure: the answer at a tag price (VAT included, as paid in the shop). */
export function verdictAtTag(a: Advice, tagChf: number | null): TagVerdict {
  if (a.netChf == null || a.minProfitChf == null)
    return { code: "NON", profitChf: null, marginPct: null };
  if (tagChf == null || !(tagChf > 0))
    return { code: "PRIX", profitChf: null, marginPct: null };
  const profit = round2(a.netChf - tagChf);
  const margin = a.sellInclChf
    ? Math.round((profit / (a.sellInclChf / (1 + CH_VAT))) * 100)
    : null;
  // Sold far cheaper elsewhere (under 60 % of our price): buyers may go there, so never a plain « buy ».
  const undercut = a.cheapest != null && a.sellInclChf != null && a.cheapest.priceChf < UNDERCUT_RISK * a.sellInclChf;
  const strong = (a.volume === "FORT" || a.volume === "MOYEN") && !undercut;
  if (profit >= a.minProfitChf)
    return {
      code: strong ? "ACHETER" : "POTENTIEL",
      profitChf: profit,
      marginPct: margin,
    };
  if (profit >= a.minProfitChf / 2)
    return { code: "POTENTIEL", profitChf: profit, marginPct: margin };
  return { code: "NON", profitChf: profit, marginPct: margin };
}
