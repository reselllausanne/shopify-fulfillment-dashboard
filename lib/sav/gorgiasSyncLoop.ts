import { runSavGorgiasPass } from "./gorgiasSync";

/**
 * The SAV's tickets from inside the background worker (scripts/workers/opsBackgroundWorker.ts): one pass every
 * 10 minutes (lib/sav/gorgiasSync.ts). Off unless SAV_GORGIAS_TICKETS=1; writes also need SAV_ACTIONS_ENABLED.
 * One pass at a time; a failed pass is logged and the next one tries again.
 */
export const SAV_GORGIAS_EVERY_MS = 10 * 60_000;

export function startSavGorgiasLoop(): void {
  if (process.env.SAV_GORGIAS_TICKETS !== "1") {
    console.info("[sav-gorgias] off (SAV_GORGIAS_TICKETS=1 switches it on, after a dry run: scripts/sav/gorgias-sync.ts)");
    return;
  }
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await runSavGorgiasPass({ apply: true });
      const moved = r.opened.length + r.tasksClosed.length + r.notes.length + r.lateInformed.length + r.reopened.length;
      if (moved || r.errors.length) {
        console.info("[sav-gorgias] pass", { opened: r.opened, tasksClosed: r.tasksClosed, notes: r.notes, lateInformed: r.lateInformed, reopened: r.reopened, skipped: r.skipped.length, errors: r.errors });
      }
    } catch (err) {
      console.warn("[sav-gorgias] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  };
  setTimeout(() => void tick(), 60_000);
  setInterval(() => void tick(), SAV_GORGIAS_EVERY_MS);
  console.info("[sav-gorgias] on: one pass every 10 minutes");
}
