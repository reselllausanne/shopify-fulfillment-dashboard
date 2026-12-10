import { prisma } from "@/app/lib/prisma";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { isPartnerPayoutsEnabled } from "./config";
import { ensureCursor, settleBatch } from "./settlement";

/**
 * Settlement loop, started from the ops background worker.
 *
 *   PARTNER_PAYOUTS=1                switch it on (OFF by default: nothing starts, nothing is read)
 *   PARTNER_PAYOUTS_SINCE            ISO date: settle sales shipped from then on (default: from the first run)
 *   PARTNER_PAYOUTS_INTERVAL_MS      default 5 min (never under 1 min)
 *
 * Each pass reads the next page of changed allocations after a persisted cursor (indexed on updatedAt, id, LIMIT 200)
 * and writes ledger entries idempotently. A page that was full is followed at once by the next one.
 * Without the tables (migration not run yet) it says so and tries again every 10 minutes.
 */

const GIVE_UP_AFTER = 5;

function parseSince(raw: string | undefined): Date | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function tablesExist(): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('public."PartnerLedgerEntry"') IS NOT NULL AND to_regclass('public."PartnerPayoutCursor"') IS NOT NULL AS ok`;
  return rows[0]?.ok === true;
}

export function startPartnerPayoutsLoop(): void {
  if (!isPartnerPayoutsEnabled()) {
    console.info("[partner-payouts] off (set PARTNER_PAYOUTS=1 to run)");
    return;
  }
  const intervalMs = Math.max(Number(process.env.PARTNER_PAYOUTS_INTERVAL_MS ?? 5 * 60_000) || 0, 60_000);
  const failures = new Map<string, number>();
  let cursorReady = false;

  const tick = async () => {
    let next = intervalMs;
    try {
      if (!(await tablesExist())) {
        console.warn("[partner-payouts] tables absent: run the partner_payouts migration; retry in 10 min");
        next = 10 * 60_000;
      } else {
        if (!cursorReady) {
          await ensureCursor(prisma, parseSince(process.env.PARTNER_PAYOUTS_SINCE));
          cursorReady = true;
        }
        const giveUp = new Set([...failures].filter(([, n]) => n >= GIVE_UP_AFTER).map(([id]) => id));
        // A full page means more is waiting: keep going (bounded) before sleeping.
        for (let page = 0; page < 20; page += 1) {
          const r = await settleBatch(prisma, { now: new Date(), giveUp });
          if (r.scanned > 0 || r.failed > 0) {
            console.info("[partner-payouts] pass", { scanned: r.scanned, settled: r.settled, reversed: r.reversed, entries: r.entries, skipped: r.skipped.length, failed: r.failed });
          }
          for (const id of r.failedIds) {
            const n = (failures.get(id) ?? 0) + 1;
            failures.set(id, n);
            if (n === GIVE_UP_AFTER) {
              void notifyNtfy({
                title: "Versements : une vente n'a pas pu être réglée",
                message: `La réservation ${id} échoue ${n} fois de suite : à regarder dans Trésorerie (ventes non réglées).`,
                priority: "high",
                tags: ["warning"],
                dedupeKey: `partner-payouts-giveup:${id}`,
              });
            }
          }
          if (r.skipped.length > 0) {
            void notifyNtfy({
              title: "Versements : ventes sans règlement",
              message: `${r.skipped.length} vente(s) de paires de déposants sans prix ou sans accord : à régler dans Trésorerie.`,
              priority: "default",
              tags: ["moneybag"],
              dedupeKey: `partner-payouts-skipped:${new Date().toISOString().slice(0, 13)}`,
              dedupeTtlMs: 6 * 3_600_000,
            });
          }
          if (!r.more) break;
        }
      }
    } catch (err) {
      console.error("[partner-payouts] run failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), next).unref?.();
    }
  };
  console.info("[partner-payouts] loop start", { intervalMs });
  setTimeout(() => void tick(), 45_000).unref?.();
}
