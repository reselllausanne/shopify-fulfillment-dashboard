import { prisma } from "@/app/lib/prisma";
import { listWatchedParcels, type WatchedParcel } from "@/lib/lostParcel/parcels";
import { fetchSwissPostMailpiecesByIds } from "@/lib/swissPost";
import { openParcelReturnedTask, parcelReturnedGuidance } from "@/lib/sav/parcelReturnedTask";
import { businessDaysSince, swissPostTrackingLink } from "@/lib/lostParcel/stuck";
import { closeLostParcelTask, openLostParcelTask, type LostParcelFacts } from "@/lib/sav/tasks";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { ddmm } from "@/lib/alerts/time";
import { applyReading, batches, HANDOVER_NOT_POSTED_BUSINESS_DAYS, judgeHandover, OUTBOUND_BATCH, OUTBOUND_MAX_BATCHES, OUTBOUND_WINDOW_DAYS, planPass, readingsOf, type Reading, type StopReason, type TrackedRow } from "./rules";
import { upsertUndeliverableReturn } from "./returnFile";

/**
 * The outbound parcel watch, one pass: every parcel we sent with Swiss Post in the last 60 days is kept in
 * OutboundParcelTracking and asked about at Swiss Post, 50 numbers a call, until it is delivered or comes back.
 * A parcel coming back ("RETURNED") opens, once, a return file the warehouse scan finds (MarketplaceReturn,
 * kind UNDELIVERABLE) and a customer-service task (SavTask PARCEL_RETURNED).
 *
 * Read-only towards the outside: no customer mail, no Shopify / Galaxus / Decathlon write. A failed call stops
 * the pass (the next one, two hours later, picks up); one bad number never fails the others.
 *
 *   OUTBOUND_TRACKING_ENABLED=0   switches the watch off (on by default when the Swiss Post tracking credentials exist)
 */

export const OUTBOUND_JOB = "outbound-tracking";

export type PassSummary = {
  at: string;
  dryRun: boolean;
  /** Parcels of the window, from our tables. */
  listed: number;
  /** New parcels written this pass. */
  added: number;
  /** Followed (not stopped) before this pass. */
  following: number;
  stopped: Partial<Record<StopReason, number>>;
  asked: number;
  answered: number;
  /** Over the per-pass cap: asked next pass. */
  overCap: number;
  returned: number;
  filesOpened: number;
  tasksOpened: number;
  /** Parcels we scanned out that the carrier still had not scanned after the threshold: tasks opened this pass. */
  notPostedOpened: number;
  /** Those tasks closed because the carrier finally scanned the parcel. */
  notPostedClosed: number;
  /** A carrier call failed: the pass stopped there. */
  stoppedEarly: string | null;
  warnings: string[];
};

export function outboundTrackingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.OUTBOUND_TRACKING_ENABLED === "0") return false;
  const id = env.SWISS_POST_TRACKING_CLIENT_ID || env.SWISS_POST_CLIENT_ID;
  const secret = env.SWISS_POST_TRACKING_CLIENT_SECRET || env.SWISS_POST_CLIENT_SECRET;
  return Boolean(id && secret);
}

type Row = TrackedRow & {
  id: string;
  channel: string;
  orderName: string;
  orderRef: string;
  portalRef: string | null;
  trackingNumber: string;
  returnFileId: string | null;
  savTaskId: string | null;
  handedOverAt: Date | null;
  firstCarrierScanAt: Date | null;
  notPostedTaskId: string | null;
};

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);

