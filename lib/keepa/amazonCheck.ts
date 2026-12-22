/**
 * Amazon fast check: for a pair we already sell, what would Amazon pay us if we matched today's cheapest
 * new offer, and what is left after our StockX cost? Pure functions; IO lives in scripts/keepa-amazon-check.ts.
 *
 * Keepa conventions used here (Keepa API "Product Object" docs):
 * - prices are integers in the marketplace currency's cents, -1 = no offer, -2 = no data;
 * - stats.current / stats.avg90 are indexed by price type: 0 AMAZON, 1 NEW, 3 SALES (rank),
 *   7 NEW_FBM_SHIPPING (incl. shipping), 10 NEW_FBA, 11 COUNT_NEW, 18 BUY_BOX_SHIPPING.
 */

export type AmazonMarket = { key: string; keepaDomain: number; vatRate: number; currency: "EUR" };

export const AMAZON_MARKETS: Record<string, AmazonMarket> = {
  de: { key: "de", keepaDomain: 3, vatRate: 0.19, currency: "EUR" },
  fr: { key: "fr", keepaDomain: 4, vatRate: 0.2, currency: "EUR" },
  it: { key: "it", keepaDomain: 8, vatRate: 0.22, currency: "EUR" },
  es: { key: "es", keepaDomain: 9, vatRate: 0.21, currency: "EUR" },
};

const IDX = { AMAZON: 0, NEW: 1, SALES: 3, NEW_FBM_SHIPPING: 7, NEW_FBA: 10, COUNT_NEW: 11, BUY_BOX_SHIPPING: 18 } as const;

export type KeepaProduct = {
  asin?: string;
  parentAsin?: string;
  title?: string;
  brand?: string;
  eanList?: string[] | null;
  upcList?: string[] | null;
  monthlySold?: number | null;
  stats?: {
    current?: number[] | null;
    avg90?: number[] | null;
    salesRankDrops30?: number | null;
    salesRankDrops90?: number | null;
  } | null;
};

/** Digits only, leading zeros dropped: "0196153745826" and "196153745826" are the same code. */
export function normalizeCode(code: string | null | undefined): string {
  return String(code ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

function at(arr: number[] | null | undefined, i: number): number | null {
  const v = arr?.[i];
  return typeof v === "number" && v > 0 ? v : null;
}

/** Cheapest new offer a buyer sees, in currency units (shipping included where Keepa has it). */
export function cheapestNewPrice(values: number[] | null | undefined): number | null {
  const withShipping = [IDX.AMAZON, IDX.NEW_FBM_SHIPPING, IDX.NEW_FBA, IDX.BUY_BOX_SHIPPING]
    .map((i) => at(values, i))
    .filter((v): v is number => v != null);
  const cents = withShipping.length ? Math.min(...withShipping) : at(values, IDX.NEW);
  return cents == null ? null : cents / 100;
}

export type AmazonListing = {
  asin: string;
  parentAsin: string | null;
  title: string;
  brand: string;
  priceNow: number | null;
  priceAvg90: number | null;
  newOffers: number | null;
  salesRank: number | null;
  rankDrops30: number | null;
  rankDrops90: number | null;
  monthlySold: number | null;
};

export function listingFromProduct(p: KeepaProduct): AmazonListing {
  const cur = p.stats?.current ?? null;
  return {
    asin: String(p.asin ?? ""),
    parentAsin: p.parentAsin ?? null,
    title: String(p.title ?? ""),
    brand: String(p.brand ?? ""),
    priceNow: cheapestNewPrice(cur),
    priceAvg90: cheapestNewPrice(p.stats?.avg90 ?? null),
    newOffers: typeof cur?.[IDX.COUNT_NEW] === "number" && cur[IDX.COUNT_NEW] >= 0 ? cur[IDX.COUNT_NEW] : null,
    salesRank: at(cur, IDX.SALES),
    rankDrops30: p.stats?.salesRankDrops30 ?? null,
    rankDrops90: p.stats?.salesRankDrops90 ?? null,
    monthlySold: p.monthlySold ?? null,
  };
}

/**
 * Keepa may return several ASINs for one barcode (duplicates, bundles). Keep, per requested code, the
 * listing with a live price (cheapest wins, since that is the price we would have to match).
 */
export function matchListings(requested: string[], products: KeepaProduct[]): Map<string, AmazonListing> {
  const wanted = new Map(requested.map((c) => [normalizeCode(c), c] as const));
  const out = new Map<string, AmazonListing>();
  for (const p of products) {
    const listing = listingFromProduct(p);
    const codes = new Set([...(p.eanList ?? []), ...(p.upcList ?? [])].map(normalizeCode));
    for (const code of codes) {
      const original = wanted.get(code);
      if (!original) continue;
      const prev = out.get(original);
      if (!prev || better(listing, prev)) out.set(original, listing);
    }
  }
  return out;
}

function better(a: AmazonListing, b: AmazonListing): boolean {
  if (a.priceNow == null) return false;
  if (b.priceNow == null) return true;
  return a.priceNow < b.priceNow;
}

export type MarginInput = {
  priceInclVat: number;
  vatRate: number;
  referralFeeRate: number;
  chfPerUnit: number;
  costChf: number;
};

export type Margin = { payout: number; payoutChf: number; marginChf: number; marginPct: number };

/**
 * What Amazon leaves us on one sale at `priceInclVat`, minus our cost. Amazon takes its referral fee on the
 * price including VAT; VAT goes to the state (Amazon collects it for non-EU sellers). Monthly seller
 * subscription and returns are not in it.
 */
export function amazonMargin(m: MarginInput): Margin {
  const net = m.priceInclVat / (1 + m.vatRate);
  const fee = m.priceInclVat * m.referralFeeRate;
  const payout = net - fee;
  const payoutChf = payout * m.chfPerUnit;
  const marginChf = payoutChf - m.costChf;
  return {
    payout: round2(payout),
    payoutChf: round2(payoutChf),
    marginChf: round2(marginChf),
    marginPct: payoutChf > 0 ? round2((marginChf / payoutChf) * 100) : 0,
  };
}

export type Verdict = "rentable" | "limite" | "perte" | "sans offre" | "absent";

export function verdictFor(listing: AmazonListing | undefined, margin: Margin | null, minMarginChf: number): Verdict {
  if (!listing) return "absent";
  if (!margin) return "sans offre";
  if (margin.marginChf >= minMarginChf) return "rentable";
  if (margin.marginChf >= 0) return "limite";
  return "perte";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** How long to wait before a batch of `need` tokens can run, from Keepa's own token status. */
export function waitMsForTokens(s: { tokensLeft: number; refillIn: number; refillRate: number }, need: number): number {
  if (s.tokensLeft >= need) return 0;
  const missing = need - s.tokensLeft;
  const rate = Math.max(1, s.refillRate);
  const extraMinutes = Math.max(0, Math.ceil(missing / rate) - 1);
  return Math.max(0, s.refillIn) + extraMinutes * 60_000 + 500;
}

export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const cell = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}
