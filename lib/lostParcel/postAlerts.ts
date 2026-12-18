import { promises as fs } from "node:fs";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { fetchSwissPostMailpiecesByIds } from "@/lib/swissPost";
import { toSwissPostMailpieceId } from "@/lib/swissPostTracking";
import { listWatchedParcels, type WatchedParcel } from "./parcels";
import { DEPARTURE_SCAN_SINCE } from "@/lib/departure";
import { latestPostStatus, postAlertOf, type HandoverFacts, type PostAlert, type PostStatus } from "./postAlertRules";

/**
 * The parcels we sent with La Poste that need a person: read from the tracking API, at most once an hour, shown
 * among the problems of the owner's dashboard. Nothing is written in the base and nothing is sent to anyone.
 */

export type PostAlertRow = PostAlert & { orderName: string; channel: string; trackingNumber: string; trackingUrl: string; shippedAt: string };
export type PostAlertReport = { at: string; watched: number; alerts: PostAlertRow[]; warnings: string[] };

const WINDOW_DAYS = 30;
const TTL_MS = 60 * 60_000;
/** Swiss Post's fair use: a delivered parcel is never asked about again. */
const DONE_FILE = path.join(process.cwd(), ".data", "post-delivered.json");

let cached: { at: number; report: PostAlertReport } | null = null;
let running: Promise<PostAlertReport> | null = null;

async function readDone(): Promise<Set<string>> {
  try {
    return new Set(JSON.parse(await fs.readFile(DONE_FILE, "utf8")) as string[]);
  } catch {
    return new Set();
  }
}

async function build(now: Date): Promise<PostAlertReport> {
  const { parcels, warnings } = await listWatchedParcels(prisma, { now, windowDays: WINDOW_DAYS });
  const done = await readDone();
  // The door's word on each parcel (departure scan), when the tracking table exists.
  const handovers = new Map<string, HandoverFacts>();
  try {
    const keys = parcels.map((p) => p.mailpieceIds[0]).filter(Boolean);
    const rows = keys.length ? await prisma.outboundParcelTracking.findMany({ where: { key: { in: keys } }, select: { key: true, handedOverAt: true, shippedAt: true } }) : [];
    for (const r of rows) handovers.set(r.key, { handedOverAt: r.handedOverAt, watched: r.shippedAt >= DEPARTURE_SCAN_SINCE });
  } catch (err) {
    warnings.push(`Scan de départ illisible : ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
  const todo: Array<{ id: string; parcel: WatchedParcel }> = [];
  for (const parcel of parcels) {
    const id = parcel.mailpieceIds[0];
    if (id && !done.has(id)) todo.push({ id, parcel });
  }
  const alerts: PostAlertRow[] = [];
  for (let i = 0; i < todo.length; i += 50) {
    const batch = todo.slice(i, i + 50);
    const res = await fetchSwissPostMailpiecesByIds(batch.map((b) => b.id));
    // A refused or failed call stops the pass: a half-read list would look like lost parcels.
    if (!res.ok && res.status !== 404) throw new Error(`La Poste répond ${res.status}`);
    // One number may carry several mailpieces: delivered to the customer, then sent back with the same number.
    const pieces = new Map<string, PostStatus[]>();
    for (const m of (res.data?.mailpieces ?? []) as Array<{ mailpieceId?: string; status?: { status?: string; title?: string }; lastUpdateTimestamp?: string }>) {
      const id = toSwissPostMailpieceId(m.mailpieceId);
      if (id) pieces.set(id, [...(pieces.get(id) ?? []), { status: m.status?.status ?? null, title: m.status?.title ?? null, lastUpdateAt: m.lastUpdateTimestamp ?? null }]);
    }
    const known = new Map<string, PostStatus>([...pieces].map(([id, list]) => [id, latestPostStatus(list)]));
    for (const { id, parcel } of batch) {
      const status = known.get(id) ?? null;
      if (status?.status === "DELIVERED") done.add(id);
      const alert = postAlertOf(status, parcel.shippedAt, now, handovers.get(id) ?? null);
      if (alert) alerts.push({ ...alert, orderName: parcel.portalRef ?? parcel.orderName, channel: parcel.channel, trackingNumber: parcel.trackingNumber, trackingUrl: parcel.trackingUrl, shippedAt: parcel.shippedAt.toISOString() });
    }
  }
  await fs.mkdir(path.dirname(DONE_FILE), { recursive: true });
  await fs.writeFile(DONE_FILE, JSON.stringify([...done].slice(-20000)));
  alerts.sort((a, b) => a.shippedAt.localeCompare(b.shippedAt));
  return { at: now.toISOString(), watched: parcels.length, alerts, warnings };
}

export async function loadPostAlerts(now: Date = new Date()): Promise<PostAlertReport> {
  if (cached && now.getTime() - cached.at < TTL_MS) return cached.report;
  running ??= build(now)
    .then((report) => {
      cached = { at: now.getTime(), report };
      return report;
    })
    .finally(() => {
      running = null;
    });
  return running;
}