export type PassDeps = {
  now: Date;
  dryRun: boolean;
  listParcels: () => Promise<{ parcels: WatchedParcel[]; warnings: string[] }>;
  /** One Swiss Post call for up to 50 numbers; throws or returns ok:false on failure. */
  fetchStatuses: (ids: string[]) => Promise<{ ok: boolean; status: number; data: unknown }>;
  onReturned: (row: Row, applied: { statusTitle: string | null }) => Promise<{ returnFileId: string; fileCreated: boolean; savTaskId: string; taskCreated: boolean }>;
  /** We handed the parcel over, the carrier never scanned it: open the task (once) and push. Returns the task id. */
  onNotPosted?: (row: Row, businessDays: number) => Promise<{ taskId: string; created: boolean }>;
  /** The carrier scanned a parcel whose "never posted" task is open: close it. */
  onPostedAfterAll?: (row: Row, applied: { statusTitle: string | null; lastEventAt: Date | null }) => Promise<boolean>;
};

async function syncRows(parcels: WatchedParcel[], dryRun: boolean): Promise<number> {
  if (!parcels.length || dryRun) return 0;
  // The row's key is the number Swiss Post is asked with (the first mailpiece id), so that an answer finds its row.
  const withId = parcels.filter((p) => p.mailpieceIds[0]);
  const known = new Set((await prisma.outboundParcelTracking.findMany({ where: { key: { in: withId.map((p) => p.mailpieceIds[0]) } }, select: { key: true } })).map((r) => r.key));
  const fresh = withId.filter((p) => !known.has(p.mailpieceIds[0]));
  if (!fresh.length) return 0;
  const res = await prisma.outboundParcelTracking.createMany({
    data: fresh.map((p) => ({ key: p.mailpieceIds[0], trackingNumber: p.trackingNumber, channel: p.channel, orderName: p.orderName, orderRef: p.orderRef, portalRef: p.portalRef ?? null, shippedAt: p.shippedAt })),
    skipDuplicates: true,
  });
  return res.count;
}

export async function runOutboundTrackingScan(deps: PassDeps): Promise<PassSummary> {
  const { now, dryRun } = deps;
  const summary: PassSummary = { at: now.toISOString(), dryRun, listed: 0, added: 0, following: 0, stopped: {}, asked: 0, answered: 0, overCap: 0, returned: 0, filesOpened: 0, tasksOpened: 0, notPostedOpened: 0, notPostedClosed: 0, stoppedEarly: null, warnings: [] };
  const warn = (t: string) => {
    if (summary.warnings.length < 20) summary.warnings.push(t);
  };

  const { parcels, warnings } = await deps.listParcels();
  summary.listed = parcels.length;
  summary.warnings.push(...warnings);
  summary.added = await syncRows(parcels, dryRun);

  const rows = (await prisma.outboundParcelTracking.findMany({ where: { stoppedAt: null }, orderBy: { shippedAt: "asc" } })) as Row[];
  summary.following = rows.length;
  const { ask, stop } = planPass(rows, now, OUTBOUND_MAX_BATCHES * OUTBOUND_BATCH);
  summary.overCap = Math.max(0, rows.length - stop.length - ask.length);
  for (const { row, reason } of stop) {
    summary.stopped[reason] = (summary.stopped[reason] ?? 0) + 1;
    if (!dryRun) await prisma.outboundParcelTracking.update({ where: { id: row.id }, data: { stoppedAt: now, stopReason: reason } }).catch((err) => warn(`Arrêt du suivi ${row.trackingNumber} non écrit : ${errorText(err)}`));
  }

  for (const batch of batches(ask)) {
    let readings: Map<string, Reading>;
    try {
      const res = await deps.fetchStatuses(batch.map((r) => r.key));
      // 206: some numbers unknown, the rest is there. 404: none known. Anything else stops the pass.
      if (!res.ok && res.status !== 404) {
        summary.stoppedEarly = `La Poste répond ${res.status}`;
        break;
      }
      readings = res.status === 404 ? new Map() : readingsOf(res.data);
    } catch (err) {
      summary.stoppedEarly = errorText(err);
      break;
    }
    summary.asked += batch.length;
    for (const row of batch) {
      const reading = readings.get(row.key) ?? null;
      if (reading) summary.answered++;
      const applied = applyReading(row, reading, now);
      if (applied.nowReturned) summary.returned++;
      if (dryRun) continue;
      try {
        let link: { returnFileId?: string; savTaskId?: string; returnedAt?: Date } = {};
        if (applied.nowReturned || (applied.status === "RETURNED" && (!row.returnFileId || !row.savTaskId))) {
          const r = await deps.onReturned(row, applied);
          link = { returnFileId: r.returnFileId, savTaskId: r.savTaskId, returnedAt: applied.lastEventAt ?? now };
          if (r.fileCreated) summary.filesOpened++;
          if (r.taskCreated) summary.tasksOpened++;
        }
        // Departure scan: the carrier's first scan, and the parcel we handed over that it never scanned.
        const handover = judgeHandover(row, applied, now, businessDaysSince);
        const handoverData: { firstCarrierScanAt?: Date; notPostedTaskId?: string } = {};
        if (handover.firstCarrierScanAt) handoverData.firstCarrierScanAt = handover.firstCarrierScanAt;
        if (handover.openNotPosted && deps.onNotPosted) {
          const t = await deps.onNotPosted(row, handover.businessDays);
          handoverData.notPostedTaskId = t.taskId;
          if (t.created) summary.notPostedOpened++;
        }
        if (handover.closeNotPosted && deps.onPostedAfterAll) {
          if (await deps.onPostedAfterAll(row, applied)) summary.notPostedClosed++;
        }
        await prisma.outboundParcelTracking.update({
          where: { id: row.id },
          data: { status: applied.status, statusTitle: applied.statusTitle, lastEventAt: applied.lastEventAt, checkedAt: applied.checkedAt, checks: { increment: 1 }, stoppedAt: applied.stoppedAt, stopReason: applied.stopReason, ...link, ...handoverData },
        });
      } catch (err) {
        // Left unstopped: asked again next pass rather than a parcel coming back and nobody told.
        warn(`Colis ${row.trackingNumber} non écrit : ${errorText(err)}`);
      }
    }
  }
  return summary;
}

