import { latestPostStatus, type PostStatus } from "@/lib/lostParcel/postAlertRules";
import { isFinalStatus, TRACKING_STOP_DAYS } from "@/lib/lostParcel/stuck";
import { toSwissPostMailpieceId } from "@/lib/swissPostTracking";

/**
 * The outbound parcel watch, the pure part: which parcels to ask Swiss Post about, what one answer means, and
 * how a parcel coming back becomes a return file. No database, no network, no `process`.
 *
 * Swiss Post's fair use of its tracking API, kept here: a delivered or returned parcel is never asked again; a
 * parcel without news for 10 days (14 when it waits at a post office: it is sent back after 7 days there) is not
 * asked any more; a parcel sent more than 60 days ago neither.
 */

export const OUTBOUND_WINDOW_DAYS = 60;
/** Parcel numbers per Swiss Post call (POST /mailpieces/?ids=). */
export const OUTBOUND_BATCH = 50;
export const OUTBOUND_INTERVAL_MS = 2 * 60 * 60_000;
/** Carrier calls per pass at most (50 parcels each). */
export const OUTBOUND_MAX_BATCHES = 60;
/** A parcel waiting at a post office is kept a week longer: Swiss Post sends it back after 7 days there. */
export const PICKUP_STOP_DAYS = 14;

const DAY_MS = 86_400_000;

export type TrackedRow = {
  key: string;
  shippedAt: Date;
  status: string | null;
  lastEventAt: Date | null;
  checkedAt: Date | null;
  stoppedAt: Date | null;
};

export type StopReason = "DELIVERED" | "RETURNED" | "SILENT" | "TOO_OLD";

/** The days without news after which a parcel in `status` is not asked any more. */
export function silenceLimitDays(status: string | null | undefined): number {
  return String(status ?? "").toUpperCase() === "WAITING_FOR_PICKUP" ? PICKUP_STOP_DAYS : TRACKING_STOP_DAYS;
}

/**
 * Pure: why a parcel is not asked about any more, or null when it still is. A parcel never answered for is asked
 * at least once (no news yet to count a silence from), unless it left more than the window ago.
 */
export function stopReasonFor(row: TrackedRow, now: Date): StopReason | null {
  if (row.stoppedAt) return null;
  const status = String(row.status ?? "").toUpperCase();
  if (status === "DELIVERED") return "DELIVERED";
  if (status === "RETURNED") return "RETURNED";
  if (now.getTime() - row.shippedAt.getTime() > OUTBOUND_WINDOW_DAYS * DAY_MS) return "TOO_OLD";
  if (!row.checkedAt) return null;
  const news = row.lastEventAt ?? row.shippedAt;
  if (now.getTime() - news.getTime() >= silenceLimitDays(status) * DAY_MS) return "SILENT";
  return null;
}

/** Pure: the parcels to ask this pass (oldest departure first), and the ones to stop following, with the reason. */
export function planPass<T extends TrackedRow>(rows: T[], now: Date, maxAsk: number): { ask: T[]; stop: Array<{ row: T; reason: StopReason }> } {
  const ask: T[] = [];
  const stop: Array<{ row: T; reason: StopReason }> = [];
  for (const row of rows) {
    if (row.stoppedAt) continue;
    const reason = stopReasonFor(row, now);
    if (reason) stop.push({ row, reason });
    else ask.push(row);
  }
  // A parcel never read comes first (it may already be back), then the least recently checked.
  ask.sort((a, b) => (a.checkedAt?.getTime() ?? 0) - (b.checkedAt?.getTime() ?? 0) || a.shippedAt.getTime() - b.shippedAt.getTime());
  return { ask: ask.slice(0, maxAsk), stop };
}

