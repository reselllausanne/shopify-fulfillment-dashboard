/**
 * Any barcode, any shop (Théo, 2026-12-22: Lego at Coop, sales at MediaMarkt, pairs at an outlet): what it is,
 * where it sells and at what price, how much a Galaxus sale leaves us, how well it may sell, and the highest tag
 * price worth paying.
 *
 * Read on demand by the store scanner, cached 6 h per barcode. Sources:
 *   - what it is: our tables and the warehouse online cascade (lib/warehouseGtinLookup.ts), else Amazon's barcode search
 *   - Google Shopping CH (SerpAPI): the shops' prices, Galaxus and MediaMarkt included, same article only
 *   - Amazon DE (pckt): price, reviews, "bought last month" (the best sales signal for anything that is not a pair)
 *   - StockX and GOAT sales of the size (lib/market/resalePrices.ts) when it is a pair with a style code
 *   - our own sales of the barcode over 180 days (lib/aubonne/opportunity.ts)
 *
 *   SCAN_SHIP_CHF     default 7: our box and shipping for one sale
 *   MARKET_EUR_CHF    default 0.94
 */
import type { MarketOffer } from "@/market-pricing/types";
import type { MarketPrices } from "./resalePrices";
import {
  adviseResale,
  cleanShops,
  pairSalesPer30,
  parseBought,
  type AmazonHit,
  type AnyScan,
  type Signals,
} from "./anyScanRules";

export * from "./anyScanRules";

const CACHE_MS = 6 * 3_600_000;
const RETRY_MS = 5 * 60_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Live reads. None throws: a source that fails is simply missing.
// ---------------------------------------------------------------------------

type PcktAmazonRow = {
  title?: string;
  link?: string;
  price?: number | null;
  currency?: string;
  sponsored?: boolean;
  rating?: number | null;
  reviews?: number | null;
  bought_last_month?: string | null;
  thumbnail?: string;
};

const eurChf = () => {
  const n = Number(process.env.MARKET_EUR_CHF ?? 0.94);
  return Number.isFinite(n) && n > 0 ? n : 0.94;
};
const shipChf = () => {
  const n = Number(process.env.SCAN_SHIP_CHF ?? 7);
  return Number.isFinite(n) && n >= 0 ? n : 7;
};

async function sameArticle(): Promise<
  (name: string | null, title: string | null | undefined) => boolean
> {
  const { cleanArticleName, looksLikeArticle } =
    await import("@/lib/orderbook/buyElsewhere");
  return (name, title) =>
    name ? looksLikeArticle(cleanArticleName(name), title) : true;
}

async function googleShops(
  query: string,
  name: string | null,
): Promise<{ offers: MarketOffer[]; ok: boolean }> {
  try {
    const { googleShoppingSource } =
      await import("@/market-pricing/sources/googleShopping");
    if (!googleShoppingSource.isEnabled()) return { offers: [], ok: false };
    const r = await googleShoppingSource.lookup({
      gtin: query,
      title: name,
      brand: null,
      category: "other",
      queryTerm: name ?? query,
      selfSellerNames: ["Resell Lausanne"],
    });
    return {
      offers: r.offers.filter((o) => !o.isSelf && o.priceChf != null),
      ok: r.ok,
    };
  } catch {
    return { offers: [], ok: false };
  }
}

/** What the barcode is: our tables and the online cascade of the warehouse (StockX, Open Food Facts, brand pages, barcodes.gg). */
async function identify(
  gtin: string,
): Promise<{
  name: string | null;
  imageUrl: string | null;
  styleCode: string | null;
}> {
  try {
    const { lookupGtinOnline } = await import("@/lib/warehouseGtinLookup");
    const c = (await lookupGtinOnline(gtin))[0];
    if (!c) return { name: null, imageUrl: null, styleCode: null };
    const name =
      c.brand && !c.name.toLowerCase().includes(c.brand.toLowerCase())
        ? `${c.brand} ${c.name}`
        : c.name;
    return { name, imageUrl: c.imageUrl, styleCode: c.styleCode };
  } catch {
    return { name: null, imageUrl: null, styleCode: null };
  }
}