/** A parcel comes back: its return file (once) and its customer-service task (once), linked. */
export async function handleReturnedParcel(row: Row, applied: { statusTitle: string | null; lastEventAt?: Date | null }, now: Date) {
  const returnedAt = applied.lastEventAt ?? now;
  const trackingUrl = `https://www.post.ch/swisspost-tracking?formattedParcelCodes=${encodeURIComponent(row.key)}`;
  const file = await upsertUndeliverableReturn(prisma, {
    key: row.key,
    channel: row.channel,
    orderName: row.orderName,
    orderRef: row.orderRef,
    portalRef: row.portalRef,
    trackingNumber: row.trackingNumber,
    trackingUrl,
    shippedAt: row.shippedAt,
    returnedAt,
    statusTitle: applied.statusTitle,
  });
  const task = await openParcelReturnedTask({
    channel: row.channel,
    orderRef: row.orderRef,
    orderName: row.orderName,
    parcel: {
      key: row.key,
      carrier: "Poste suisse",
      trackingNumber: row.trackingNumber,
      trackingUrl,
      shippedAt: row.shippedAt.toISOString(),
      returnedAt: returnedAt.toISOString(),
      carrierStatusText: applied.statusTitle,
      returnFileId: file.id,
      guidance: parcelReturnedGuidance(row.channel),
    },
  });
  return { returnFileId: file.id, fileCreated: file.created, savTaskId: task.task.id, taskCreated: task.created };
}

