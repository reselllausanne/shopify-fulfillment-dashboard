/**
 * The plan file market-gap:plan writes and market-gap:apply executes, its hash, and the
 * offline checks apply runs before any network call. Pure.
 */
import { createHash } from "node:crypto";

import type { MARKET_GAP_CONFIG } from "@/adsanalytics/marketGap/config";

export type PlanActions = {
  holdSet: Array<{ offerId: string; productId: string; priceChf: number | null; reasons: string[] }>;
  holdUndo: Array<{ offerId: string; productId: string; priceChf: number | null }>;
  holdSuperseded: string[];
  pushSet: Array<{ offerId: string; productId: string }>;
  pushUndo: string[];
};

export type MarketGapPlanFile = {
  kind: "market-gap-plan";
  version: 1;
  ruleVersion: string;
  createdAt: string;
  planHash: string;
  merchantId: string;
  feedLabel: string;
  languages: string[];
  sampled: boolean;
  pushEnabled: boolean;
  ledgerPresent: boolean;
  labels: (typeof MARKET_GAP_CONFIG)["labels"];
  rule: (typeof MARKET_GAP_CONFIG)["rule"];
  actions: PlanActions;
  summary: Record<string, unknown>;
};

export const MAX_PLAN_AGE_HOURS = 24;

/** sha256 (16 hex) of everything apply acts on; the summary is deliberately left out. */
export function planHashFor(
  file: Pick<MarketGapPlanFile, "ruleVersion" | "rule" | "labels" | "pushEnabled" | "merchantId" | "languages" | "feedLabel" | "sampled" | "actions">
): string {
  const payload = {
    ruleVersion: file.ruleVersion,
    rule: file.rule,
    labels: file.labels,
    pushEnabled: file.pushEnabled,
    merchantId: file.merchantId,
    languages: file.languages,
    feedLabel: file.feedLabel,
    sampled: file.sampled,
    actions: file.actions,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/** Offline refusals: wrong kind, edited file, wrong --confirm, sampled, stale, owner gate off. */
export function applyPreflight(
  file: MarketGapPlanFile,
  confirm: string | undefined,
  env: Record<string, string | undefined>,
  now: Date
): string[] {
  const problems: string[] = [];
  if (file.kind !== "market-gap-plan" || file.version !== 1) problems.push("not a market-gap plan file (v1)");
  const recomputed = planHashFor(file);
  if (recomputed !== file.planHash) problems.push(`plan file was edited: hash ${recomputed} != recorded ${file.planHash}`);
  if (!confirm || confirm !== file.planHash) problems.push(`--confirm must equal the plan hash ${file.planHash}`);
  if (file.sampled) problems.push("plan was built with --limit (sampled); build a full plan to apply");
  const ageH = (now.getTime() - Date.parse(file.createdAt)) / 3_600_000;
  if (!(ageH >= 0 && ageH <= MAX_PLAN_AGE_HOURS)) {
    problems.push(`plan is ${Number.isFinite(ageH) ? ageH.toFixed(1) : "?"} h old (max ${MAX_PLAN_AGE_HOURS} h); re-plan`);
  }
  if (env.MARKET_GAP_APPLY_ENABLED !== "1") problems.push("MARKET_GAP_APPLY_ENABLED=1 is not set (owner gate)");
  return problems;
}
