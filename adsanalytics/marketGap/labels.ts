/**
 * Which Merchant custom label carries what, and which label writes a plan implies. Pure.
 *
 * Measured 2026-12-10 (live listing trees + current feed):
 *   0  feed category (sneakers, vetements, in_store ...)      -> ENABLED PMax trees filter on it
 *      (they include only "sneakers": every ELIGIBLE offer is sneakers; in_store and
 *      vetements offers are NOT_ELIGIBLE today)
 *   1  feed brand group (nike, adidas, jordan ..., ~100% set)  -> ENABLED PMax trees filter on it
 *   2  feed sub-type (run / bball / hoodie, 4% set)            -> ENABLED PMax trees filter on it
 *   3  explorer routing (explorer_*, long_tail_all, ads_excluded) -> owned by explorer routing
 *   4  feed (puffer / t-shirt / fog, 0.05% set)                -> only PAUSED trees ("ap")
 * HOLD goes through label 3 (ads_excluded, the routing machine's kill value); the optional
 * PUSH marker can only live in label 4.
 */
import type { Bucket } from "@/adsanalytics/marketGap/rule";
import { SNEAKER_KINDS } from "@/adsanalytics/marketGap/family";

export type CustomLabelUsage = {
  index: number;
  /** Share of current offers with a non-empty (processed) value. */
  feedFillRate: number;
  /** Values ENABLED campaign listing trees filter on. */
  enabledTreeValues: string[];
  /** Values PAUSED campaign listing trees filter on. */
  pausedTreeValues: string[];
};

export type LabelIndexVerdict = { index: number; usable: boolean; why: string };

export type LabelIndexChoice = { index: number | null; verdicts: LabelIndexVerdict[] };

/** Snapshot of the live listing trees read on 2026-12-10 (read-only GAQL), for the report. */
export const LISTING_TREE_SNAPSHOT_2026_12_10: Record<number, { enabled: string[]; paused: string[] }> = {
  0: { enabled: ["sneakers"], paused: ["sneakers", "collectibles", "watches"] },
  1: { enabled: ["adidas", "nike", "jordan", "asics", "saucony", "new balance", "on", "onitsuka tiger", "under armour", "maison mihara", "yeezy"], paused: ["lego", "pokemon"] },
  2: { enabled: ["bball", "run", "hoodie"], paused: ["bball", "run"] },
  3: { enabled: ["ads_excluded"], paused: ["long_tail_all", "explorer_active", "explorer_active_nike", "explorer_active_jordan", "explorer_active_adidas"] },
  4: { enabled: [], paused: ["ap"] },
};

/**
 * Pick the custom label index a new marker may use: not owned by another system, not
 * filtered on by any ENABLED listing tree, nearly empty in the feed, and with no value
 * collision in PAUSED trees. Lowest fill rate wins.
 */
export function chooseFreeCustomLabelIndex(
  usage: CustomLabelUsage[],
  opts: { reserved: Record<number, string>; maxFeedFillRate: number; ownValues: string[] }
): LabelIndexChoice {
  const verdicts: LabelIndexVerdict[] = [];
  const own = new Set(opts.ownValues.map((v) => v.toLowerCase()));
  for (const u of [...usage].sort((a, b) => a.index - b.index)) {
    const pct = `${(u.feedFillRate * 100).toFixed(2)}%`;
    if (opts.reserved[u.index]) {
      verdicts.push({ index: u.index, usable: false, why: opts.reserved[u.index] });
    } else if (u.enabledTreeValues.length > 0) {
      verdicts.push({
        index: u.index,
        usable: false,
        why: `enabled campaign listing trees filter on it (${u.enabledTreeValues.slice(0, 6).join(", ")})`,
      });
    } else if (u.feedFillRate > opts.maxFeedFillRate) {
      verdicts.push({ index: u.index, usable: false, why: `the feed already fills it for ${pct} of offers` });
    } else if (u.pausedTreeValues.some((v) => own.has(v.toLowerCase()))) {
      verdicts.push({ index: u.index, usable: false, why: "a paused listing tree uses one of our values" });
    } else {
      const paused = u.pausedTreeValues.length ? `; paused trees only (${u.pausedTreeValues.join(", ")})` : "";
      verdicts.push({ index: u.index, usable: true, why: `free: feed fill ${pct}, no enabled tree${paused}` });
    }
  }
  const usable = usage
    .filter((u) => verdicts.find((v) => v.index === u.index)?.usable)
    .sort((a, b) => a.feedFillRate - b.feedFillRate || b.index - a.index);
  return { index: usable[0]?.index ?? null, verdicts };
}

export type LabelPlanOffer = {
  offerId: string;
  shopifyProductId: string;
  bucket: Bucket;
  kind: string;
  priceChf: number | null;
  /** Processed (feed + supplemental) value as Google sees it today. */
  currentLabel3: string;
  currentLabel4: string;
};

