import { answerPendingCancelRequests, type CancelAnswer } from "./cancelRequests";
import { sendAutoEoln, type EolnResult } from "./autoEoln";
import { sendOrdrUpdates, type OrdrUpdateResult } from "./ordrUpdates";
import { flag } from "./followUpRules";

/**
 * The EDI messages we send after the order, on the worker's clock:
 *   CANR  answer to a Galaxus cancel request       GALAXUS_EDI_CANR_AUTO     default on  (a CANP must be answered)
 *   EOLN  we cancel what we cannot deliver          GALAXUS_EDI_EOLN_AUTO     default off
 *   ORDR  new arrival dates from the StockX buys    GALAXUS_EDI_ORDR_UPDATES  default on since 2026-12-30
 *
 * 2026-12-30: Galaxus validated the tests and reads EOLN on Live. Théo: date updates go on; "aucune annulation
 * automatique" before we are fully sure it is the right choice, so EOLN stays off and nothing is cancelled by itself.
 * ORDR is a base message: it never needed an activation on the Galaxus side.
 */

export type FollowUpSummary = {
  canr: CancelAnswer[];
  eoln: EolnResult[];
  ordr: OrdrUpdateResult[];
  skipped: string[];
  errors: string[];
};

export async function runEdiFollowUps(opts: { dryRun?: boolean; now?: Date; only?: Array<"canr" | "eoln" | "ordr"> } = {}): Promise<FollowUpSummary> {
  const only = opts.only ?? ["canr", "eoln", "ordr"];
  const summary: FollowUpSummary = { canr: [], eoln: [], ordr: [], skipped: [], errors: [] };
  if (only.includes("canr")) {
    if (flag("GALAXUS_EDI_CANR_AUTO", true)) {
      try {
        summary.canr = await answerPendingCancelRequests({ dryRun: opts.dryRun, now: opts.now });
      } catch (err) {
        summary.errors.push(`canr: ${(err as Error)?.message ?? err}`);
      }
    } else summary.skipped.push("canr");
  }
  if (only.includes("eoln")) {
    if (flag("GALAXUS_EDI_EOLN_AUTO", false)) {
      try {
        summary.eoln = await sendAutoEoln({ dryRun: opts.dryRun, now: opts.now });
      } catch (err) {
        summary.errors.push(`eoln: ${(err as Error)?.message ?? err}`);
      }
    } else summary.skipped.push("eoln");
  }
  if (only.includes("ordr")) {
    if (flag("GALAXUS_EDI_ORDR_UPDATES", true)) {
      try {
        summary.ordr = await sendOrdrUpdates({ dryRun: opts.dryRun, now: opts.now });
      } catch (err) {
        summary.errors.push(`ordr: ${(err as Error)?.message ?? err}`);
      }
    } else summary.skipped.push("ordr");
  }
  return summary;
}
