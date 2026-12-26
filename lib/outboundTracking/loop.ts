import { withAdvisoryLock } from "@/galaxus/jobs/advisoryLock";
import { OUTBOUND_INTERVAL_MS } from "./rules";
import { settleResentParcels } from "./resent";
import { OUTBOUND_JOB, outboundTrackingEnabled, runOutboundTrackingPass } from "./run";

/**
 * The outbound parcel watch from inside the background worker (scripts/workers/opsBackgroundWorker.ts): one pass
 * two minutes after start, then every two hours. One worker at a time (advisory lock). On by default when the
 * Swiss Post tracking credentials exist; OUTBOUND_TRACKING_ENABLED=0 switches it off.
 */
export function startOutboundTrackingLoop(): void {
  if (!outboundTrackingEnabled()) {
    console.info("[outbound-tracking] off (no Swiss Post tracking credentials, or OUTBOUND_TRACKING_ENABLED=0)");
    return;
  }
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const locked = await withAdvisoryLock(`ops:${OUTBOUND_JOB}`, () => runOutboundTrackingPass({ now: new Date() }));
      if (!locked.locked) console.info("[outbound-tracking] pass skipped: another worker holds it");
      else {
        const s = locked.result;
        console.info("[outbound-tracking] pass", { listed: s.listed, added: s.added, following: s.following, stopped: s.stopped, asked: s.asked, answered: s.answered, returned: s.returned, filesOpened: s.filesOpened, tasksOpened: s.tasksOpened, overCap: s.overCap, stoppedEarly: s.stoppedEarly, warnings: s.warnings.slice(0, 3) });
        // A parcel that came back and left again is no longer a return (lib/outboundTracking/resent.ts).
        const again = await settleResentParcels();
        if (again.length) console.info("[outbound-tracking] sent again", again.map((r) => r.orderName));
      }
    } catch (err) {
      console.error("[outbound-tracking] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), OUTBOUND_INTERVAL_MS).unref?.();
    }
  };
  console.info("[outbound-tracking] loop start", { everyMinutes: OUTBOUND_INTERVAL_MS / 60_000 });
  setTimeout(() => void tick(), 2 * 60_000).unref?.();
}
