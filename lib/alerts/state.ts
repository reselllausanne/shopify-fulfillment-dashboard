import type { PrismaClient } from "@prisma/client";
import { parseKey, subjectOf, type Alert, type OpenRow } from "./types";

/**
 * What was already said, and what to say now.
 *
 * Persistence reuses the table `StockxOrderAlert` (no migration), scope "book":
 *   alertType = the alert kind, refKey = `${subjectId}:${level}`, orderRef = what a person reads,
 *   detail = the text sent, sentAt = when it was pushed.
 * The level lives in refKey, so an escalation is a new row (and the lower-level row of the same subject goes);
 * "resolved" has no column: a resolved alert is a deleted row, so the same problem coming back rings again.
 * One marker row (alertType "_BASELINE") says the silent first pass was done.
 */

export const SCOPE = "book";
export const BASELINE_TYPE = "_BASELINE";
export const BASELINE_REF = "v1";

export type Diff = {
  /** Never sent: push, then remember. */
  send: Alert[];
  /** Sent at a lower level and now worse: push again, louder, then replace the old row. */
  escalate: Alert[];
  /** Keys of rows whose problem is gone (always empty when the snapshot was partial). */
  resolve: string[];
};

/**
 * Pure. Compares the alerts of this pass with the open rows. A subject (kind + id) already open at the same or a
 * higher level stays quiet; a lower open level escalates; a subject no longer alerting is resolved, unless the
 * snapshot was partial (a read failed: the absence of an alert then proves nothing).
 */
export function diffAlerts(alerts: Alert[], openRows: OpenRow[], partial = false): Diff {
  const openLevel = new Map<string, number>();
  for (const r of openRows) {
    const s = subjectOf(r.key);
    openLevel.set(s, Math.max(openLevel.get(s) ?? 0, parseKey(r.key).level));
  }
  const send: Alert[] = [];
  const escalate: Alert[] = [];
  const alive = new Set<string>();
  for (const a of alerts) {
    const s = subjectOf(a.key);
    alive.add(s);
    const open = openLevel.get(s);
    if (open === undefined) send.push(a);
    else if (a.level > open) escalate.push(a);
  }
  const resolve = partial ? [] : [...new Set(openRows.filter((r) => !alive.has(subjectOf(r.key))).map((r) => r.key))];
  return { send, escalate, resolve };
}

/** Pure. The open rows an escalation replaces: same subject, lower level. */
export function supersededKeys(escalated: Alert[], openRows: OpenRow[]): string[] {
  const out = new Set<string>();
  for (const a of escalated) {
    const s = subjectOf(a.key);
    for (const r of openRows) if (subjectOf(r.key) === s && parseKey(r.key).level < a.level) out.add(r.key);
  }
  return [...out];
}

export const rowKey = (r: { alertType: string; refKey: string }) => `${r.alertType}:${r.refKey}`;

/** `${kind}:${subjectId}:${level}` → the two columns that hold it. */
export function rowParts(key: string): { alertType: string; refKey: string } {
  const p = parseKey(key);
  return { alertType: p.kind, refKey: `${p.subjectId}:${p.level}` };
}

const CHUNK = 200;

/** Writes the alerts that were really pushed (or silently recorded) and drops the rows they replace. */
export async function saveSent(db: PrismaClient, alerts: Alert[], now: Date, replaced: string[] = []): Promise<void> {
  for (let i = 0; i < alerts.length; i += CHUNK) {
    const slice = alerts.slice(i, i + CHUNK);
    await db.stockxOrderAlert.createMany({
      data: slice.map((a) => ({ scope: SCOPE, ...rowParts(a.key), orderRef: a.orderRef || null, detail: a.text, sentAt: now })),
      skipDuplicates: true,
    });
  }
  await removeRows(db, replaced);
}

/** Resolved alerts: their rows go. */
export async function removeRows(db: PrismaClient, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += CHUNK) {
    const slice = keys.slice(i, i + CHUNK).map(rowParts);
    if (slice.length) await db.stockxOrderAlert.deleteMany({ where: { scope: SCOPE, OR: slice } });
  }
}

export async function markBaselineDone(db: PrismaClient, now: Date): Promise<void> {
  await db.stockxOrderAlert.createMany({ data: [{ scope: SCOPE, alertType: BASELINE_TYPE, refKey: BASELINE_REF, detail: "premier passage silencieux", sentAt: now }], skipDuplicates: true });
}
