/**
 * Market-gap labeler — every threshold and setting in one place.
 *
 * The rule (`MARKET_GAP_CONFIG.rule`) comes from the validation study of 2026-12-10
 * (90 days, 78.9k clicks, CHF 34.7k spend, ROAS 3.67). Simulated split: PUSH 44.6% of
 * spend at ROAS 4.05, NORMAL 44.5% at 3.56, HOLD 10.9% at 2.34.
 *
 * What the study found NOT to predict conversion, and is therefore reported but kept out
 * of the rule: price vs Swiss retail, price vs StockX all-in, price vs Merchant benchmark,
 * family conversion rates, ask freshness (median age 72 h; holding on it would drop half
 * the catalogue).
 */

export const MARKET_GAP_RULE_VERSION = "study-2026-12-10";

export const MARKET_GAP_CONFIG = {
  /** The bucket rule. Pure inputs only; see rule.ts. */
  rule: {
    version: MARKET_GAP_RULE_VERSION,
    /** HOLD when the offer has no StockX/KickDB link (price + StockX ask + KickDB retail). */
    holdWithoutStockxLink: true,
    /** HOLD below this price (CHF), unless in store or a proven winner. */
    holdBelowPriceChf: 150,
    /** A product (all sizes) with at least this many conversions over the window... */
    provenMinConversions: 3,
    /** ...and at least this ROAS is never held (low-price Essentials tees, Supreme basics). */
    provenMinRoas: 5,
    /** In-store pairs (custom_label_0 = in_store) are PUSH and never HOLD. */
    pushInStore: true,
    /** PUSH lifestyle sneakers priced in [min, max] CHF whose ask is not above retail. */
    pushKinds: ["lifestyle sneakers"] as readonly string[],
    pushMinPriceChf: 150,
    pushMaxPriceChf: 300,
    /** StockX lowest ask (CHF) must be <= this x retail CHF ("not hype"). */
    pushMaxAskToRetail: 1.1,
    /**
     * KickDB `retailPrice` is the US list price in USD (StockX "Retail Price" trait:
     * Dunk Low Panda DD1391-100 = 115, the US MSRP). x1.10 turns it into a Swiss-shelf CHF
     * proxy for the hype check only. It is deliberately low: Nike.ch sells that Panda at
     * CHF 135 (x1.17), adidas.ch the Samba OG at CHF 140 vs USD 100 (x1.40). The study
     * validated the rule with x1.10, so keep the two together.
     */
    retailUsdToChf: 1.1,
  },

  /** Merchant labels. Only market-gap:apply writes them, never the plan. */
  labels: {
    /**
     * HOLD -> custom_label_3 = ads_excluded through the explorer routing code (same
     * supplemental source, same Merchant client). Nike, Adidas, Jordan and "all" PMax
     * already exclude that value. The price cap and explorer kills write it too, so the
     * job only removes labels its own ledger says it set.
     */
    hold: { index: 3, value: "ads_excluded" },
    /**
     * PUSH (optional, sneakers only) -> custom_label_4 in a dedicated supplemental source.
     * A separate source matters: productInputs:insert replaces the whole input of a source,
     * so writing label 4 into the explorer source would wipe the routing label 3.
     */
    push: { index: 4, value: "mg_push", sourceName: "Resell Lausanne Market Gap Labels" },
    /** Values in custom_label_3 owned by explorer routing: never overwritten by HOLD. */
    protectedRoutingPrefixes: ["explorer_active", "long_tail_all"] as readonly string[],
    /** scripts/ads-exclude-price-cap.ts excludes offers priced >= this; never undo those. */
    priceCapChf: 3000,
    languages: ["de", "fr", "en"] as readonly string[],
    feedLabel: "CH",
  },

  /** Reported-only signals. */
  report: {
    /** Pooling strength (pseudo-clicks / pseudo-CHF) for family rates toward the brand prior. */
    familyPriorClicks: 200,
    familyPriorCostChf: 100,
    /** Same, brand toward the account-wide prior. */
    brandPriorClicks: 1000,
    brandPriorCostChf: 500,
  },

  /** Signal sources. */
  signals: {
    /**
     * Also read KickDB's exact "Retail Price" trait when the retailPrice column is 0/null
     * (see gapMath.retailUsdFromKickdb). Off by default: the study validated the rule on
     * the column. The plan reports how many offers the fallback would add.
     */
    retailTraitFallback: false,
  },

  /** History window (clicks, cost, conversions, value per offer and per product). */
  history: {
    days: 90,
    /**
     * api = shopping_performance_view, the table's own source (no DB IO, ends yesterday);
     * db = ads_product_daily (ends at its last loaded day; ~49 MB of disk reads per day on
     * first read, see history.ts). --history-source overrides.
     */
    source: "api" as "api" | "db",
    apiMaxAgeHours: 20,
    /** The nightly backfill rewrites the last 14 days; older days are settled and cached. */
    settledAfterDays: 15,
  },

  /** Universe: eligible offers of the CH feed in one language (prices and stock are language-free). */
  universe: {
    language: "de",
    feedLabel: "CH",
    status: "ELIGIBLE",
  },

  db: {
    /** Ids per query (brief: <= 2000). */
    chunkSize: 2000,
    statementTimeoutMs: 30_000,
    /** Pause between chunked queries, to stay gentle on the IO-bound production DB. */
    pauseMs: 1000,
  },

  cache: {
    dir: "tmp/market-gap-cache",
    universeMaxAgeHours: 20,
    benchmarkMaxAgeHours: 20,
  },
} as const;

/** The study's simulated split (share of 90-day spend, ROAS), for the plan summary. */
export const MARKET_GAP_STUDY_SPLIT = {
  PUSH: { spendShare: 0.446, roas: 4.05 },
  NORMAL: { spendShare: 0.445, roas: 3.56 },
  HOLD: { spendShare: 0.109, roas: 2.34 },
} as const;

export type MarketGapConfig = typeof MARKET_GAP_CONFIG;
export type MarketGapRuleConfig = MarketGapConfig["rule"];
export type MarketGapLabelConfig = MarketGapConfig["labels"];
