import { zurichParts } from "@/lib/alerts/time";
import { configFromEnv } from "./decide";
import { runUnbuyablePass } from "./scan";

/**
 * The unbuyable-pair refund from inside the background worker (scripts/workers/opsBackgroundWorker.ts): one pass
 * every 30 minutes, in the daytime in Zurich only (the customer reads the mail, the SAV is awake).
 *
 *   on by default (Théo, 2026-12-19): refunds, makes the 10 % code and writes to the customer
 *   UNBUYABLE_REFUND=off    stops it      UNBUYABLE_REFUND=dry    only reports (journal "unbuyable-refund")
 *   UNBUYABLE_REFUND_AFTER_DAYS=5  UNBUYABLE_REFUND_MAX=5: see decide.ts
 */

export const DAY_START_HOUR = 8;
export const DAY_END_HOUR = 19;

/** Pure: is it daytime in Zurich? */
export function inDaytime(now: Date): boolean {
  const h = zurichParts(now).hour;
  return h >= DAY_START_HOUR && h < DAY_END_HOUR;
}

export function startUnbuyableRefundLoop(): void {
  const cfg = configFromEnv();
  if (cfg.mode === "off") {
    console.info("[unbuyable-refund] off (UNBUYABLE_REFUND=off)");
    return;
  }
  const tickMs = 30 * 60_000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (inDaytime(new Date())) {
        const r = await runUnbuyablePass({ cfg });
        console.info("[unbuyable-refund] pass", { mode: r.mode, considered: r.considered, refunded: r.refunded.length, noticed: r.noticed.length, wouldAct: r.wouldAct.length, waiting: r.waiting.length, people: r.people.length, errors: r.errors.length });
        for (const x of [...r.refunded, ...r.noticed]) console.info("[unbuyable-refund]", x.order, x.pair, x.text);
        for (const e of r.errors) console.error("[unbuyable-refund] error", e.order, e.text);
      }
    } catch (err) {
      console.error("[unbuyable-refund] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), tickMs).unref?.();
    }
  };
  console.info("[unbuyable-refund] loop start", cfg);
  setTimeout(() => void tick(), 120_000).unref?.();
}
