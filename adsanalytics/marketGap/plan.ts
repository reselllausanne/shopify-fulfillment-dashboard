/**
 * market-gap:plan — read-only. Buckets every advertised offer PUSH / NORMAL / HOLD and
 * writes the CSV, a per-model CSV and the plan file market-gap:apply would execute.
 *
 * Reads: Google Ads search (universe, history, listing trees), Merchant reports:search
 * (benchmark), production DB through DIRECT_URL in read-only transactions. Writes only
 * under tmp/. Never mutates Google Ads, Merchant Center or Shopify.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { MARKET_GAP_CONFIG, MARKET_GAP_RULE_VERSION, MARKET_GAP_STUDY_SPLIT } from "@/adsanalytics/marketGap/config";
import { MarketGapDb, resolveDirectUrl } from "@/adsanalytics/marketGap/db";
import {
  loadExplorerKilledProducts,
  loadLedger,
  loadPhysicalStock,
  loadVariantSignals,
  type VariantSignals,
} from "@/adsanalytics/marketGap/dbSignals";
import { modelFamily, productKind, sizeFromTitle } from "@/adsanalytics/marketGap/family";
import { brandKey, computeFamilyStats, emptyMetrics, roas, type Metrics } from "@/adsanalytics/marketGap/familyStats";
import {
  ageHours,
  parseShopifyOfferId,
  ratio,
  retailChfFromUsd,
  retailUsdFromKickdb,
  stockxSignalsFromStoredBuy,
} from "@/adsanalytics/marketGap/gapMath";
import {
  loadHistoryFromAds,
  loadHistoryFromDb,
  type HistoryResult,
  type HistorySource,
  type OfferHistory,
} from "@/adsanalytics/marketGap/history";
import {
  chooseFreeCustomLabelIndex,
  LISTING_TREE_SNAPSHOT_2026_12_10,
  planLabelWrites,
  type CustomLabelUsage,
  type LabelIndexChoice,
  type LabelWritePlan,
} from "@/adsanalytics/marketGap/labels";
import { BUCKETS, decideBucket, isProvenWinner, type Bucket } from "@/adsanalytics/marketGap/rule";
import { planHashFor, type MarketGapPlanFile, type PlanActions } from "@/adsanalytics/marketGap/planFile";
import { stratifiedSample } from "@/adsanalytics/marketGap/sample";
import {
  loadBenchmarks,
  loadListingTreeUsage,
  loadUniverse,
  type BenchmarkRow,
  type UniverseOffer,
} from "@/adsanalytics/marketGap/sources";

const CFG = MARKET_GAP_CONFIG;

export type PlanOptions = {
  merchantId: string;
  limit: number | null;
  refresh: boolean;
  historySource: HistorySource;
  pushLabel: boolean;
  outDir: string;
  now: Date;
  log: (msg: string) => void;
};

export type PlanRow = {
  key: string;
  merchantOfferId: string;
  productId: string;
  variantId: string;
  /** In today's feed read: eligible, or held (NOT_ELIGIBLE with the HOLD label). */
  inUniverse: boolean;
  /** shopping_product.status = ELIGIBLE: campaigns can serve it today. */
  eligible: boolean;
  weight: number;
  title: string;
  brand: string;
  family: string;
  kind: string;
  size: string;
  inStore: boolean;
  inStoreSource: "label" | "history" | "";
  availability: string;
  physicalUnits: number;
  priceChf: number | null;
  priceSource: "feed" | "benchmark" | "listing" | "";
  askChf: number | null;
  allInChf: number | null;
  retailUsd: number | null;
  retailSource: "column" | "trait" | "";
  /** Retail the trait fallback finds when the column is empty (reported even when off). */
  retailTraitUsd: number | null;
  retailChf: number | null;
  benchmarkChf: number | null;
  priceVsRetail: number | null;
  priceVsAllIn: number | null;
  priceVsBenchmark: number | null;
  askVsRetail: number | null;
  askReadAt: string;
  askChangedAt: string;
  askAgeH: number | null;
  askChangeAgeH: number | null;
  clsFound: boolean;
  clsStatus: string;
  supplierVariantId: string;
  offer: Metrics;
  product: Metrics;
  provenWinner: boolean;
  familyClicks: number;
  familyCvrPooled: number | null;
  familyRoasPooled: number | null;
  label3: string;
  label4: string;
  bucket: Bucket;
  reasons: string[];
  labelAction: string;
};

function iso(d: Date | null | undefined): string {
  return d ? d.toISOString() : "";
}

function weightedMedian(values: Array<[number, number]>): number | null {
  const v = values.filter(([x, w]) => Number.isFinite(x) && w > 0).sort((a, b) => a[0] - b[0]);
  const total = v.reduce((s, [, w]) => s + w, 0);
  if (!total) return null;
  let acc = 0;
  for (const [x, w] of v) {
    acc += w;
    if (acc >= total / 2) return x;
  }
  return v[v.length - 1][0];
}