async function amazonDe(
  gtin: string,
  name: string | null,
): Promise<AmazonHit | null> {
  try {
    const { pcktClient } = await import("@/pckt/client");
    const like = await sameArticle();
    const client = pcktClient();
    for (const query of [gtin, name].filter((q): q is string => Boolean(q))) {
      const res = await client.get<{ products?: PcktAmazonRow[] }>(
        "/v1/amazon/search",
        { query, domain: "AMAZON_DOMAIN_DE" },
      );
      const rows = (res?.products ?? []).filter((r) => r.title && !r.sponsored);
      const hit =
        rows.find((r) => like(name, r.title)) ??
        (query === gtin && !name ? rows[0] : undefined);
      if (!hit?.title) continue;
      return {
        title: hit.title,
        priceChf:
          typeof hit.price === "number" && hit.price > 0
            ? round2(hit.price * eurChf())
            : null,
        rating: hit.rating ?? null,
        reviews: hit.reviews ?? null,
        boughtLastMonth: parseBought(hit.bought_last_month),
        url:
          hit.link ?? `https://www.amazon.de/s?k=${encodeURIComponent(query)}`,
        imageUrl: hit.thumbnail ?? null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function ourSales(gtin: string): Promise<number> {
  try {
    const [{ loadSalesIndex }, { stripGtinLeadingZeros }] = await Promise.all([
      import("@/lib/aubonne/opportunity"),
      import("@/lib/aubonne/gtinLeadingZeros"),
    ]);
    const index = await loadSalesIndex();
    return (
      index.bySize.get(stripGtinLeadingZeros(gtin)) ??
      index.bySize.get(gtin) ??
      0
    );
  } catch {
    return 0;
  }
}

async function pairMarket(
  style: string | null,
  sizeEu: string | null,
  gtin: string,
  name: string | null,
): Promise<MarketPrices | null> {
  if (!style || !sizeEu) return null;
  try {
    const { marketPrices } = await import("./resalePrices");
    return await marketPrices({ styleColor: style, sizeEu, gtin, name });
  } catch {
    return null;
  }
}

async function compute(input: {
  gtin: string;
  name: string | null;
  style: string | null;
  sizeEu: string | null;
}): Promise<AnyScan & { failed: boolean }> {
  // Identify first: Google's text search of a barcode often returns another article (a Lego code gave a Beyblade).
  const known = input.name
    ? { name: input.name, imageUrl: null, styleCode: input.style }
    : await identify(input.gtin);
  const [amazon, sales, pair] = await Promise.all([
    amazonDe(input.gtin, known.name),
    ourSales(input.gtin),
    pairMarket(
      input.style ?? known.styleCode,
      input.sizeEu,
      input.gtin,
      known.name,
    ),
  ]);
  // Amazon's barcode search names what nothing else could.
  const name = known.name ?? amazon?.title ?? null;
  const like = await sameArticle();
  const style = (input.style ?? known.styleCode ?? "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
  const same = (o: MarketOffer) =>
    (name ? like(name, o.title) : false) ||
    (style.length >= 5 &&
      String(o.title ?? "")
        .replace(/[^a-z0-9]/gi, "")
        .toLowerCase()
        .includes(style));
  // Unidentified: no shop prices at all rather than another article's.
  let google = name
    ? await googleShops(input.gtin, name)
    : { offers: [] as MarketOffer[], ok: true };
  let matched = google.offers.filter(same);
  if (name && !matched.length) {
    google = await googleShops(name, name);
    matched = google.offers.filter(same);
  }
  const shops = cleanShops(
    matched.map((o) => ({
      seller: o.seller ?? "?",
      priceChf: o.priceChf!,
      url: o.productUrl,
      title: o.title ?? null,
    })),
  );
  const signals: Signals = {
    amazonBought: amazon?.boughtLastMonth ?? null,
    amazonReviews: amazon?.reviews ?? null,
    shopsCh: shops.length,
    ourSales180: sales,
    pairSales30: pairSalesPer30(pair),
  };
  const pairEstimate = pair?.estimateFrom === "sales" ? pair.estimateChf : null;
  const advice = adviseResale({
    shops,
    amazonChf: amazon?.priceChf ?? null,
    pairEstimateChf: pairEstimate,
    signals,
    shipChf: shipChf(),
  });
  return {
    gtin: input.gtin,
    name,
    imageUrl:
      known.imageUrl ??
      matched.find((o) => o.imageUrl)?.imageUrl ??
      amazon?.imageUrl ??
      null,
    shops,
    amazon,
    pair,
    signals,
    advice,
    at: new Date().toISOString(),
    failed: !google.ok,
  };
}

const cache = new Map<
  string,
  { until: number; value: Promise<AnyScan & { failed: boolean }> }
>();

/** One barcode (and, for a pair, its style and size); cached 6 h, 5 min when Google failed. */
export async function scanAny(input: {
  gtin: string;
  name: string | null;
  style: string | null;
  sizeEu: string | null;
}): Promise<AnyScan> {
  const key = `${input.gtin}|${input.style ?? ""}|${input.sizeEu ?? ""}`;
  const hit = cache.get(key);
  if (!hit || Date.now() >= hit.until) {
    const value = compute(input);
    const entry = { until: Date.now() + CACHE_MS, value };
    cache.set(key, entry);
    value.then(
      (r) => {
        if (r.failed) entry.until = Date.now() + RETRY_MS;
      },
      () => cache.delete(key),
    );
  }
  const { failed: _failed, ...scan } = await cache.get(key)!.value;
  return scan;
}