export type LedgerEntry = {
  offerId: string;
  labelIndex: number;
  labelValue: string;
};

export type LabelWritePlan = {
  hold: {
    /** Empty label 3 today: write ads_excluded and record it. */
    set: string[];
    /** Already ads_excluded by someone else (price cap, explorer kill): never ours, untouched. */
    alreadyExcludedByOthers: string[];
    /** Already ads_excluded by this job: nothing to do. */
    alreadyOurs: string[];
    /** Another label 3 value present (explorer_* / long_tail_all = routing): reported, never overwritten. */
    conflicts: Array<{ offerId: string; label: string; routing: boolean }>;
  };
  holdUndo: {
    /** Our ads_excluded on an offer that is no longer HOLD: delete it. */
    remove: string[];
    /** Price at or above the price cap: the price-cap rule wants the label, keep it. */
    keepPriceCap: string[];
    /** The explorer killed the product too: keep. */
    keepExplorerKill: string[];
    /** Our label is no longer there (routing took the offer over): close the ledger row only. */
    superseded: string[];
  };
  push: {
    set: string[];
    alreadyOurs: string[];
    /** The feed sets label 4 itself (feed values win over supplemental ones). */
    conflicts: Array<{ offerId: string; label: string }>;
    /** PUSH but not a sneaker: no marker by design. */
    skippedNotSneaker: number;
  };
  pushUndo: { remove: string[] };
  /** Ledger rows whose offer is not in today's universe: left alone. */
  ledgerNotInUniverse: number;
};

export function planLabelWrites(
  offers: LabelPlanOffer[],
  ledger: LedgerEntry[],
  opts: {
    holdIndex: number;
    holdValue: string;
    pushIndex: number;
    pushValue: string;
    protectedRoutingPrefixes: readonly string[];
    priceCapChf: number;
    pushEnabled: boolean;
    explorerKilledProducts?: Set<string>;
  }
): LabelWritePlan {
  const ownHold = new Set(ledger.filter((l) => l.labelIndex === opts.holdIndex).map((l) => l.offerId));
  const ownPush = new Set(ledger.filter((l) => l.labelIndex === opts.pushIndex).map((l) => l.offerId));
  const seen = new Set<string>();
  const plan: LabelWritePlan = {
    hold: { set: [], alreadyExcludedByOthers: [], alreadyOurs: [], conflicts: [] },
    holdUndo: { remove: [], keepPriceCap: [], keepExplorerKill: [], superseded: [] },
    push: { set: [], alreadyOurs: [], conflicts: [], skippedNotSneaker: 0 },
    pushUndo: { remove: [] },
    ledgerNotInUniverse: 0,
  };
  const sneaker = new Set<string>(SNEAKER_KINDS);

  for (const o of offers) {
    seen.add(o.offerId);
    const l3 = (o.currentLabel3 ?? "").trim().toLowerCase();
    const l4 = (o.currentLabel4 ?? "").trim().toLowerCase();

    if (o.bucket === "HOLD") {
      if (l3 === "") plan.hold.set.push(o.offerId);
      else if (l3 === opts.holdValue) {
        if (ownHold.has(o.offerId)) plan.hold.alreadyOurs.push(o.offerId);
        else plan.hold.alreadyExcludedByOthers.push(o.offerId);
      } else {
        plan.hold.conflicts.push({
          offerId: o.offerId,
          label: l3,
          routing: isRoutingLabel(l3, opts.protectedRoutingPrefixes),
        });
      }
    } else if (ownHold.has(o.offerId)) {
      if (l3 !== opts.holdValue) plan.holdUndo.superseded.push(o.offerId);
      else if (Number(o.priceChf) >= opts.priceCapChf) plan.holdUndo.keepPriceCap.push(o.offerId);
      else if (opts.explorerKilledProducts?.has(o.shopifyProductId)) plan.holdUndo.keepExplorerKill.push(o.offerId);
      else plan.holdUndo.remove.push(o.offerId);
    }

    const wantsPush = opts.pushEnabled && o.bucket === "PUSH";
    if (wantsPush && !sneaker.has(o.kind)) plan.push.skippedNotSneaker += 1;
    if (wantsPush && sneaker.has(o.kind)) {
      if (l4 === "") plan.push.set.push(o.offerId);
      else if (l4 === opts.pushValue) plan.push.alreadyOurs.push(o.offerId);
      else plan.push.conflicts.push({ offerId: o.offerId, label: l4 });
    } else if (ownPush.has(o.offerId)) {
      plan.pushUndo.remove.push(o.offerId);
    }
  }
  const ledgerOffers = new Set(ledger.map((l) => l.offerId));
  for (const id of ledgerOffers) if (!seen.has(id)) plan.ledgerNotInUniverse += 1;
  return plan;
}

export function isRoutingLabel(label: string, prefixes: readonly string[]): boolean {
  const l = label.trim().toLowerCase();
  return prefixes.some((p) => l.startsWith(p));
}