function csvCell(value: unknown): string {
  if (value == null) return "";
  const s = typeof value === "number" ? (Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")) : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(header: string[], rows: unknown[][]): string {
  return [header.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n") + "\n";
}

const fmt = (n: number, digits = 0) =>
  n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pct = (x: number | null) => (x == null || !Number.isFinite(x) ? "n/a" : `${(x * 100).toFixed(1)}%`);

type RowInputs = {
  key: string;
  universe: UniverseOffer | null;
  history: OfferHistory | null;
  productHistory: Metrics | null;
  benchmark: BenchmarkRow | null;
  signals: VariantSignals | null;
  physicalUnits: number;
  weight: number;
  now: Date;
};

/** One offer's signals and bucket. Pure apart from the inputs. */
export function buildRow(input: RowInputs): Omit<PlanRow, "familyClicks" | "familyCvrPooled" | "familyRoasPooled" | "labelAction"> {
  const { universe: u, history: h, signals: s, benchmark: b } = input;
  const ids = parseShopifyOfferId(input.key) ?? { productId: "", variantId: "" };
  const title = u?.title || h?.title || "";
  const brand = u?.brand || h?.brand || "";
  const label0 = (u ? u.labels[0] : h?.customLabel0 ?? "").trim().toLowerCase();
  const family = modelFamily(title, brand);
  const kind = productKind({ title, family, customLabel0: label0 });
  const inStore = u ? label0 === "in_store" : Boolean(h?.inStoreSeen);

  const feedPrice = u && (u.currency || "CHF").toUpperCase() === "CHF" ? u.priceChf : null;
  let priceChf: number | null = null;
  let priceSource: PlanRow["priceSource"] = "";
  if (feedPrice != null) [priceChf, priceSource] = [feedPrice, "feed"];
  else if (b?.priceChf != null) [priceChf, priceSource] = [b.priceChf, "benchmark"];
  else if (s?.lastPushedPriceChf != null && s.lastPushedPriceChf > 0) [priceChf, priceSource] = [s.lastPushedPriceChf, "listing"];

  const stx = stockxSignalsFromStoredBuy(s?.storedBuyChf ?? null, { urlKey: s?.urlKey ?? null, name: s?.kickdbName ?? null });
  const retailColumn = retailUsdFromKickdb(s?.retailColumnUsd ?? null, null);
  const retailAny = retailUsdFromKickdb(s?.retailColumnUsd ?? null, s?.traits ?? null);
  const retail = CFG.signals.retailTraitFallback ? retailAny : retailColumn;
  const retailChf = retailChfFromUsd(retail.usd, CFG.rule.retailUsdToChf);
  const product = input.productHistory ?? emptyMetrics();

  const decision = decideBucket(
    {
      inStore,
      priceChf,
      askChf: stx.askChf,
      retailUsd: retail.usd,
      kind,
      product: input.productHistory,
    },
    CFG.rule
  );

  return {
    key: input.key,
    merchantOfferId: u?.offerId || `shopify_${CFG.labels.feedLabel}_${ids.productId}_${ids.variantId}`,
    productId: ids.productId,
    variantId: ids.variantId,
    inUniverse: Boolean(u),
    eligible: Boolean(u?.eligible),
    weight: input.weight,
    title,
    brand,
    family,
    kind,
    size: sizeFromTitle(title),
    inStore,
    inStoreSource: inStore ? (u ? "label" : "history") : "",
    availability: u?.availability ?? "",
    physicalUnits: input.physicalUnits,
    priceChf,
    priceSource,
    askChf: stx.askChf,
    allInChf: stx.allInChf,
    retailUsd: retail.usd,
    retailSource: retail.source ?? "",
    retailTraitUsd: retailAny.source === "trait" ? retailAny.usd : null,
    retailChf,
    benchmarkChf: b?.benchmarkChf ?? null,
    priceVsRetail: ratio(priceChf, retailChf),
    priceVsAllIn: ratio(priceChf, stx.allInChf),
    priceVsBenchmark: ratio(priceChf, b?.benchmarkChf ?? null),
    askVsRetail: ratio(stx.askChf, retailChf),
    askReadAt: iso(s?.askReadAt),
    askChangedAt: iso(s?.askChangedAt),
    askAgeH: stx.askChf != null ? ageHours(s?.askReadAt ?? s?.askChangedAt ?? null, input.now) : null,
    askChangeAgeH: stx.askChf != null ? ageHours(s?.askChangedAt ?? null, input.now) : null,
    clsFound: Boolean(s),
    clsStatus: s?.clsStatus ?? "",
    supplierVariantId: s?.supplierVariantId ?? "",
    offer: h ? { clicks: h.clicks, costChf: h.costChf, conversions: h.conversions, valueChf: h.valueChf } : emptyMetrics(),
    product,
    provenWinner: isProvenWinner(input.productHistory, CFG.rule),
    label3: u ? u.labels[3] : "",
    label4: u ? u.labels[4] : "",
    bucket: decision.bucket,
    reasons: decision.reasons,
  };
}

function labelUsageFromUniverse(
  universe: UniverseOffer[],
  trees: Map<number, { enabled: Set<string>; paused: Set<string> }> | null
): CustomLabelUsage[] {
  const filled = [0, 0, 0, 0, 0];
  for (const o of universe) for (let i = 0; i < 5; i += 1) if ((o.labels[i] ?? "").trim()) filled[i] += 1;
  return [0, 1, 2, 3, 4].map((index) => {
    const live = trees?.get(index);
    const snap = LISTING_TREE_SNAPSHOT_2026_12_10[index] ?? { enabled: [], paused: [] };
    return {
      index,
      feedFillRate: universe.length ? filled[index] / universe.length : 0,
      enabledTreeValues: live ? [...live.enabled] : trees ? [] : snap.enabled,
      pausedTreeValues: live ? [...live.paused] : trees ? [] : snap.paused,
    };
  });
}

function labelActionMap(plan: LabelWritePlan): Map<string, string> {
  const m = new Map<string, string>();
  const add = (id: string, action: string) => m.set(id, m.has(id) ? `${m.get(id)};${action}` : action);
  for (const id of plan.hold.set) add(id, "hold_set_label3");
  for (const id of plan.hold.alreadyOurs) add(id, "hold_already_ours");
  for (const id of plan.hold.alreadyExcludedByOthers) add(id, "hold_already_excluded_by_others");
  for (const c of plan.hold.conflicts) add(c.offerId, `hold_conflict:${c.label}`);
  for (const id of plan.holdUndo.remove) add(id, "hold_undo");
  for (const id of plan.holdUndo.keepPriceCap) add(id, "hold_keep_price_cap");
  for (const id of plan.holdUndo.keepExplorerKill) add(id, "hold_keep_explorer_kill");
  for (const id of plan.holdUndo.superseded) add(id, "hold_superseded");
  for (const id of plan.push.set) add(id, "push_set_label4");
  for (const id of plan.push.alreadyOurs) add(id, "push_already_ours");
  for (const c of plan.push.conflicts) add(c.offerId, `push_conflict:${c.label}`);
  for (const id of plan.pushUndo.remove) add(id, "push_undo");
  return m;
}

export async function runMarketGapPlan(opts: PlanOptions): Promise<{ file: MarketGapPlanFile; lines: string[]; paths: string[] }> {
  const log = opts.log;
  const day = opts.now.toISOString().slice(0, 10);
  const cacheDir = path.resolve(CFG.cache.dir);
  const db = new MarketGapDb(resolveDirectUrl(), CFG.db.statementTimeoutMs);
  try {
    log("universe: live shopping_product read (read-only)...");
    const universe = await loadUniverse({
      merchantId: opts.merchantId,
      language: CFG.universe.language,
      feedLabel: CFG.universe.feedLabel,
      status: CFG.universe.status,
      holdValue: CFG.labels.hold.value,
      cacheDir,
      maxAgeHours: CFG.cache.universeMaxAgeHours,
      refresh: opts.refresh,
      log,
    });
    log(`universe: ${universe.eligible} eligible + ${universe.held} held offers${universe.fromCache ? " (cache)" : ""}`);

    log("benchmark: Merchant price_competitiveness_product_view (read-only)...");
    const bench = await loadBenchmarks({
      merchantId: opts.merchantId,
      cacheDir,
      maxAgeHours: CFG.cache.benchmarkMaxAgeHours,
      refresh: opts.refresh,
      log,
    });
    log(`benchmark: ${bench.rows} rows, ${bench.byOffer.size} offers${bench.fromCache ? " (cache)" : ""}`);

    log(`history: ${opts.historySource}...`);
    const history: HistoryResult =
      opts.historySource === "db"
        ? await loadHistoryFromDb(db, {
            days: CFG.history.days,
            settledAfterDays: CFG.history.settledAfterDays,
            cacheDir,
            pauseMs: CFG.db.pauseMs,
            log,
          })
        : await loadHistoryFromAds({
            days: CFG.history.days,
            cacheDir,
            maxAgeHours: CFG.history.apiMaxAgeHours,
            refresh: opts.refresh,
            log,
          });
    log(`history: ${history.note}; ${history.offers.size} offers with activity, spend CHF ${fmt(history.total.costChf)}`);

    // Population: every eligible offer, plus offers with history that left the universe
    // (sold out, removed) so the spend split covers the same offers as the study.
    const universeByKey = new Map<string, UniverseOffer>();
    for (const o of universe.offers) if (o.offerId) universeByKey.set(o.offerId.toLowerCase(), o);
    // The job's own labelled offers are always evaluated, so a sampled plan still sees them.
    const ledger = await loadLedger(db);
    const ledgerIds = new Set(ledger.rows.map((l) => l.offerId));
    const activeIds = [...new Set([...history.offers.keys(), ...ledgerIds])].filter((k) => parseShopifyOfferId(k));
    const idleIds = [...universeByKey.keys()].filter((k) => !history.offers.has(k) && !ledgerIds.has(k) && parseShopifyOfferId(k));
    const sample = stratifiedSample(activeIds, idleIds, opts.limit);
    log(
      `sample: ${sample.active.kept}/${sample.active.population} offers with history + ${sample.idle.kept}/${sample.idle.population} without` +
        (sample.sampled ? " (deterministic hash sample, weighted)" : "")
    );

    const keys = [...sample.keep.keys()];
    const variantIds = keys.map((k) => parseShopifyOfferId(k)!.variantId);
    const signals = await loadVariantSignals(db, variantIds, { chunkSize: CFG.db.chunkSize, pauseMs: CFG.db.pauseMs, log });
    const physical = await loadPhysicalStock(db);
    const explorerKilled = await loadExplorerKilledProducts(db);

    // Family stats over every offer with history (report only, no DB).
    const famInputs: Array<{ family: string; brand: string; metrics: Metrics }> = [];
    for (const h of history.offers.values()) {
      const u = universeByKey.get(h.offerId);
      const title = u?.title || h.title;
      const brand = u?.brand || h.brand;
      famInputs.push({ family: modelFamily(title, brand), brand: brandKey(brand), metrics: h });
    }
    const famStats = computeFamilyStats(famInputs, CFG.report);

    const rows: PlanRow[] = [];
    for (const key of keys) {
      const ids = parseShopifyOfferId(key)!;
      const h = history.offers.get(key) ?? null;
      const base = buildRow({
        key,
        universe: universeByKey.get(key) ?? null,
        history: h,
        productHistory: history.products.get(ids.productId) ?? null,
        benchmark: bench.byOffer.get(key) ?? null,
        signals: signals.get(ids.variantId) ?? null,
        physicalUnits: physical.get(ids.variantId) ?? 0,
        weight: sample.keep.get(key) ?? 1,
        now: opts.now,
      });
      const fam = famStats.families.get(base.family);
      rows.push({
        ...base,
        familyClicks: fam?.clicks ?? 0,
        familyCvrPooled: fam?.cvrPooled ?? famStats.brands.get(brandKey(base.brand))?.cvrPooled ?? null,
        familyRoasPooled: fam?.roasPooled ?? famStats.brands.get(brandKey(base.brand))?.roasPooled ?? null,
        labelAction: "",
      });
    }

    // Label index: live listing trees (read-only), snapshot of 2026-12-10 as fallback.
    let trees: Awaited<ReturnType<typeof loadListingTreeUsage>> | null = null;
    let treesNote = "live listing trees";
    try {
      trees = await loadListingTreeUsage();
    } catch (err) {
      treesNote = `listing-tree read failed (${(err as Error).message.slice(0, 120)}); 2026-12-10 snapshot used`;
    }
    const labelChoice: LabelIndexChoice = chooseFreeCustomLabelIndex(labelUsageFromUniverse(universe.offers.filter((o) => o.eligible), trees), {
      reserved: { [CFG.labels.hold.index]: "owned by explorer routing (explorer_*, long_tail_all, ads_excluded); HOLD writes ads_excluded here" },
      maxFeedFillRate: 0.01,
      ownValues: [CFG.labels.push.value],
    });
    const pushIndexOk = labelChoice.index === CFG.labels.push.index;
    const pushEnabled = opts.pushLabel && pushIndexOk;

    const ledgerEntries = [
      ...new Map(
        ledger.rows.map((l) => [`${l.offerId}|${l.labelIndex}`, { offerId: l.offerId, labelIndex: l.labelIndex, labelValue: l.labelValue }])
      ).values(),
    ];
    const universeRows = rows.filter((r) => r.inUniverse);
    const eligibleRows = rows.filter((r) => r.eligible);
    const labelPlan = planLabelWrites(
      universeRows.map((r) => ({
        offerId: r.key,
        shopifyProductId: r.productId,
        bucket: r.bucket,
        kind: r.kind,
        priceChf: r.priceChf,
        currentLabel3: r.label3,
        currentLabel4: r.label4,
      })),
      ledgerEntries,
      {
        holdIndex: CFG.labels.hold.index,
        holdValue: CFG.labels.hold.value,
        pushIndex: CFG.labels.push.index,
        pushValue: CFG.labels.push.value,
        protectedRoutingPrefixes: CFG.labels.protectedRoutingPrefixes,
        priceCapChf: CFG.labels.priceCapChf,
        pushEnabled,
        explorerKilledProducts: explorerKilled,
      }
    );
    const actionByKey = labelActionMap(labelPlan);
    for (const r of rows) r.labelAction = actionByKey.get(r.key) ?? "";
    const rowByKey = new Map(rows.map((r) => [r.key, r]));
    const ref = (k: string) => rowByKey.get(k)!;

    const actions: PlanActions = {
      holdSet: labelPlan.hold.set.map((k) => ({ offerId: ref(k).merchantOfferId, productId: ref(k).productId, priceChf: ref(k).priceChf, reasons: ref(k).reasons })),
      holdUndo: labelPlan.holdUndo.remove.map((k) => ({ offerId: ref(k).merchantOfferId, productId: ref(k).productId, priceChf: ref(k).priceChf })),
      holdSuperseded: labelPlan.holdUndo.superseded.map((k) => ref(k).merchantOfferId),
      pushSet: labelPlan.push.set.map((k) => ({ offerId: ref(k).merchantOfferId, productId: ref(k).productId })),
      pushUndo: labelPlan.pushUndo.remove.map((k) => ref(k).merchantOfferId),
    };

    // ---- summary ----
    type Agg = Metrics & { offers: number; models: Set<string>; uOffers: number; uModels: Set<string> };
    const agg = new Map<Bucket, Agg>(
      BUCKETS.map((b) => [b, { ...emptyMetrics(), offers: 0, models: new Set<string>(), uOffers: 0, uModels: new Set<string>() }])
    );
    const tot = emptyMetrics();
    for (const r of rows) {
      const a = agg.get(r.bucket)!;
      a.offers += r.weight;
      a.models.add(r.productId);
      if (r.eligible) {
        a.uOffers += r.weight;
        a.uModels.add(r.productId);
      }
      // History rows have weight 1 whenever every offer with history fits in --limit.
      a.clicks += r.offer.clicks * r.weight;
      a.costChf += r.offer.costChf * r.weight;
      a.conversions += r.offer.conversions * r.weight;
      a.valueChf += r.offer.valueChf * r.weight;
      tot.clicks += r.offer.clicks * r.weight;
      tot.costChf += r.offer.costChf * r.weight;
      tot.conversions += r.offer.conversions * r.weight;
      tot.valueChf += r.offer.valueChf * r.weight;
    }
    const byModelBuckets = new Map<string, Set<Bucket>>();
    for (const r of rows) {
      const s = byModelBuckets.get(r.productId) ?? new Set<Bucket>();
      s.add(r.bucket);
      byModelBuckets.set(r.productId, s);
    }
    const mixedModels = [...byModelBuckets.values()].filter((s) => s.size > 1).length;

    const cov = (pred: (r: PlanRow) => boolean, set: PlanRow[], w: (r: PlanRow) => number) => {
      const total = set.reduce((s, r) => s + w(r), 0);
      return total ? set.filter(pred).reduce((s, r) => s + w(r), 0) / total : null;
    };
    const byWeight = (r: PlanRow) => r.weight;
    const bySpend = (r: PlanRow) => r.offer.costChf * r.weight;
    const linked = (r: PlanRow) => r.priceChf != null && r.askChf != null && r.retailUsd != null;
    const activeRows = rows.filter((r) => r.offer.costChf > 0);
    const coverage = {
      eligible: {
        price: cov((r) => r.priceChf != null, eligibleRows, byWeight),
        listingRow: cov((r) => r.clsFound, eligibleRows, byWeight),
        stockxAsk: cov((r) => r.askChf != null, eligibleRows, byWeight),
        kickdbRetail: cov((r) => r.retailUsd != null, eligibleRows, byWeight),
        kickdbRetailWithTraitFallback: cov((r) => r.retailUsd != null || r.retailTraitUsd != null, eligibleRows, byWeight),
        benchmark: cov((r) => r.benchmarkChf != null, eligibleRows, byWeight),
        link: cov(linked, eligibleRows, byWeight),
      },
      spend90d: {
        stockxAsk: cov((r) => r.askChf != null, activeRows, bySpend),
        kickdbRetail: cov((r) => r.retailUsd != null, activeRows, bySpend),
        benchmark: cov((r) => r.benchmarkChf != null, activeRows, bySpend),
        link: cov(linked, activeRows, bySpend),
        eligibleNow: cov((r) => r.eligible, activeRows, bySpend),
      },
    };
    const traitGain = eligibleRows.filter((r) => r.retailUsd == null && r.retailTraitUsd != null);
    const traitGainOffers = traitGain.reduce((s, r) => s + r.weight, 0);
    const traitGainHoldToOther = traitGain.filter((r) => r.bucket === "HOLD" && r.reasons.length === 1 && r.reasons[0] === "no_kickdb_retail").reduce((s, r) => s + r.weight, 0);
    const askRows = eligibleRows.filter((r) => r.askChf != null);
    const askAgeMedian = weightedMedian(askRows.filter((r) => r.askAgeH != null).map((r) => [r.askAgeH!, r.weight]));
    const askChangeMedian = weightedMedian(askRows.filter((r) => r.askChangeAgeH != null).map((r) => [r.askChangeAgeH!, r.weight]));
    const provenSaved = rows.filter((r) => r.reasons.includes("proven_winner_not_held"));
    const inStoreRows = rows.filter((r) => r.inStore);
    const conflictCounts = new Map<string, number>();
    for (const c of labelPlan.hold.conflicts) conflictCounts.set(c.label, (conflictCounts.get(c.label) ?? 0) + 1);
    const holdReasonCounts = new Map<string, number>();
    for (const r of rows) if (r.bucket === "HOLD") for (const why of r.reasons) holdReasonCounts.set(why, (holdReasonCounts.get(why) ?? 0) + r.weight);

    const bucketSummary = Object.fromEntries(
      BUCKETS.map((b) => {
        const a = agg.get(b)!;
        return [
          b,
          {
            offersEst: Math.round(a.offers),
            modelsInSample: a.models.size,
            eligibleOffersEst: Math.round(a.uOffers),
            eligibleModelsInSample: a.uModels.size,
            clicks90d: Math.round(a.clicks),
            spend90dChf: Math.round(a.costChf * 100) / 100,
            value90dChf: Math.round(a.valueChf * 100) / 100,
            conversions90d: Math.round(a.conversions * 10) / 10,
            roas90d: roas(a),
            spendShare: tot.costChf ? a.costChf / tot.costChf : null,
            study: MARKET_GAP_STUDY_SPLIT[b],
          },
        ];
      })
    );

    const summary = {
      day,
      ruleVersion: MARKET_GAP_RULE_VERSION,
      universe: {
        eligible: universe.eligible,
        held: universe.held,
        inStoreByStatus: universe.inStoreByStatus,
        fetchedAt: universe.fetchedAt,
        fromCache: universe.fromCache,
      },
      benchmark: { rows: bench.rows, offers: bench.byOffer.size, fetchedAt: bench.fetchedAt },
      history: { source: history.source, start: history.start, end: history.end, note: history.note, offers: history.offers.size, total: history.total },
      sample: { active: sample.active, idle: sample.idle, sampled: sample.sampled, limit: opts.limit },
      buckets: bucketSummary,
      total90d: { ...tot, roas: roas(tot) },
      mixedModels,
      coverage,
      retailTraitFallback: { enabled: CFG.signals.retailTraitFallback, offersGainingRetailEst: Math.round(traitGainOffers), holdOnlyForRetailEst: Math.round(traitGainHoldToOther) },
      askAgeHoursMedian: { lastRead: askAgeMedian, lastChange: askChangeMedian },
      provenWinnersNotHeld: { offers: provenSaved.length, models: new Set(provenSaved.map((r) => r.productId)).size },
      inStore: { offers: inStoreRows.length },
      holdReasonsEst: Object.fromEntries([...holdReasonCounts.entries()].map(([k, v]) => [k, Math.round(v)])),
      labels: {
        holdSet: labelPlan.hold.set.length,
        holdAlreadyOurs: labelPlan.hold.alreadyOurs.length,
        holdAlreadyExcludedByOthers: labelPlan.hold.alreadyExcludedByOthers.length,
        holdConflicts: Object.fromEntries(conflictCounts),
        holdConflictsRouting: labelPlan.hold.conflicts.filter((c) => c.routing).length,
        holdUndo: labelPlan.holdUndo.remove.length,
        holdKeepPriceCap: labelPlan.holdUndo.keepPriceCap.length,
        holdKeepExplorerKill: labelPlan.holdUndo.keepExplorerKill.length,
        holdSuperseded: labelPlan.holdUndo.superseded.length,
        pushEnabled,
        pushSet: labelPlan.push.set.length,
        pushConflicts: labelPlan.push.conflicts.length,
        pushSkippedNotSneaker: labelPlan.push.skippedNotSneaker,
        pushUndo: labelPlan.pushUndo.remove.length,
        ledgerPresent: ledger.present,
        ledgerActiveRows: ledger.rows.length,
        ledgerNotInUniverse: labelPlan.ledgerNotInUniverse,
        merchantWritesIfApplied:
          (labelPlan.hold.set.length + labelPlan.holdUndo.remove.length + labelPlan.push.set.length + labelPlan.pushUndo.remove.length) *
          CFG.labels.languages.length,
      },
      labelIndex: { chosen: labelChoice.index, pushIndexOk, verdicts: labelChoice.verdicts, source: treesNote },
      db: { queries: db.queries, totalMs: db.totalMs, slowest: db.slowest },
    };

    const file: MarketGapPlanFile = {
      kind: "market-gap-plan",
      version: 1,
      ruleVersion: MARKET_GAP_RULE_VERSION,
      createdAt: opts.now.toISOString(),
      planHash: "",
      merchantId: opts.merchantId,
      feedLabel: CFG.labels.feedLabel,
      languages: [...CFG.labels.languages],
      sampled: sample.sampled,
      pushEnabled,
      ledgerPresent: ledger.present,
      labels: CFG.labels,
      rule: CFG.rule,
      actions,
      summary,
    };
    file.planHash = planHashFor(file);

    // ---- files ----
    const outDir = path.resolve(opts.outDir);
    await mkdir(outDir, { recursive: true });
    const offerCsv = path.join(outDir, `market-gap-${day}.csv`);
    const modelCsv = path.join(outDir, `market-gap-models-${day}.csv`);
    const planJson = path.join(outDir, `market-gap-plan-${day}.json`);
    const header = [
      "offer_id", "product_id", "variant_id", "in_feed_read", "eligible", "sample_weight", "title", "brand", "family", "kind", "size",
      "in_store", "in_store_source", "availability", "physical_units", "price_chf", "price_source",
      "stx_ask_chf", "stx_allin_chf", "retail_usd", "retail_source", "retail_trait_usd", "retail_chf_x1_10", "benchmark_chf",
      "price_vs_retail", "price_vs_allin", "price_vs_benchmark", "ask_vs_retail",
      "ask_read_at", "ask_changed_at", "ask_age_h", "ask_change_age_h", "listing_status", "supplier_variant_id",
      "clicks_90d", "cost_90d_chf", "conv_90d", "value_90d_chf", "roas_90d",
      "product_conv_90d", "product_cost_90d_chf", "product_value_90d_chf", "proven_winner",
      "family_clicks_90d", "family_cvr_pooled", "family_roas_pooled",
      "label3_now", "label4_now", "bucket", "reasons", "label_action",
    ];
    const sorted = [...rows].sort((a, b) => b.offer.costChf - a.offer.costChf || a.key.localeCompare(b.key));
    await writeFile(
      offerCsv,
      toCsv(
        header,
        sorted.map((r) => [
          r.merchantOfferId, r.productId, r.variantId, r.inUniverse ? 1 : 0, r.eligible ? 1 : 0, Math.round(r.weight * 1000) / 1000, r.title, r.brand, r.family, r.kind, r.size,
          r.inStore ? 1 : 0, r.inStoreSource, r.availability, r.physicalUnits, r.priceChf, r.priceSource,
          r.askChf, r.allInChf, r.retailUsd, r.retailSource, r.retailTraitUsd, r.retailChf, r.benchmarkChf,
          r.priceVsRetail, r.priceVsAllIn, r.priceVsBenchmark, r.askVsRetail,
          r.askReadAt, r.askChangedAt, r.askAgeH, r.askChangeAgeH, r.clsStatus, r.supplierVariantId,
          r.offer.clicks, Math.round(r.offer.costChf * 100) / 100, Math.round(r.offer.conversions * 100) / 100, Math.round(r.offer.valueChf * 100) / 100, roas(r.offer),
          Math.round(r.product.conversions * 100) / 100, Math.round(r.product.costChf * 100) / 100, Math.round(r.product.valueChf * 100) / 100, r.provenWinner ? 1 : 0,
          r.familyClicks, r.familyCvrPooled, r.familyRoasPooled,
          r.label3, r.label4, r.bucket, r.reasons.join("|"), r.labelAction,
        ])
      )
    );

    type ModelAgg = { title: string; brand: string; family: string; kind: string; counts: Record<Bucket, number>; offers: Metrics; product: Metrics; weight: number };
    const models = new Map<string, ModelAgg>();
    for (const r of rows) {
      const m =
        models.get(r.productId) ??
        { title: r.title, brand: r.brand, family: r.family, kind: r.kind, counts: { PUSH: 0, NORMAL: 0, HOLD: 0 }, offers: emptyMetrics(), product: r.product, weight: 0 };
      m.counts[r.bucket] += 1;
      m.offers.clicks += r.offer.clicks;
      m.offers.costChf += r.offer.costChf;
      m.offers.conversions += r.offer.conversions;
      m.offers.valueChf += r.offer.valueChf;
      m.weight = Math.max(m.weight, r.weight);
      models.set(r.productId, m);
    }
    await writeFile(
      modelCsv,
      toCsv(
        ["product_id", "title", "brand", "family", "kind", "offers_push", "offers_normal", "offers_hold", "main_bucket", "mixed", "product_clicks_90d", "product_cost_90d_chf", "product_conv_90d", "product_value_90d_chf", "product_roas_90d"],
        [...models.entries()]
          .sort((a, b) => b[1].product.costChf - a[1].product.costChf || a[0].localeCompare(b[0]))
          .map(([pid, m]) => {
            const main = BUCKETS.reduce((best, b) => (m.counts[b] > m.counts[best] ? b : best), "NORMAL" as Bucket);
            const mixed = BUCKETS.filter((b) => m.counts[b] > 0).length > 1;
            return [pid, m.title, m.brand, m.family, m.kind, m.counts.PUSH, m.counts.NORMAL, m.counts.HOLD, main, mixed ? 1 : 0, m.product.clicks, Math.round(m.product.costChf * 100) / 100, Math.round(m.product.conversions * 100) / 100, Math.round(m.product.valueChf * 100) / 100, roas(m.product)];
          })
      )
    );
    await writeFile(planJson, JSON.stringify(file, null, 1));

    // ---- console ----
    const lines: string[] = [];
    lines.push(`market-gap:plan (dry-run) rule ${MARKET_GAP_RULE_VERSION}, ${day}`);
    lines.push(
      `universe: ${fmt(universe.eligible)} eligible ${CFG.universe.feedLabel}/${CFG.universe.language} offers + ${fmt(universe.held)} held (NOT_ELIGIBLE, label 3 = ${CFG.labels.hold.value}) (live shopping_product${universe.fromCache ? ", cached" : ""}); benchmark rows ${fmt(bench.rows)}`
    );
    lines.push(
      `in-store offers in the feed (custom_label_0 = in_store): ${Object.entries(universe.inStoreByStatus).map(([k, v]) => `${k} ${fmt(v)}`).join(", ") || "none"}`
    );
    lines.push(`history: ${history.note}; ${fmt(history.offers.size)} offers with activity; total spend CHF ${fmt(history.total.costChf)}, ROAS ${(roas(history.total) ?? 0).toFixed(2)}`);
    lines.push(
      `sample: ${fmt(sample.active.kept)}/${fmt(sample.active.population)} offers with history + ${fmt(sample.idle.kept)}/${fmt(sample.idle.population)} without` +
        (sample.sampled ? " (weighted estimates below)" : " (complete)")
    );
    lines.push("");
    lines.push("bucket   offers(est)  eligible  models  spend 90d CHF  share  study   value 90d CHF  ROAS  study");
    for (const b of BUCKETS) {
      const s = bucketSummary[b] as { offersEst: number; eligibleOffersEst: number; modelsInSample: number; spend90dChf: number; value90dChf: number; roas90d: number | null; spendShare: number | null };
      lines.push(
        `${b.padEnd(8)} ${fmt(s.offersEst).padStart(11)} ${fmt(s.eligibleOffersEst).padStart(9)} ${fmt(s.modelsInSample).padStart(7)} ${fmt(s.spend90dChf).padStart(14)} ${pct(s.spendShare).padStart(6)} ${pct(MARKET_GAP_STUDY_SPLIT[b].spendShare).padStart(6)} ${fmt(s.value90dChf).padStart(15)} ${(s.roas90d ?? 0).toFixed(2).padStart(5)} ${MARKET_GAP_STUDY_SPLIT[b].roas.toFixed(2).padStart(6)}`
      );
    }
    lines.push(`${"total".padEnd(8)} ${fmt(rows.reduce((s, r) => s + r.weight, 0)).padStart(11)} ${fmt(eligibleRows.reduce((s, r) => s + r.weight, 0)).padStart(9)} ${fmt(byModelBuckets.size).padStart(7)} ${fmt(tot.costChf).padStart(14)} ${"".padStart(6)} ${"".padStart(6)} ${fmt(tot.valueChf).padStart(15)} ${(roas(tot) ?? 0).toFixed(2).padStart(5)}`);
    lines.push(`models with offers in more than one bucket: ${fmt(mixedModels)} (bucketing is per offer; see the models CSV)`);
    lines.push(`HOLD reasons (est. offers): ${[...holdReasonCounts.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${fmt(v)}`).join(", ")}`);
    lines.push(`never held: in store ${fmt(inStoreRows.length)} offers; proven winners ${fmt(provenSaved.length)} offers / ${fmt(summary.provenWinnersNotHeld.models)} models`);
    lines.push("");
    const cu = coverage.eligible;
    const cs = coverage.spend90d;
    lines.push(
      `coverage (eligible offers): price ${pct(cu.price)}, listing row ${pct(cu.listingRow)}, StockX ask ${pct(cu.stockxAsk)}, KickDB retail ${pct(cu.kickdbRetail)} (${pct(cu.kickdbRetailWithTraitFallback)} with the trait fallback), benchmark ${pct(cu.benchmark)}, full link ${pct(cu.link)}`
    );
    lines.push(`coverage (90-day spend): StockX ask ${pct(cs.stockxAsk)}, KickDB retail ${pct(cs.kickdbRetail)}, benchmark ${pct(cs.benchmark)}, full link ${pct(cs.link)}; eligible today ${pct(cs.eligibleNow)}`);
    lines.push(
      `retail trait fallback (${CFG.signals.retailTraitFallback ? "on" : "off"}): would add retail to ~${fmt(traitGainOffers)} eligible offers, ~${fmt(traitGainHoldToOther)} of them held only for missing retail`
    );
    lines.push(`ask age (median hours, report only): last read ${askAgeMedian ?? "n/a"}, last change ${askChangeMedian ?? "n/a"}`);
    lines.push("");
    lines.push(
      `labels if applied: HOLD custom_label_${CFG.labels.hold.index}=${CFG.labels.hold.value} set ${fmt(labelPlan.hold.set.length)}, already ours ${fmt(labelPlan.hold.alreadyOurs.length)}, already excluded by others ${fmt(labelPlan.hold.alreadyExcludedByOthers.length)}, conflicts ${fmt(labelPlan.hold.conflicts.length)} (${[...conflictCounts.entries()].map(([k, v]) => `${k} ${v}`).join(", ") || "none"}); undo ${fmt(labelPlan.holdUndo.remove.length)}`
    );
    lines.push(
      `PUSH custom_label_${CFG.labels.push.index}=${CFG.labels.push.value}: ${pushEnabled ? `set ${fmt(labelPlan.push.set.length)}, conflicts ${fmt(labelPlan.push.conflicts.length)}, not sneakers ${fmt(labelPlan.push.skippedNotSneaker)}` : opts.pushLabel ? "refused (label index check failed)" : "off (pass --push-label to plan it)"}`
    );
    lines.push(`label index check (${treesNote}): ${labelChoice.verdicts.map((v) => `${v.index} ${v.usable ? "free" : "no"}`).join(", ")} -> ${labelChoice.index ?? "none"}`);
    lines.push(`ledger: ${ledger.present ? `${ledger.rows.length} active rows` : "table absent (migration not applied); nothing to undo"}; Merchant writes if applied: ${fmt(summary.labels.merchantWritesIfApplied)} (x${CFG.labels.languages.length} languages)`);
    lines.push(`DB (DIRECT_URL, read-only): ${db.queries} queries, ${(db.totalMs / 1000).toFixed(1)} s, slowest ${(db.slowest.ms / 1000).toFixed(1)} s (${db.slowest.label})`);
    lines.push(`files: ${path.relative(process.cwd(), offerCsv)}, ${path.relative(process.cwd(), modelCsv)}, ${path.relative(process.cwd(), planJson)}`);
    lines.push(`planHash: ${file.planHash}${sample.sampled ? " (sampled plan: market-gap:apply refuses it)" : ""}`);
    return { file, lines, paths: [offerCsv, modelCsv, planJson] };
  } finally {
    await db.end();
  }
}
