import { prisma } from "@/app/lib/prisma";
import { zurichParts } from "@/lib/alerts/time";
import { lastLostParcelRun } from "./runs";
import { runLostParcelPass } from "./scan";
import { isBusinessDay } from "./stuck";

/**
 * The parcel watch from inside the background worker (scripts/workers/opsBackgroundWorker.ts): one pass at
 * fixed Zurich times on business days. No cron, no HTTP. A deploy restarts the worker: a pass already made for
 * the current time slot is not made again (the last pass is read from the job log), a missed one is caught up.
 *
 *   LOST_PARCEL_SCAN=1                 switch it on, after the dry run on the server (scripts/lost-parcel-alert.ts);
 *                                      off by default: nothing starts on deploy
 *   LOST_PARCEL_SCAN_AT=08:30,15:30    pass times, Europe/Zurich, Monday to Friday minus Vaud public holidays
 *   other knobs (threshold, window, max reads, push): see scanConfigFromEnv in scan.ts
 */

export const DEFAULT_SLOTS = ["08:30", "15:30"];

/** Pure: "08:30,15:30" → minutes of the day, sorted; unreadable entries are dropped; nothing valid → the defaults. */
export function parseSlots(raw: string | undefined): number[] {
  const read = (list: string[]) =>
    [
      ...new Set(
        list
          .map((s) => /^(\d{1,2}):(\d{2})$/.exec(s.trim()))
          .filter((m): m is RegExpExecArray => m !== null && Number(m[1]) <= 23 && Number(m[2]) <= 59)
          .map((m) => Number(m[1]) * 60 + Number(m[2]))
      ),
    ].sort((a, b) => a - b);
  const slots = read(String(raw ?? "").split(","));
  return slots.length ? slots : read(DEFAULT_SLOTS);
}

/**
 * Pure: the slot (minutes of the day) whose pass is due now, or null. Due = a business day in Zurich, the
 * latest slot of the day already reached, and no pass started since that slot.
 */
export function dueSlot(now: Date, slots: number[], lastRunAt: Date | null): number | null {
  const z = zurichParts(now);
  if (!isBusinessDay(z.ymd)) return null;
  const minutes = z.hour * 60 + z.minute;
  const reached = slots.filter((s) => s <= minutes);
  if (reached.length === 0) return null;
  const slot = reached[reached.length - 1];
  if (lastRunAt) {
    if (lastRunAt.getTime() > now.getTime()) return null;
    const l = zurichParts(lastRunAt);
    if (l.ymd === z.ymd && l.hour * 60 + l.minute >= slot) return null;
  }
  return slot;
}

export function startLostParcelLoop(): void {
  if (process.env.LOST_PARCEL_SCAN !== "1") {
    console.info("[lost-parcel] off (LOST_PARCEL_SCAN=1 switches it on, after the dry run on the server: scripts/lost-parcel-alert.ts)");
    return;
  }
  const slots = parseSlots(process.env.LOST_PARCEL_SCAN_AT);
  const tickMs = 10 * 60_000;
  let lastRunAt: Date | null | undefined;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (lastRunAt === undefined) {
        const last = await lastLostParcelRun(prisma).catch(() => null);
        lastRunAt = last ? new Date(last.at) : null;
      }
      const now = new Date();
      if (dueSlot(now, slots, lastRunAt) !== null) {
        lastRunAt = now;
        const s = await runLostParcelPass({ now });
        console.info("[lost-parcel] pass", {
          watched: s.watched,
          due: s.due,
          checked: s.checked,
          unreadable: s.unreadable,
          stuck: s.stuck,
          opened: s.opened,
          refreshed: s.refreshed,
          closed: s.closed,
          pushed: s.pushed,
          skippedFinal: s.skippedFinal,
          skippedSilent: s.skippedSilent,
          savedFinal: s.savedFinal,
          trackingStopped: s.trackingStopped,
          rateLimited: s.rateLimited,
          pausedUntil: s.pausedUntil,
          stoppedEarly: s.stoppedEarly,
          firstError: s.firstError,
        });
      }
    } catch (err) {
      // The slot counts as done: the next try is the next slot, not every 10 minutes.
      console.error("[lost-parcel] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), tickMs).unref?.();
    }
  };
  console.info("[lost-parcel] loop start", { slots: slots.map((m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`) });
  setTimeout(() => void tick(), 90_000).unref?.();
}
