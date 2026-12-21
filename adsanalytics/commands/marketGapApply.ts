/**
 * market-gap:apply — executes a market-gap plan file in Merchant Center. NOT RUN YET:
 * it needs the owner's OK, the ledger migration, and MARKET_GAP_APPLY_ENABLED=1.
 *
 *   MARKET_GAP_APPLY_ENABLED=1 npm run ads -- market-gap:apply --confirm=<planHash>
 *       [--plan=tmp/market-gap-plan-YYYY-MM-DD.json] [--max-writes=2000] [--concurrency=8]
 *
 * Same write path as scripts/ads-exclude-price-cap.ts and explorer routing:
 *  - HOLD: custom_label_3 = ads_excluded in the explorer supplemental source
 *    (insertSupplementalProductLabel), only where that source holds no input for the offer.
 *  - HOLD undo: delete the explorer-source input, only for offers the ledger says the job
 *    labelled, only while the input still reads ads_excluded, never for the price cap
 *    (>= 3000 CHF) or explorer kills (re-read now).
 *  - PUSH (only if planned with --push-label): custom_label_4 = mg_push in a dedicated
 *    source, so it never replaces the explorer's label 3 input; undo deletes from it.
 * Every write is recorded in ads_market_gap_labels before the call (pending), then
 * active / failed / removed / superseded.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  deleteSupplementalProductInput,
  extractCustomLabel3,
  getProductInput,
  insertSupplementalProductAttributes,
  insertSupplementalProductLabel,
  MerchantApiError,
  type MerchantProductRef,
} from "@/adsanalytics/explorer/merchantClient";
import { createLimiter } from "@/adsanalytics/explorer/limiter";
import { ensureExplorerSupplementalSource, ensureSupplementalSource } from "@/adsanalytics/explorer/supplementalSource";
import { MARKET_GAP_CONFIG } from "@/adsanalytics/marketGap/config";
import { MarketGapDb, resolveDirectUrl } from "@/adsanalytics/marketGap/db";
import { LEDGER_OWNED_STATUSES, loadExplorerKilledProducts, loadLedger } from "@/adsanalytics/marketGap/dbSignals";
import { applyPreflight, type MarketGapPlanFile } from "@/adsanalytics/marketGap/planFile";
import { EXIT_FAILED, EXIT_OK, logError } from "@/adsanalytics/run";

const CFG = MARKET_GAP_CONFIG;

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function attr(input: Record<string, unknown> | null, key: string): string {
  const attrs = (input?.productAttributes ?? input?.attributes) as Record<string, unknown> | undefined;
  const v = attrs?.[key];
  return v == null ? "" : String(v).trim().toLowerCase();
}

export async function marketGapApplyCommand(options: {
  confirm?: string;
  plan?: string;
  maxWrites?: number;
  concurrency?: number;
}): Promise<number> {
  const planPath = path.resolve(options.plan ?? `tmp/market-gap-plan-${new Date().toISOString().slice(0, 10)}.json`);
  let file: MarketGapPlanFile;
  try {
    file = JSON.parse(await readFile(planPath, "utf8")) as MarketGapPlanFile;
  } catch (err) {
    logError("market_gap.apply.no_plan", { planPath, message: msg(err) });
    return EXIT_FAILED;
  }
  const problems = applyPreflight(file, options.confirm, process.env, new Date());
  if (problems.length) {
    logError("market_gap.apply.refused", { planPath, problems });
    return EXIT_FAILED;
  }

  const db = new MarketGapDb(resolveDirectUrl(), CFG.db.statementTimeoutMs);
  try {
    const ledger = await loadLedger(db);
    if (!ledger.present) {
      logError("market_gap.apply.refused", { problems: ["ads_market_gap_labels is missing: apply migration 20261211010000_ads_market_gap_labels first"] });
      return EXIT_FAILED;
    }
    const merchantId = file.merchantId;
    const languages = file.languages;
    const feedLabel = file.feedLabel;
    const owned = new Set(ledger.rows.map((r) => `${r.offerId}|${r.contentLanguage}|${r.labelIndex}`));
    const explorerKilled = await loadExplorerKilledProducts(db);
    const limit = createLimiter(Math.min(16, Math.max(1, options.concurrency ?? 8)));
    let budget = options.maxWrites ?? 2000;
    const counts: Record<string, number> = {};
    const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);

    const { dataSource: holdSource } = await ensureExplorerSupplementalSource(merchantId);
    const needPush = file.pushEnabled && (file.actions.pushSet.length > 0 || file.actions.pushUndo.length > 0);
    const pushSource = needPush ? (await ensureSupplementalSource(merchantId, CFG.labels.push.sourceName)).dataSource : null;

    const ledgerUpsert = (ref: MerchantProductRef, index: number, value: string, bucket: string, reasons: string, source: string, status: string, error: string | null) =>
      db.write(
        "ledger upsert",
        `INSERT INTO ads_market_gap_labels
           (id, offer_id, content_language, feed_label, label_index, label_value, bucket, reasons, plan_hash, data_source, status, applied_at, last_error, created_at, updated_at)
         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $10 = 'active' THEN now() END, $11, now(), now())
         ON CONFLICT (offer_id, content_language, feed_label, label_index) DO UPDATE SET
           label_value = EXCLUDED.label_value, bucket = EXCLUDED.bucket, reasons = EXCLUDED.reasons,
           plan_hash = EXCLUDED.plan_hash, data_source = EXCLUDED.data_source, status = EXCLUDED.status,
           applied_at = COALESCE(EXCLUDED.applied_at, ads_market_gap_labels.applied_at),
           removed_at = NULL, last_error = EXCLUDED.last_error, updated_at = now()`,
        [ref.offerId, ref.contentLanguage, ref.feedLabel, index, value, bucket, reasons, file.planHash, source, status, error]
      );
    const ledgerClose = (ref: MerchantProductRef, index: number, status: "removed" | "superseded", error: string | null) =>
      db.write(
        "ledger close",
        `UPDATE ads_market_gap_labels SET status = $5, removed_at = now(), last_error = $6, updated_at = now()
         WHERE offer_id = $1 AND content_language = $2 AND feed_label = $3 AND label_index = $4 AND status = ANY($7::text[])`,
        [ref.offerId, ref.contentLanguage, ref.feedLabel, index, status, error, [...LEDGER_OWNED_STATUSES]]
      );

    const refsFor = (offerId: string) => languages.map((contentLanguage) => ({ offerId, contentLanguage, feedLabel }));
    const take = () => (budget > 0 ? (budget -= 1, true) : false);
    const tasks: Array<Promise<void>> = [];

    // HOLD: label 3 = ads_excluded where the explorer source holds nothing for the offer.
    for (const a of file.actions.holdSet) {
      for (const ref of refsFor(a.offerId)) {
        tasks.push(
          limit(async () => {
            const existing = await getProductInput(merchantId, holdSource, ref);
            if (existing) return void bump(`hold_skip_explorer_input:${extractCustomLabel3(existing) ?? ""}`);
            if (!take()) return void bump("hold_deferred_budget");
            await ledgerUpsert(ref, CFG.labels.hold.index, CFG.labels.hold.value, "HOLD", a.reasons.join("|"), holdSource, "pending", null);
            try {
              await insertSupplementalProductLabel(merchantId, holdSource, ref, CFG.labels.hold.value);
              await ledgerUpsert(ref, CFG.labels.hold.index, CFG.labels.hold.value, "HOLD", a.reasons.join("|"), holdSource, "active", null);
              bump("hold_set");
            } catch (err) {
              await ledgerUpsert(ref, CFG.labels.hold.index, CFG.labels.hold.value, "HOLD", a.reasons.join("|"), holdSource, "failed", msg(err).slice(0, 2000));
              bump("hold_failed");
            }
          })
        );
      }
    }

    // HOLD undo: only our own ledger rows, only while the input still reads ads_excluded.
    for (const a of file.actions.holdUndo) {
      for (const ref of refsFor(a.offerId)) {
        tasks.push(
          limit(async () => {
            if (!owned.has(`${ref.offerId.toLowerCase()}|${ref.contentLanguage}|${CFG.labels.hold.index}`)) return void bump("undo_skip_not_ours");
            if (Number(a.priceChf) >= CFG.labels.priceCapChf) return void bump("undo_keep_price_cap");
            if (explorerKilled.has(a.productId)) return void bump("undo_keep_explorer_kill");
            const existing = await getProductInput(merchantId, holdSource, ref);
            if (!existing || attr(existing, "customLabel3") !== CFG.labels.hold.value) {
              await ledgerClose(ref, CFG.labels.hold.index, "superseded", existing ? `label3 now ${attr(existing, "customLabel3")}` : null);
              return void bump("undo_superseded");
            }
            if (!take()) return void bump("undo_deferred_budget");
            try {
              await deleteSupplementalProductInput(merchantId, holdSource, ref);
              await ledgerClose(ref, CFG.labels.hold.index, "removed", null);
              bump("undo_removed");
            } catch (err) {
              if (err instanceof MerchantApiError && err.status === 404) {
                await ledgerClose(ref, CFG.labels.hold.index, "removed", null);
                return void bump("undo_removed");
              }
              bump("undo_failed");
            }
          })
        );
      }
    }

    for (const offerId of file.actions.holdSuperseded) {
      for (const ref of refsFor(offerId)) tasks.push(limit(async () => void (await ledgerClose(ref, CFG.labels.hold.index, "superseded", null), bump("hold_superseded_closed"))));
    }

    // PUSH marker (dedicated source: deleting from it never touches anyone else's labels).
    if (pushSource) {
      for (const a of file.actions.pushSet) {
        for (const ref of refsFor(a.offerId)) {
          tasks.push(
            limit(async () => {
              if (!take()) return void bump("push_deferred_budget");
              await ledgerUpsert(ref, CFG.labels.push.index, CFG.labels.push.value, "PUSH", "", pushSource, "pending", null);
              try {
                await insertSupplementalProductAttributes(merchantId, pushSource, ref, { customLabel4: CFG.labels.push.value });
                await ledgerUpsert(ref, CFG.labels.push.index, CFG.labels.push.value, "PUSH", "", pushSource, "active", null);
                bump("push_set");
              } catch (err) {
                await ledgerUpsert(ref, CFG.labels.push.index, CFG.labels.push.value, "PUSH", "", pushSource, "failed", msg(err).slice(0, 2000));
                bump("push_failed");
              }
            })
          );
        }
      }
      for (const offerId of file.actions.pushUndo) {
        for (const ref of refsFor(offerId)) {
          tasks.push(
            limit(async () => {
              if (!take()) return void bump("push_undo_deferred_budget");
              try {
                await deleteSupplementalProductInput(merchantId, pushSource, ref);
              } catch (err) {
                if (!(err instanceof MerchantApiError && err.status === 404)) return void bump("push_undo_failed");
              }
              await ledgerClose(ref, CFG.labels.push.index, "removed", null);
              bump("push_undo_removed");
            })
          );
        }
      }
    }

    // allSettled: one failing offer (e.g. a Merchant read error) must not abort the others
    // or close the DB while writes are in flight.
    const settled = await Promise.allSettled(tasks);
    const errors = settled.flatMap((s) => (s.status === "rejected" ? [msg(s.reason)] : []));
    if (errors.length) counts.task_errors = errors.length;
    console.info(
      JSON.stringify({ planHash: file.planHash, merchantId, holdSource, pushSource, counts, remainingBudget: budget, sampleErrors: errors.slice(0, 5) }, null, 1)
    );
    return errors.length ? EXIT_FAILED : EXIT_OK;
  } catch (err) {
    logError("market_gap.apply.failed", { message: msg(err) });
    return EXIT_FAILED;
  } finally {
    await db.end();
  }
}