export function batches<T>(items: T[], size = OUTBOUND_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export type Reading = { status: string | null; statusTitle: string | null; lastEventAt: Date | null; /** Delivered once, then on the move again: the customer sent it back. */ sentBack: boolean };

/**
 * Pure: one Swiss Post list answer → parcel key → what it says. One number may carry several mailpieces (sent,
 * then sent back under the same number): the latest news counts (latestPostStatus).
 */
export function readingsOf(data: unknown): Map<string, Reading> {
  const list = (data as { mailpieces?: unknown } | null)?.mailpieces;
  const pieces = new Map<string, PostStatus[]>();
  for (const raw of Array.isArray(list) ? list : []) {
    const m = (raw ?? {}) as { mailpieceId?: unknown; status?: { status?: unknown; title?: unknown }; lastUpdateTimestamp?: unknown };
    const id = toSwissPostMailpieceId(m.mailpieceId);
    if (!id) continue;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    pieces.set(id, [...(pieces.get(id) ?? []), { status: str(m.status?.status), title: str(m.status?.title), lastUpdateAt: str(m.lastUpdateTimestamp) }]);
  }
  const out = new Map<string, Reading>();
  for (const [id, statuses] of pieces) {
    const latest = latestPostStatus(statuses);
    const at = latest.lastUpdateAt ? new Date(latest.lastUpdateAt) : null;
    out.set(id, { status: latest.status ? latest.status.toUpperCase() : null, statusTitle: latest.title, lastEventAt: at && Number.isFinite(at.getTime()) ? at : null, sentBack: latest.sentBack === true });
  }
  return out;
}

export type Applied = {
  status: string | null;
  statusTitle: string | null;
  lastEventAt: Date | null;
  checkedAt: Date;
  stoppedAt: Date | null;
  stopReason: StopReason | null;
  /** This reading is the first "returned": the parcel is coming back to us. */
  nowReturned: boolean;
};

/** Pure: the row after one reading (`null` reading: Swiss Post does not know the number yet; only the check counts). */
export function applyReading(row: Pick<TrackedRow, "status" | "lastEventAt" | "shippedAt">, reading: Reading | null, now: Date): Applied {
  if (!reading) return { status: row.status, statusTitle: null, lastEventAt: row.lastEventAt, checkedAt: now, stoppedAt: null, stopReason: null, nowReturned: false };
  const status = reading.status ?? row.status;
  const final = isFinalStatus(status);
  // Delivered once, then "returned" under the same number: the customer sent it back, a customer return already
  // has its own file. Only a parcel that never reached the customer is an undeliverable one.
  const nowReturned = status === "RETURNED" && !reading.sentBack && String(row.status ?? "").toUpperCase() !== "RETURNED";
  return {
    status,
    statusTitle: reading.statusTitle,
    lastEventAt: reading.lastEventAt ?? row.lastEventAt,
    checkedAt: now,
    stoppedAt: final ? now : null,
    stopReason: final ? (status as StopReason) : null,
    nowReturned,
  };
}

export type ReturnPlatform = "shopify" | "galaxus" | "decathlon";

/** The return file's platform for a parcel channel (SHOPIFY, GALAXUS_DIRECT, GALAXUS_WAREHOUSE, DECATHLON). */
export function platformOf(channel: string): ReturnPlatform {
  const c = channel.toUpperCase();
  if (c.startsWith("GALAXUS")) return "galaxus";
  if (c.startsWith("DECATHLON")) return "decathlon";
  return "shopify";
}

export const UNDELIVERABLE_KIND = "UNDELIVERABLE";
export const UNDELIVERABLE_REASON_LABEL = "Colis non livré, revenu à l'expéditeur";

/** The return file's own id for a parcel coming back: one per parcel number. */
export function undeliverableReturnId(key: string): string {
  return `undeliverable:${key}`;
}

/** A return file opened because a parcel came back undelivered (rawJson.kind), as the screens tell it apart. */
export function isUndeliverableReturn(row: { externalReturnId?: string | null; rawJson?: unknown }): boolean {
  const kind = (row.rawJson as { kind?: unknown } | null)?.kind;
  return kind === UNDELIVERABLE_KIND || String(row.externalReturnId ?? "").startsWith("undeliverable:");
}

// ---- departure scan ----

/** Business days without a carrier scan after our departure scan before a parcel is a problem. */
export const HANDOVER_NOT_POSTED_BUSINESS_DAYS = 3;

export type HandoverRow = {
  handedOverAt: Date | null;
  firstCarrierScanAt: Date | null;
  notPostedTaskId: string | null;
  status: string | null;
};

/** NOT_YET_SENT or unknown: the carrier has only the electronic pre-advice, it never touched the parcel. */
export function carrierHasParcel(status: string | null | undefined): boolean {
  const s = String(status ?? "").toUpperCase();
  return s !== "" && s !== "NOT_YET_SENT";
}

export type HandoverJudgement = {
  /** The carrier's first scan, learnt by this reading (to write once). */
  firstCarrierScanAt: Date | null;
  /** We handed it over, the carrier still has nothing after the threshold: open the task (once). */
  openNotPosted: boolean;
  /** The task was open and the carrier finally scanned it: close the task. */
  closeNotPosted: boolean;
  businessDays: number;
};

/**
 * Pure: what a reading means for a parcel we scanned at departure. `businessDays(since, now)` is injected so the
 * rule stays free of the calendar (Vaud holidays live in lib/lostParcel/stuck.ts).
 */
export function judgeHandover(row: HandoverRow, applied: { status: string | null; lastEventAt: Date | null }, now: Date, businessDays: (since: Date, now: Date) => number): HandoverJudgement {
  const has = carrierHasParcel(applied.status);
  const first = has && !row.firstCarrierScanAt ? (applied.lastEventAt ?? now) : null;
  if (!row.handedOverAt) return { firstCarrierScanAt: first, openNotPosted: false, closeNotPosted: false, businessDays: 0 };
  const days = businessDays(row.handedOverAt, now);
  return {
    firstCarrierScanAt: first,
    openNotPosted: !has && !row.notPostedTaskId && days >= HANDOVER_NOT_POSTED_BUSINESS_DAYS,
    closeNotPosted: has && Boolean(row.notPostedTaskId),
    businessDays: days,
  };
}
