/**
 * Backoff for links whose StockX refresh keeps failing ("oldest first" queue).
 *
 * The AWB backfills give half of every run to the open links refreshed LONGEST ago (updatedAt ASC). A link that
 * can never be read (order not found on StockX, wrong token side, poison data) is never written, so its updatedAt
 * never moves and it would sit at the head of that half for ever, starving every other old link.
 *
 * Moving updatedAt on a failed read is NOT an option: ops alerts (statusIsFresh) take updatedAt as "the status was
 * read from StockX recently", a failed read must not make a stale status look fresh (78 false delays on 2026-12-10).
 * So every failed attempt is written down here instead, and the link leaves the queue until `nextAt`:
 *   fails 1 -> 15 min, 2 -> 30 min, 3 -> 1 h ... capped at 24 h. A successful read clears it.
 * Storage: one StockxOrderAlert row per link (unique scope + alertType + refKey), the same table the stale-cancel
 * sweep already uses for its own bookkeeping. No schema change.
 *
 * Token-wide failures (auth) and "relinked during refresh" are not link failures and are never recorded.
 * Every function swallows storage errors: a backoff problem must never stop a refresh run (fail open).
 */
import { prisma } from "@/app/lib/prisma";

export const REFRESH_BACKOFF_TYPE = "REFRESH_BACKOFF";
const BASE_MS = 15 * 60_000;
const MAX_MS = 24 * 3_600_000;
const MAX_ROWS = 2000;

export type RefreshScope = "shopify" | "galaxus";

/** Pure: how long a link waits after its n-th failed refresh in a row. */
export function refreshBackoffMs(fails: number): number {
  const n = Math.max(1, Math.floor(Number.isFinite(fails) ? fails : 1));
  return Math.min(MAX_MS, BASE_MS * 2 ** Math.min(n - 1, 10));
}

type Detail = { fails: number; nextAt: number; error?: string };

function parse(detail: string | null | undefined): Detail | null {
  try {
    const d = JSON.parse(String(detail ?? ""));
    if (Number.isFinite(d?.fails) && Number.isFinite(d?.nextAt)) return d as Detail;
  } catch {
    /* not ours */
  }
  return null;
}

/** Ids of the links still waiting out a backoff (to leave out of the oldest-first selection). */
export async function loadBackedOffIds(scope: RefreshScope, now = Date.now()): Promise<string[]> {
  try {
    const rows = await prisma.stockxOrderAlert.findMany({
      where: { scope, alertType: REFRESH_BACKOFF_TYPE },
      select: { refKey: true, detail: true },
      take: MAX_ROWS,
    });
    return rows.filter((r) => (parse(r.detail)?.nextAt ?? 0) > now).map((r) => String(r.refKey));
  } catch {
    return [];
  }
}

/** A refresh of this link failed: wait longer each time. Returns the delay applied (ms), 0 when not recorded. */
export async function noteRefreshFailure(scope: RefreshScope, id: string, error: string, now = Date.now()): Promise<number> {
  try {
    const where = { scope, alertType: REFRESH_BACKOFF_TYPE, refKey: id };
    const prev = parse((await prisma.stockxOrderAlert.findFirst({ where, select: { detail: true } }))?.detail);
    const fails = (prev?.fails ?? 0) + 1;
    const delay = refreshBackoffMs(fails);
    const detail = JSON.stringify({ fails, nextAt: now + delay, error: String(error).slice(0, 160) } satisfies Detail);
    if (prev) await prisma.stockxOrderAlert.updateMany({ where, data: { detail, sentAt: new Date(now) } });
    else await prisma.stockxOrderAlert.create({ data: { ...where, detail, sentAt: new Date(now) } });
    return delay;
  } catch {
    return 0;
  }
}

/** The link was read: back in the normal rotation. */
export async function clearRefreshBackoff(scope: RefreshScope, id: string): Promise<void> {
  try {
    await prisma.stockxOrderAlert.deleteMany({ where: { scope, alertType: REFRESH_BACKOFF_TYPE, refKey: id } });
  } catch {
    /* fail open */
  }
}
