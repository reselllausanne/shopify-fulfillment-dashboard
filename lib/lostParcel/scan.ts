import { prisma } from "@/app/lib/prisma";
import { ddmm } from "@/lib/alerts/time";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { swissPostMailpieceIds } from "@/lib/swissPostTracking";
import {
  closeLostParcelTask,
  lostParcelTasksByKey,
  openLostParcelTask,
  refreshLostParcelTask,
  type LostParcelFacts,
  type LostParcelTaskRef,
} from "@/lib/sav/tasks";
import { MAX_PAUSE_MS, SYSTEMIC_FAILURES, pauseUntil, readSwissPostParcel, type CarrierFailure, type CarrierRead } from "./carrier";
import { SWISS_POST, listWatchedParcels, saveShopifyFinalStatus, type ParcelChannel, type WatchedParcel } from "./parcels";
import { lastLostParcelRun, recordLostParcelRun } from "./runs";
import {
  businessDaysSince,
  isFinalStatus,
  isTerminalStatus,
  lastNewsAt,
  lostParcelThreshold,
  silentSince,
  swissPostTrackingLink,
  trackingStopDue,
  zurichDay,
} from "./stuck";

/**
 * The parcel watch, one pass: every parcel sent in the last weeks is read at the carrier, and a parcel with no
 * new scan for LOST_PARCEL_BUSINESS_DAYS business days (3 by default) becomes a SAV task "Colis bloqué", one per
 * parcel, ever. An open task follows its parcel: refreshed while it is silent, told when it moves again, closed
 * by itself when the carrier says delivered. A decided task is never reopened nor doubled.
 *
 * Swiss Post's fair use of its free tracking API, kept from one pass to the next:
 *   1. a parcel delivered or returned is never asked again: a Shopify parcel keeps the status on its fulfillment
 *      record (swissPostStatus), the others stay in the watch's memory, carried in the run log (ParcelMemory);
 *   2. a parcel without news for 10 days is not asked any more: its open task stays open and says "suivi arrêté
 *      après 10 jours sans nouvelle" (the memory keeps the parcels without an open task). The silence is counted from
 *      a recent reading: after a pause or an outage, an open task is read once more first (a week past the 10 days
 *      at most);
 *   3. a 429 (too many requests) stops the whole pass, and no pass asks again before the time of its Retry-After.
 *
 * Read-only towards the outside: no customer mail, no Shopify / Galaxus / Decathlon write, no carrier write.
 * The only writes are the SAV tasks, the final Swiss Post status on our own Shopify fulfillment records, one log
 * line per pass, and one ntfy push per new task (to the team). A parcel the carrier does not answer for is
 * "unreadable", never "stuck".
 */

export type ScanConfig = {
  threshold: number;
  /** Parcels sent in the last N days are watched. */
  windowDays: number;
  /** Carrier reads per pass at most. */
  maxReads: number;
  concurrency: number;
  /** After this many systemic failures in a row with no reading at all, the pass stops asking the carrier. */
  breakAfter: number;
  /** Push a new alert to the team's ntfy topic. */
  push: boolean;
};

/** Parcels sent in the last N days are watched, unless LOST_PARCEL_WINDOW_DAYS says otherwise. */
export const DEFAULT_WINDOW_DAYS = 21;

