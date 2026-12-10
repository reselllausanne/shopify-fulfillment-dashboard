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
import { SYSTEMIC_FAILURES, readSwissPostParcel, type CarrierFailure, type CarrierRead } from "./carrier";
import { SWISS_POST, listWatchedParcels, type ParcelChannel, type WatchedParcel } from "./parcels";
import { recordLostParcelRun } from "./runs";
import { businessDaysSince, isTerminalStatus, lostParcelThreshold, silentSince, swissPostTrackingLink } from "./stuck";

/**
 * The parcel watch, one pass: every parcel sent in the last weeks is read at the carrier, and a parcel with no
 * new scan for LOST_PARCEL_BUSINESS_DAYS business days (3 by default) becomes a SAV task "Colis bloqué", one per
 * parcel, ever. An open task follows its parcel: refreshed while it is silent, told when it moves again, closed
 * by itself when the carrier says delivered. A decided task is never reopened nor doubled.
 *
 * Read-only towards the outside: no customer mail, no Shopify / Galaxus / Decathlon write, no carrier write.
 * The only writes are the SAV tasks, one log line per pass, and one ntfy push per new task (to the team).
 * A parcel the carrier does not answer for is "unreadable", never "stuck".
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
    windowDays: int(env.LOST_PARCEL_WINDOW_DAYS, 21, 7, 60),
    maxReads: int(env.LOST_PARCEL_MAX, 600, 1, 3000),
    concurrency: int(env.LOST_PARCEL_CONCURRENCY, 4, 1, 8),
    breakAfter: 12,
    push: env.LOST_PARCEL_NTFY !== "0",
  };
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
  /** The pass stopped asking the carrier after the same failure on every parcel. */
  stoppedEarly: boolean;
  warnings: string[];
};

export type ScanOutcome = "STUCK" | "MOVING" | "DELIVERED" | "FOUND" | "UNREADABLE";

export type ScanEvent = { parcel: WatchedParcel; outcome: ScanOutcome; days: number | null; task: "opened" | "refreshed" | "closed" | null; read: CarrierRead | null };

export type ScanDeps = {
  now: Date;
  cfg: ScanConfig;
  dryRun: boolean;
  listParcels: () => Promise<{ parcels: WatchedParcel[]; warnings: string[] }>;
  tasksByKey: () => Promise<Map<string, LostParcelTaskRef>>;
  read: (parcel: WatchedParcel) => Promise<CarrierRead>;
  openTask: (parcel: WatchedParcel, facts: LostParcelFacts) => Promise<{ created: boolean }>;
  refreshTask: (taskId: string, facts: LostParcelFacts) => Promise<boolean>;
  closeTask: (taskId: string, decision: string) => Promise<boolean>;
  push: (parcel: WatchedParcel, facts: LostParcelFacts) => Promise<boolean>;
  log?: (event: ScanEvent) => void;
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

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
export function judge(facts: LostParcelFacts, task: LostParcelTaskRef | undefined, threshold: number): { outcome: Exclude<ScanOutcome, "UNREADABLE">; movedAt: string | null } {
  const status = String(facts.carrierStatus ?? "").toUpperCase();
  if (status === "DELIVERED") return { outcome: "DELIVERED", movedAt: null };
  if (isTerminalStatus(status)) return { outcome: "FOUND", movedAt: facts.checkedAt };
  if (facts.businessDays >= threshold) return { outcome: "STUCK", movedAt: null };
  if (!task) return { outcome: "MOVING", movedAt: null };
  const before = task.parcel.lastScanAt ? Date.parse(task.parcel.lastScanAt) : NaN;
  const now = facts.lastScanAt ? Date.parse(facts.lastScanAt) : NaN;
  const moved = Number.isFinite(now) && (!Number.isFinite(before) || now > before);
  return { outcome: "MOVING", movedAt: moved ? facts.lastScanAt : task.parcel.movedAt ?? null };
}

/** One pass. Everything outside (database, carrier, ntfy) comes in through `deps`. */
export async function runLostParcelScan(deps: ScanDeps): Promise<ScanSummary> {
  const { now, cfg, dryRun } = deps;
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
  };

  const { parcels, warnings } = await deps.listParcels();
  summary.warnings = warnings;
  const tasks = await deps.tasksByKey();
  const listed = new Set(parcels.map((p) => p.key));
  const followed = [...tasks.values()].filter((t) => t.status === "OPEN" && !listed.has(t.parcel.key)).map(parcelFromTask);
  const all = [...parcels, ...followed.filter((p): p is WatchedParcel => p !== null)];
  summary.watched = all.length;

  const open: WatchedParcel[] = [];
  const fresh: WatchedParcel[] = [];
  for (const p of all) {
    const task = tasks.get(p.key);
    if (task && task.status !== "OPEN") {
      summary.handled++;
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
  let stopped = false;
  const fail = (p: WatchedParcel, read: Extract<CarrierRead, { ok: false }> | null) => {
    summary.unreadable++;
    if (read) {
      summary.failures[read.reason] = (summary.failures[read.reason] ?? 0) + 1;
      summary.firstError ??= `${p.trackingNumber} : ${read.message}`;
    }
    deps.log?.({ parcel: p, outcome: "UNREADABLE", days: null, task: null, read });
  };

  const handle = async (p: WatchedParcel) => {
    if (stopped) return fail(p, null);
    let read: CarrierRead;
    try {
      read = await deps.read(p);
    } catch (err) {
      read = { ok: false, reason: "ERROR", message: err instanceof Error ? err.message : String(err) };
    }
    if (!read.ok) {
      if (SYSTEMIC_FAILURES.includes(read.reason) && summary.checked === 0) {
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
    let done: ScanEvent["task"] = null;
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
        if (await deps.closeTask(task.id, `Livré selon La Poste${words}, contrôle du ${ddmm(now)} : tâche fermée toute seule.`)) {
          summary.closed++;
          done = "closed";
        }
      } else if (await deps.refreshTask(task.id, facts)) {
        summary.refreshed++;
        done = "refreshed";
      }
    }
    deps.log?.({ parcel: p, outcome: verdict.outcome, days: facts.businessDays, task: done, read });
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

/** The real pass: the database, the Swiss Post tracking API, the team's ntfy topic. `dryRun` writes nothing. */
export async function runLostParcelPass(opts: { now?: Date; dryRun?: boolean; log?: (event: ScanEvent) => void; cfg?: Partial<ScanConfig> } = {}): Promise<ScanSummary> {
  const now = opts.now ?? new Date();
  const cfg = { ...scanConfigFromEnv(), ...opts.cfg };
  const dryRun = opts.dryRun === true;
  const startedAt = new Date();
  const since = new Date(now.getTime() - cfg.windowDays * 86_400_000);
  const summary = await runLostParcelScan({
    now,
    cfg,
    dryRun,
    listParcels: () => listWatchedParcels(prisma, { now, windowDays: cfg.windowDays }),
    tasksByKey: () => lostParcelTasksByKey(since),
    read: (p) => readSwissPostParcel(p.mailpieceIds),
    openTask: (p, facts) => openLostParcelTask({ channel: p.channel, orderRef: p.orderRef, orderName: p.orderName, parcel: facts }).then((r) => ({ created: r.created })),
    refreshTask: refreshLostParcelTask,
    closeTask: closeLostParcelTask,
    push: pushLostParcel,
    log: opts.log,
  });
  if (!dryRun) {
    await recordLostParcelRun(prisma, summary, startedAt, new Date()).catch((err) => console.warn("[lost-parcel] run log not written:", err instanceof Error ? err.message : String(err)));
  }
  return summary;
}
