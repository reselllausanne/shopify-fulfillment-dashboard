/**
 * market-gap:plan — dry-run only. See adsanalytics/marketGap/plan.ts.
 *
 *   TZ=UTC npm run ads -- market-gap:plan [--limit=N] [--refresh] [--history-source=api|db] [--push-label]
 */
import { MARKET_GAP_CONFIG } from "@/adsanalytics/marketGap/config";
import type { HistorySource } from "@/adsanalytics/marketGap/history";
import { runMarketGapPlan } from "@/adsanalytics/marketGap/plan";
import { EXIT_FAILED, EXIT_OK, logError } from "@/adsanalytics/run";

export const MARKET_GAP_DEFAULT_MERCHANT_ID = "669442699";

export function marketGapMerchantId(env: Record<string, string | undefined> = process.env): string {
  return String(env.GOOGLE_MERCHANT_ID?.trim() || MARKET_GAP_DEFAULT_MERCHANT_ID);
}

export async function marketGapPlanCommand(options: {
  limit?: number;
  refresh?: boolean;
  historySource?: string;
  pushLabel?: boolean;
}): Promise<number> {
  const historySource = (options.historySource ?? MARKET_GAP_CONFIG.history.source) as HistorySource;
  if (historySource !== "api" && historySource !== "db") {
    logError("market_gap.plan.bad_flag", { historySource });
    return EXIT_FAILED;
  }
  try {
    const t0 = Date.now();
    const { lines } = await runMarketGapPlan({
      merchantId: marketGapMerchantId(),
      limit: options.limit ?? null,
      refresh: Boolean(options.refresh),
      historySource,
      pushLabel: Boolean(options.pushLabel),
      outDir: "tmp",
      now: new Date(),
      log: (msg) => console.error(`[market-gap] ${msg}`),
    });
    console.info(lines.join("\n"));
    console.info(`done in ${Math.round((Date.now() - t0) / 1000)} s; nothing was written to Google Ads, Merchant Center or Shopify`);
    return EXIT_OK;
  } catch (err) {
    logError("market_gap.plan.failed", { message: err instanceof Error ? err.message : String(err) });
    return EXIT_FAILED;
  }
}