const int = (raw: string | undefined, fallback: number, min: number, max: number) => {
  const n = Math.floor(Number(raw));
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

/**
 *   LOST_PARCEL_BUSINESS_DAYS=3     business days without a scan before the alert
 *   LOST_PARCEL_WINDOW_DAYS=21      parcels sent in the last N days are watched
 *   LOST_PARCEL_MAX=600             carrier reads per pass at most
 *   LOST_PARCEL_CONCURRENCY=4       carrier reads at the same time
 *   LOST_PARCEL_NTFY=0              no push for a new alert (the SAV screens still show it)
 */
export function scanConfigFromEnv(env: Record<string, string | undefined> = process.env): ScanConfig {
  return {
    threshold: lostParcelThreshold(env),
    windowDays: int(env.LOST_PARCEL_WINDOW_DAYS, DEFAULT_WINDOW_DAYS, 7, 60),
    maxReads: int(env.LOST_PARCEL_MAX, 600, 1, 3000),
    concurrency: int(env.LOST_PARCEL_CONCURRENCY, 4, 1, 8),
    breakAfter: 12,
    push: env.LOST_PARCEL_NTFY !== "0",
  };
}

/**
 * The parcels the watch no longer asks Swiss Post about, carried from pass to pass in the run log, by kind and by
 * the Zurich day it stopped asking ({ "2026-12-10": [parcel keys] }):
 *   final   delivered or returned, for the parcels without a Shopify fulfillment record to keep it;
 *   silent  10 days without a new event, for the parcels without an open task to say so.
 * A day stays as long as its parcels can still be listed (the watch window, 21 days at least).
 */
export type MemoryKind = "final" | "silent";
export type ParcelMemory = Record<MemoryKind, Record<string, string[]>>;

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export function emptyMemory(): ParcelMemory {
  return { final: {}, silent: {} };
}

/** Pure: the memory a pass starts from: the last pass's, minus the days older than `keepDays`; anything malformed is left out. */
export function keptMemory(raw: unknown, now: Date, keepDays: number): ParcelMemory {
  const out = emptyMemory();
  const oldest = zurichDay(new Date(now.getTime() - keepDays * 86_400_000));
  for (const kind of ["final", "silent"] as const) {
    const byDay = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[kind] : null;
    if (!byDay || typeof byDay !== "object" || Array.isArray(byDay)) continue;
    for (const [day, keys] of Object.entries(byDay as Record<string, unknown>)) {
      if (!YMD.test(day) || day < oldest || !Array.isArray(keys)) continue;
      const kept = [...new Set(keys.filter((k): k is string => typeof k === "string" && k.trim() !== ""))];
      if (kept.length) out[kind][day] = kept;
    }
  }
  return out;
}

/** Pure: parcel key → why Swiss Post is not asked about it any more (final wins over silent). */
export function memoryIndex(m: ParcelMemory): Map<string, MemoryKind> {
  const index = new Map<string, MemoryKind>();
  for (const kind of ["silent", "final"] as const) {
    for (const keys of Object.values(m[kind])) for (const key of keys) index.set(key, kind);
  }
  return index;
}

/** How many parcels the memory holds. */
export function memorySize(m: ParcelMemory): number {
  return memoryIndex(m).size;
}

function remember(m: ParcelMemory, kind: MemoryKind, key: string, day: string): void {
  const keys = (m[kind][day] ??= []);
  if (!keys.includes(key)) keys.push(key);
}

export type ScanSummary = {
  at: string;
  threshold: number;
  windowDays: number;
  dryRun: boolean;
  /** Parcels sent in the window (plus the parcels of open tasks). */
  watched: number;
  /** Old enough to be stuck, or followed by an open task: to read. */
  due: number;
  /** A decided task exists: not read again. */
  handled: number;
  /** Due but beyond LOST_PARCEL_MAX this pass. */
  overCap: number;
  /** The carrier answered. */
  checked: number;
  /** The carrier did not answer, or was not asked after a systemic failure. */
  unreadable: number;
  stuck: number;
  opened: number;
  refreshed: number;
  closed: number;
  pushed: number;
  failures: Partial<Record<CarrierFailure, number>>;
  firstError: string | null;
  /** The pass stopped asking the carrier: the same failure on every parcel, a 429, or a pause still running. */
  stoppedEarly: boolean;
  warnings: string[];
  /** Fair use, not asked: Swiss Post already said delivered or returned. */
  skippedFinal: number;
  /** Fair use, not asked: 10 days without news. */
  skippedSilent: number;
  /** Read as delivered or returned during this pass: kept so that it is never asked again. */
  savedFinal: number;
  /** Tracking stopped during this pass after 10 days without news (the open task says so). */
  trackingStopped: number;
  /** Due but not asked: after a systemic failure, a 429, or during a pause. Counted in `unreadable` too. */
  notAsked: number;
  /** Swiss Post answered 429 during this pass: the pass stopped there, no request before `until`. */
  rateLimited: { at: string; retryAfter: string | null; until: string } | null;
  /** A 429 of an earlier pass asked to wait until then: this pass asked Swiss Post nothing. */
  pausedUntil: string | null;
  /** The parcels never asked again, handed to the next pass through the run log. */
  memory: ParcelMemory;
};

/** What a pass takes over from the last one in the run log. */
export type CarriedState = { memory: unknown; pausedUntil: string | null };

/** Pure: the memory of the last pass, and the time before which Swiss Post must not be asked after a 429. */
export function carriedState(last: Partial<ScanSummary> | null | undefined): CarriedState {
  const until = last?.rateLimited?.until ?? last?.pausedUntil ?? null;
  return { memory: last?.memory ?? null, pausedUntil: typeof until === "string" ? until : null };
}

export type ScanOutcome = "STUCK" | "MOVING" | "DELIVERED" | "FOUND" | "SILENT" | "UNREADABLE";

export type ScanEvent = {
  parcel: WatchedParcel;
  outcome: ScanOutcome;
  days: number | null;
  task: "opened" | "refreshed" | "closed" | "stopped" | null;
  read: CarrierRead | null;
  /** Swiss Post is not asked about this parcel any more (10 days without news). */
  trackingStopped?: boolean;
};

export type ScanDeps = {
  now: Date;
  cfg: ScanConfig;
  dryRun: boolean;
  /** The memory and the pause left by the last pass (none on the very first one). */
  previous?: CarriedState | null;
  listParcels: () => Promise<{ parcels: WatchedParcel[]; warnings: string[] }>;
  tasksByKey: () => Promise<Map<string, LostParcelTaskRef>>;
  read: (parcel: WatchedParcel) => Promise<CarrierRead>;
  openTask: (parcel: WatchedParcel, facts: LostParcelFacts) => Promise<{ created: boolean }>;
  refreshTask: (taskId: string, facts: LostParcelFacts) => Promise<boolean>;
  /** Closes an open task; the reading that closed it stays on the task. */
  closeTask: (taskId: string, decision: string, facts: LostParcelFacts) => Promise<boolean>;
  /** Keeps a final status on the parcel's own Shopify records; false when none took it. */
  saveFinalStatus: (parcel: WatchedParcel, status: string) => Promise<boolean>;
  push: (parcel: WatchedParcel, facts: LostParcelFacts) => Promise<boolean>;
  log?: (event: ScanEvent) => void;
  /** The time a 429 arrives (a pass may run for minutes after `now`). */
  clock?: () => Date;
};

/** A reading this recent is trusted to stop a tracking: the longest gap between two passes (Easter, Thursday to Tuesday). */
export const FRESH_READING_MS = 5 * 86_400_000;

/**
 * Pure. Fair use, rule 2, without a request: 10 days without news, counted from the last reading of the open task
 * when that reading is recent. An older reading means the watch did not look (a pause after a 429, a refused access,
 * the worker down): the parcel is read once more first, so that the silence is seen, never assumed, and a parcel
 * delivered meanwhile still closes its task. Not beyond a week past the 10 days (the longest pause after a 429): a
 * parcel Swiss Post no longer answers for is not asked forever.
 */
export function stopWithoutAsking(parcel: Pick<LostParcelFacts, "checkedAt" | "lastScanAt" | "movedAt" | "shippedAt">, now: Date): boolean {
  const news = lastNewsAt(parcel);
  if (!trackingStopDue(news, now)) return false;
  const read = Date.parse(String(parcel.checkedAt ?? ""));
  const recent = Number.isFinite(read) && now.getTime() - read <= FRESH_READING_MS;
  return recent || trackingStopDue(news, new Date(now.getTime() - MAX_PAUSE_MS));
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);

const PARCEL_CHANNELS: readonly string[] = ["SHOPIFY", "GALAXUS_DIRECT", "GALAXUS_WAREHOUSE", "DECATHLON"];

/** Pure: the parcel of an open task whose departure fell out of the window, so it is still followed. */
export function parcelFromTask(t: LostParcelTaskRef): WatchedParcel | null {
  const shippedAt = new Date(t.parcel.shippedAt);
  if (!t.parcel.key || !t.parcel.trackingNumber || Number.isNaN(shippedAt.getTime())) return null;
  return {
    key: t.parcel.key,
    channel: (PARCEL_CHANNELS.includes(String(t.channel)) ? t.channel : "SHOPIFY") as ParcelChannel,
    orderName: t.orderName,
    orderRef: t.orderRef ?? t.orderName,
    trackingNumber: t.parcel.trackingNumber,
    trackingUrl: t.parcel.trackingUrl || swissPostTrackingLink(t.parcel.trackingNumber),
    carrier: t.parcel.carrier || SWISS_POST,
    shippedAt,
    mailpieceIds: swissPostMailpieceIds([t.parcel.trackingNumber, t.parcel.key]),
  };
}

/** Pure: the facts a task keeps about a parcel after one carrier reading. */
export function factsOf(parcel: WatchedParcel, read: Extract<CarrierRead, { ok: true }>, now: Date, threshold: number): LostParcelFacts {
  return {
    key: parcel.key,
    carrier: parcel.carrier,
    trackingNumber: parcel.trackingNumber,
    trackingUrl: parcel.trackingUrl,
    shippedAt: parcel.shippedAt.toISOString(),
    lastScanAt: iso(read.lastScanAt),
    lastScanText: read.lastScanText,
    carrierStatus: read.status,
    carrierStatusText: read.statusText,
    businessDays: businessDaysSince(silentSince(read.lastScanAt, parcel.shippedAt), now),
    threshold,
    checkedAt: now.toISOString(),
    movedAt: null,
  };
}

/** Pure: what one carrier reading means for a parcel (and its open task, if any). */
export function judge(facts: LostParcelFacts, task: LostParcelTaskRef | undefined, threshold: number): { outcome: Exclude<ScanOutcome, "UNREADABLE" | "SILENT">; movedAt: string | null } {
  const status = String(facts.carrierStatus ?? "").toUpperCase();
  if (status === "DELIVERED") return { outcome: "DELIVERED", movedAt: null };
  if (isTerminalStatus(status)) {
    // Already seen there: it moved then, not at every check (the 10 days without news count from that move).
    const seen = task?.parcel.movedAt && String(task.parcel.carrierStatus ?? "").toUpperCase() === status ? task.parcel.movedAt : null;
    return { outcome: "FOUND", movedAt: seen ?? facts.checkedAt };
  }
  // 10 days without news is stuck whatever the threshold: Swiss Post is not asked about the parcel after that.
  const silentTooLong = trackingStopDue(silentSince(facts.lastScanAt, facts.shippedAt), new Date(facts.checkedAt));
  if (facts.businessDays >= threshold || silentTooLong) return { outcome: "STUCK", movedAt: null };
  if (!task) return { outcome: "MOVING", movedAt: null };
  const before = task.parcel.lastScanAt ? Date.parse(task.parcel.lastScanAt) : NaN;
  const now = facts.lastScanAt ? Date.parse(facts.lastScanAt) : NaN;
  const moved = Number.isFinite(now) && (!Number.isFinite(before) || now > before);
  return { outcome: "MOVING", movedAt: moved ? facts.lastScanAt : task.parcel.movedAt ?? null };
}

/** One pass. Everything outside (database, carrier, ntfy) comes in through `deps`. */
export async function runLostParcelScan(deps: ScanDeps): Promise<ScanSummary> {
  const { now, cfg, dryRun } = deps;
  const clock = deps.clock ?? (() => new Date());
  const today = zurichDay(now);
  const memory = keptMemory(deps.previous?.memory, now, Math.max(cfg.windowDays, DEFAULT_WINDOW_DAYS));
  const known = memoryIndex(memory);
  const summary: ScanSummary = {
    at: now.toISOString(),
    threshold: cfg.threshold,
    windowDays: cfg.windowDays,
    dryRun,
    watched: 0,
    due: 0,
    handled: 0,
    overCap: 0,
    checked: 0,
    unreadable: 0,
    stuck: 0,
    opened: 0,
    refreshed: 0,
    closed: 0,
    pushed: 0,
    failures: {},
    firstError: null,
    stoppedEarly: false,
    warnings: [],
    skippedFinal: 0,
    skippedSilent: 0,
    savedFinal: 0,
    trackingStopped: 0,
    notAsked: 0,
    rateLimited: null,
    pausedUntil: null,
    memory,
  };
  const warn = (text: string) => {
    if (summary.warnings.length < 20) summary.warnings.push(text);
  };

  let stopped = false;
  // Fair use, rule 3: after a 429 of an earlier pass, Swiss Post is not asked before the time it gave.
  const paused = deps.previous?.pausedUntil ?? null;
  if (paused && Date.parse(paused) > now.getTime()) {
    summary.pausedUntil = paused;
    stopped = summary.stoppedEarly = true;
  }

  const { parcels, warnings } = await deps.listParcels();
  summary.warnings = [...warnings];
  const tasks = await deps.tasksByKey();
  const listed = new Set(parcels.map((p) => p.key));
  const followed = [...tasks.values()].filter((t) => t.status === "OPEN" && !listed.has(t.parcel.key)).map(parcelFromTask);
  const all = [...parcels, ...followed.filter((p): p is WatchedParcel => p !== null)];
  summary.watched = all.length;

  // Fair use, rule 2, on an open task (stopWithoutAsking): no news for 10 days, the task says the tracking stopped. No request.
  const stopTask = async (p: WatchedParcel, task: LostParcelTaskRef) => {
    const facts: LostParcelFacts = {
      ...task.parcel,
      businessDays: businessDaysSince(silentSince(task.parcel.lastScanAt, task.parcel.shippedAt), now),
      trackingStoppedAt: now.toISOString(),
    };
    let done: ScanEvent["task"] = null;
    if (!dryRun) {
      try {
        if (await deps.refreshTask(task.id, facts)) done = "stopped";
      } catch (err) {
        warn(`Tâche du colis ${p.trackingNumber} non mise à jour : ${errorText(err)}`);
      }
    }
    summary.trackingStopped++;
    deps.log?.({ parcel: p, outcome: "SILENT", days: facts.businessDays, task: done, read: null, trackingStopped: true });
  };

  const open: WatchedParcel[] = [];
  const fresh: WatchedParcel[] = [];
  for (const p of all) {
    const task = tasks.get(p.key);
    if (task && task.status !== "OPEN") {
      summary.handled++;
      continue;
    }
    const kept = known.get(p.key);
    // Fair use, rule 1: delivered or returned, never asked again.
    if (kept === "final" || (task && isFinalStatus(task.parcel.carrierStatus))) {
      summary.skippedFinal++;
      continue;
    }
    // Fair use, rule 2: 10 days without news, not asked any more.
    if (kept === "silent" || task?.parcel.trackingStoppedAt) {
      summary.skippedSilent++;
      continue;
    }
    // After a pause or an outage, the parcel is read once more first (stopWithoutAsking).
    if (task && stopWithoutAsking(task.parcel, now)) {
      summary.skippedSilent++;
      await stopTask(p, task);
      continue;
    }
    if (task) open.push(p);
    // Sent less than the threshold ago: cannot be stuck yet.
    else if (businessDaysSince(p.shippedAt, now) >= cfg.threshold) fresh.push(p);
  }
  // Open tasks first (they must follow their parcel), then the most recent departures.
  const due = [...open, ...fresh];
  summary.due = due.length;
  const batch = due.slice(0, cfg.maxReads);
  summary.overCap = due.length - batch.length;

  let systemicStreak = 0;
  const fail = (p: WatchedParcel, read: Extract<CarrierRead, { ok: false }> | null) => {
    summary.unreadable++;
    if (read) {
      summary.failures[read.reason] = (summary.failures[read.reason] ?? 0) + 1;
      summary.firstError ??= `${p.trackingNumber} : ${read.message}`;
    }
    deps.log?.({ parcel: p, outcome: "UNREADABLE", days: null, task: null, read });
  };
  const notAsked = (p: WatchedParcel) => {
    summary.notAsked++;
    fail(p, null);
  };

  // Fair use, rule 3: a 429 stops the whole pass; no request before the time of its Retry-After.
  const rateLimited = (read: Extract<CarrierRead, { ok: false }>) => {
    stopped = summary.stoppedEarly = true;
    const at = clock();
    const until = pauseUntil(read.retryAfter, at);
    if (!summary.rateLimited || Date.parse(summary.rateLimited.until) < until.getTime()) {
      summary.rateLimited = { at: at.toISOString(), retryAfter: read.retryAfter ?? null, until: until.toISOString() };
    }
  };

  // Fair use, rule 1: the final status goes to the parcel's Shopify records when it has some, else to the memory.
  const keepFinal = async (p: WatchedParcel, status: string) => {
    summary.savedFinal++;
    if (!dryRun && p.recordIds?.length) {
      try {
        if (await deps.saveFinalStatus(p, status)) return;
      } catch (err) {
        warn(`Statut La Poste du colis ${p.trackingNumber} non écrit sur sa fiche Shopify : ${errorText(err)}`);
      }
    }
    remember(memory, "final", p.key, today);
  };

  const handle = async (p: WatchedParcel) => {
    if (stopped) return notAsked(p);
    let read: CarrierRead;
    try {
      read = await deps.read(p);
    } catch (err) {
      read = { ok: false, reason: "ERROR", message: errorText(err) };
    }
    if (!read.ok) {
      if (read.reason === "RATE_LIMITED") rateLimited(read);
      else if (SYSTEMIC_FAILURES.includes(read.reason) && summary.checked === 0) {
        systemicStreak++;
        if (read.reason === "NOT_CONFIGURED" || systemicStreak >= cfg.breakAfter) stopped = summary.stoppedEarly = true;
      }
      return fail(p, read);
    }
    systemicStreak = 0;
    summary.checked++;
    const task = tasks.get(p.key);
    const facts = factsOf(p, read, now, cfg.threshold);
    const verdict = judge(facts, task, cfg.threshold);
    facts.movedAt = verdict.movedAt;
    const final = isFinalStatus(read.status);
    // Fair use, rule 2: 10 days without news, this reading is the last one. A move counts as news only for the
    // parcel of an open task (seen moving after the alert); without one it is only the time of this reading.
    const stop = !final && trackingStopDue(lastNewsAt({ ...facts, movedAt: task?.status === "OPEN" ? facts.movedAt : null }), now);
    if (stop) facts.trackingStoppedAt = now.toISOString();
    let done: ScanEvent["task"] = null;
    let notWritten = false;
    try {
      if (verdict.outcome === "STUCK") {
        summary.stuck++;
        if (!dryRun) {
          const r = await deps.openTask(p, facts);
          if (r.created) {
            summary.opened++;
            done = "opened";
            if (cfg.push && (await deps.push(p, facts).catch(() => false))) summary.pushed++;
          } else {
            summary.refreshed++;
            done = "refreshed";
          }
        }
      } else if (task?.status === "OPEN" && !dryRun) {
        if (verdict.outcome === "DELIVERED") {
          const words = facts.carrierStatusText ? ` (« ${facts.carrierStatusText} »)` : "";
          if (await deps.closeTask(task.id, `Livré selon La Poste${words}, contrôle du ${ddmm(now)} : tâche fermée toute seule.`, facts)) {
            summary.closed++;
            done = "closed";
          }
        } else if (await deps.refreshTask(task.id, facts)) {
          summary.refreshed++;
          done = "refreshed";
        }
      }
    } catch (err) {
      notWritten = true;
      warn(`Tâche du colis ${p.trackingNumber} non écrite : ${errorText(err)}`);
    }
    // A task that could not be written is tried again next pass: one more request rather than a stuck parcel never
    // told, or a delivered parcel whose task stays open (the final status is kept once its task took it).
    const lastAsk = stop && !notWritten;
    if (final) {
      if (!notWritten) await keepFinal(p, String(read.status).toUpperCase());
    } else if (lastAsk) {
      summary.trackingStopped++;
      // No open task carries the stop: the memory does.
      if (done !== "opened" && done !== "refreshed") remember(memory, "silent", p.key, today);
    }
    deps.log?.({ parcel: p, outcome: verdict.outcome, days: facts.businessDays, task: done, read, trackingStopped: lastAsk });
  };

  const queue = [...batch];
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) await handle(p);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(cfg.concurrency, batch.length)) }, worker));
  return summary;
}

