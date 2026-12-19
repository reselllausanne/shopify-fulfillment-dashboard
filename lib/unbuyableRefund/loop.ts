import { zurichParts } from "@/lib/alerts/time";
import { configFromEnv } from "./decide";
import { runUnbuyablePass } from "./scan";

/**
 * The unbuyable-pair refund from inside the background worker (scripts/workers/opsBackgroundWorker.ts): one pass
 * every 30 minutes, in the daytime in Zurich only (the customer reads the mail, the SAV is awake).
 *
 *   UNBUYABLE_REFUND=dry    only logs and journals what it would refund (first, on the server)
 *   UNBUYABLE_REFUND=live   refunds and writes to the customer
 *   (anything else: off; nothing starts on deploy)
 *   UNBUYABLE_REFUND_AFTER_DAYS=7  UNBUYABLE_REFUND_MAX=5  UNBUYABLE_VERDICT_MAX_AGE_H=72: see decide.ts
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
    console.info("[unbuyable-refund] off (UNBUYABLE_REFUND=dry|live switches it on; dry first: scripts/unbuyable-refund-pass.ts)");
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
        console.info("[unbuyable-refund] pass", { mode: r.mode, considered: r.considered, refunded: r.refunded.length, wouldRefund: r.wouldRefund.length, waiting: r.waiting.length, people: r.people.length, errors: r.errors.length });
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