function lostFacts(row: Row, businessDays: number, applied?: { statusTitle: string | null; lastEventAt: Date | null; status?: string | null }): LostParcelFacts {
  return {
    key: row.key,
    carrier: "Poste suisse",
    trackingNumber: row.trackingNumber,
    trackingUrl: swissPostTrackingLink(row.key),
    shippedAt: (row.handedOverAt ?? row.shippedAt).toISOString(),
    lastScanAt: applied?.lastEventAt ? applied.lastEventAt.toISOString() : null,
    lastScanText: applied?.statusTitle ?? null,
    carrierStatus: applied?.status ?? row.status ?? "NOT_YET_SENT",
    carrierStatusText: applied?.statusTitle ?? null,
    businessDays,
    threshold: HANDOVER_NOT_POSTED_BUSINESS_DAYS,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * A parcel we scanned at the door that the carrier never scanned: one SAV task per parcel, ever, and one push to
 * the team's phone (ntfy topic SAV_NTFY_TOPIC, else NTFY_TOPIC). The task is the LOST_PARCEL kind the SAV day
 * screen already lists.
 */
export async function handleNotPosted(row: Row, businessDays: number, now: Date): Promise<{ taskId: string; created: boolean }> {
  const facts = lostFacts(row, businessDays);
  const { task, created } = await openLostParcelTask({ channel: row.channel, orderRef: row.orderRef, orderName: row.orderName, parcel: facts });
  if (created) {
    const topic = String(process.env.SAV_NTFY_TOPIC ?? "").trim() || String(process.env.NTFY_TOPIC ?? "").trim();
    if (topic) {
      const when = row.handedOverAt ?? row.shippedAt;
      await notifyNtfy(
        {
          title: `Colis jamais scanné par la Poste ${row.orderName}`,
          message: `Remis à la Poste le ${ddmm(when)}${row.handedOverAt ? "" : " (étiquette)"}, aucun scan depuis (${businessDays} jours ouvrés). Suivi ${row.trackingNumber}. Tâche ouverte dans SAV, Aujourd'hui.`,
          priority: "high",
          tags: ["package", "warning"],
          click: swissPostTrackingLink(row.key),
          dedupeKey: `not-posted:${row.key}`,
          dedupeTtlMs: 30 * 86_400_000,
        },
        { ...process.env, NTFY_TOPIC: topic }
      ).catch((err) => console.warn("[outbound-tracking] push not sent:", errorText(err), now.toISOString()));
    }
  }
  return { taskId: task.id, created };
}

/** The carrier scanned it after all: the task closes by itself, with the carrier's word written. */
export async function handlePostedAfterAll(row: Row, applied: { statusTitle: string | null; lastEventAt: Date | null; status?: string | null }): Promise<boolean> {
  if (!row.notPostedTaskId) return false;
  const when = applied.lastEventAt ? ` le ${ddmm(applied.lastEventAt)}` : "";
  return closeLostParcelTask(row.notPostedTaskId, `La Poste a scanné le colis${when}${applied.statusTitle ? ` : ${applied.statusTitle}` : ""}.`, lostFacts(row, 0, applied));
}

/** The real pass: our tables, the Swiss Post tracking API, the return files and SAV tasks. `dryRun` writes nothing. */
export async function runOutboundTrackingPass(opts: { now?: Date; dryRun?: boolean } = {}): Promise<PassSummary> {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true;
  const startedAt = new Date();
  const summary = await runOutboundTrackingScan({
    now,
    dryRun,
    listParcels: () => listWatchedParcels(prisma, { now, windowDays: OUTBOUND_WINDOW_DAYS, keepUntilFinal: true }),
    fetchStatuses: (ids) => fetchSwissPostMailpiecesByIds(ids, "fr"),
    onReturned: (row, applied) => handleReturnedParcel(row, applied, now),
    onNotPosted: (row, days) => handleNotPosted(row, days, now),
    onPostedAfterAll: (row, applied) => handlePostedAfterAll(row, applied),
  });
  if (!dryRun) {
    await prisma.galaxusJobRun
      .create({ data: { jobName: OUTBOUND_JOB, startedAt, finishedAt: new Date(), success: summary.stoppedEarly === null, errorMessage: summary.stoppedEarly, resultJson: summary as unknown as object } })
      .catch((err) => console.warn("[outbound-tracking] run log not written:", errorText(err)));
  }
  return summary;
}