/** Push text: what a phone lock screen shows about a new alert. */
export function pushText(parcel: WatchedParcel, facts: LostParcelFacts): { title: string; message: string } {
  const silence = facts.lastScanAt
    ? `Aucun scan ${parcel.carrier} depuis ${facts.businessDays} jours ouvrés (dernier le ${ddmm(new Date(facts.lastScanAt))}${facts.lastScanText ? ` : ${facts.lastScanText}` : ""}).`
    : `Jamais scanné par ${parcel.carrier} depuis le départ le ${ddmm(parcel.shippedAt)} (${facts.businessDays} jours ouvrés).`;
  return { title: `Colis bloqué ${parcel.orderName}`, message: `${silence} Suivi ${parcel.trackingNumber}. Tâche ouverte dans SAV, Aujourd'hui.` };
}

async function pushLostParcel(parcel: WatchedParcel, facts: LostParcelFacts): Promise<boolean> {
  const topic = String(process.env.SAV_NTFY_TOPIC ?? "").trim() || String(process.env.NTFY_TOPIC ?? "").trim();
  if (!topic) return false;
  const { title, message } = pushText(parcel, facts);
  return notifyNtfy(
    { title, message, priority: "high", tags: ["package", "warning"], click: parcel.trackingUrl, dedupeKey: `lost-parcel:${parcel.key}`, dedupeTtlMs: 30 * 86_400_000 },
    { ...process.env, NTFY_TOPIC: topic }
  );
}

