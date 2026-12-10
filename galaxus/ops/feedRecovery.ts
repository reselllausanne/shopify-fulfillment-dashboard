import { skipGalaxusFeedValidationForTrigger } from "@/galaxus/feedExecutor";
import type { FeedScope, FeedTriggerSource } from "@/galaxus/ops/types";

/**
 * Trigger source to re-queue a crashed feed run under.
 *
 * Re-queuing as "manual" (the old behaviour) turned every recovery run into the heaviest
 * possible build: no snapshot path, full `check-all` validation. Measured 2026-12-09:
 * 8/8 "manual" recovery runs died at ~145 min while the original stx-refresh runs shipped
 * in 113–132 min. Keep the source of the run that died, preferring one that skips the
 * validation pass; "manual" only when nothing usable is known.
 */
export function recoveryTriggerSource(
  sources: Array<string | null | undefined>
): FeedTriggerSource {
  const known = sources
    .map((s) => String(s ?? "").trim())
    .filter((s) => s.length > 0 && s !== "manual" && s !== "unknown");
  const fast = known.find((s) => skipGalaxusFeedValidationForTrigger(s));
  if (fast) return fast as FeedTriggerSource;
  if (known.length > 0) return known[0] as FeedTriggerSource;
  return "manual";
}

/**
 * Scopes that each produce StockData/PriceData from a full catalog build. Two of them in
 * flight in one process means two live catalog exports in the same heap (the 2026-12-08/09
 * crash clusters all started with `stock` + `stock-price` 1–2 min apart). One at a time:
 * the second is queued and drains when the first finalizes.
 */
export const DATA_FEED_SCOPES: readonly FeedScope[] = ["stock", "price", "stock-price", "full"];

/** Other data-feed scopes whose in-flight run must finish before `scope` may start. */
export function conflictingDataFeedScopes(scope: FeedScope): FeedScope[] {
  if (!DATA_FEED_SCOPES.includes(scope)) return [];
  return DATA_FEED_SCOPES.filter((s) => s !== scope);
}