/**
 * The real pass: the database, the Swiss Post tracking API, the team's ntfy topic. `dryRun` writes nothing (it
 * still keeps to the memory and the pause of the last recorded pass).
 */
export async function runLostParcelPass(opts: { now?: Date; dryRun?: boolean; log?: (event: ScanEvent) => void; cfg?: Partial<ScanConfig> } = {}): Promise<ScanSummary> {
  const now = opts.now ?? new Date();
  const cfg = { ...scanConfigFromEnv(), ...opts.cfg };
  const dryRun = opts.dryRun === true;
  const startedAt = new Date();
  const since = new Date(now.getTime() - cfg.windowDays * 86_400_000);
  // The memory and the pause of the last pass. Unreadable, no pass: asking again about every parcel already
  // delivered would break Swiss Post's fair use.
  const last = await lastLostParcelRun(prisma);
  const summary = await runLostParcelScan({
    now,
    cfg,
    dryRun,
    previous: carriedState(last?.summary),
    listParcels: () => listWatchedParcels(prisma, { now, windowDays: cfg.windowDays }),
    tasksByKey: () => lostParcelTasksByKey(since),
    read: (p) => readSwissPostParcel(p.mailpieceIds),
    openTask: (p, facts) => openLostParcelTask({ channel: p.channel, orderRef: p.orderRef, orderName: p.orderName, parcel: facts }).then((r) => ({ created: r.created })),
    refreshTask: refreshLostParcelTask,
    closeTask: closeLostParcelTask,
    saveFinalStatus: (p, status) => saveShopifyFinalStatus(prisma, p.recordIds ?? [], status),
    push: pushLostParcel,
    log: opts.log,
  });
  if (!dryRun) {
    await recordLostParcelRun(prisma, summary, startedAt, new Date()).catch((err) => console.warn("[lost-parcel] run log not written:", err instanceof Error ? err.message : String(err)));
  }
  return summary;
}
