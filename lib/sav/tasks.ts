import { prisma } from "@/app/lib/prisma";
import { TRACKING_STOP_DAYS } from "@/lib/lostParcel/stuck";
import { LATE_HANDLED_KIND } from "./late";
import { normalizeOrderName } from "./orderFacts";

/**
 * Work waiting for the customer-service person, opened by the warehouse, the order book or the parcel watch.
 * Two kinds:
 *   RETURN_DECISION  a returned pair was seen (scanned back into stock, or marked returned in the order book),
 *                    someone has to decide what the customer gets;
 *   LOST_PARCEL      a parcel we sent has had no new carrier scan for 3 business days (lib/lostParcel/scan.ts),
 *                    someone has to chase it with La Poste.
 * Nothing here refunds, writes to a customer or to a shop: the decision is written in words, the gesture itself
 * is done where it is done today (Shopify, the Galaxus portal, La Poste).
 */

/** PARCEL_RETURNED: a parcel we sent is coming back to us, undelivered (lib/outboundTracking, lib/sav/parcelReturnedTask.ts). */
export type SavTaskKind = "RETURN_DECISION" | "LOST_PARCEL" | "PARCEL_RETURNED";
export type SavTaskStatus = "OPEN" | "DONE" | "DISMISSED";
export type ReturnSeenBy = "WAREHOUSE" | "ORDERBOOK";
export type ReturnKind = "CUSTOMER_RETURN" | "SHIPMENT_CANCELLED";

/** What the returns desk saw when it opened the parcel (the same four words as the return file's control). */
export type ReturnInspectionCondition = "ok" | "worn" | "damaged" | "wrong_item";
export type ReturnInspection = {
  condition: ReturnInspectionCondition;
  /** Original box in good state; null when the desk did not say. */
  boxOk: boolean | null;
  note: string | null;
  by?: string | null;
  at?: string | null;
  /** Checked « ok »: the pair is back on the shelves (or about to be, label printed at the desk). */
  restocked?: boolean;
};

const INSPECTION_WORD: Record<ReturnInspectionCondition, string> = { ok: "bon état", worn: "portée", damaged: "abîmée", wrong_item: "mauvais article (pas la paire vendue)" };

/** Pure: the desk's control in one line, for the person who decides. */
export function inspectionWords(i: ReturnInspection): string {
  const parts = [INSPECTION_WORD[i.condition] ?? i.condition];
  if (i.boxOk === false) parts.push("boîte abîmée ou absente");
  else if (i.boxOk === true) parts.push("boîte d'origine ok");
  const head = parts.join(", ");
  return i.note ? `${head} : ${i.note}` : head;
}

/** A parcel the carrier has not scanned for a while (task kind LOST_PARCEL). Dates are ISO strings. */
export type LostParcelFacts = {
  /** The parcel number without dots or spaces: one task per key, ever. */
  key: string;
  carrier: string;
  trackingNumber: string;
  trackingUrl: string;
  shippedAt: string;
  /** Newest carrier scan; null = the carrier never scanned it since it left. */
  lastScanAt: string | null;
  lastScanText: string | null;
  carrierStatus: string | null;
  carrierStatusText: string | null;
  /** Business days without a scan at the last check (the screens recount from lastScanAt / shippedAt). */
  businessDays: number;
  threshold: number;
  /** Last carrier reading. */
  checkedAt: string;
  /** The carrier scanned the parcel again after the alert. */
  movedAt?: string | null;
  /**
   * La Poste is no longer asked about the parcel: 10 days without a new event (fair use of its free tracking API).
   * The task stays open; the facts above are the last ones read.
   */
  trackingStoppedAt?: string | null;
};

/** A parcel we sent that Swiss Post is bringing back to us (task kind PARCEL_RETURNED). Dates are ISO strings. */
export type ParcelReturnedFacts = {
  /** The parcel number without dots or spaces: one task per parcel, ever. */
  key: string;
  carrier: string;
  trackingNumber: string;
  trackingUrl: string;
  shippedAt: string;
  /** When Swiss Post first said "returned". */
  returnedAt: string;
  carrierStatusText: string | null;
  /** The return file (MarketplaceReturn) the warehouse scan finds. */
  returnFileId: string | null;
  /** What the customer-service person does, channel by channel, in words. */
  guidance: string;
};

export type SavTaskDetails = {
  /** Return tasks: who saw the pair come back. */
  seenBy?: ReturnSeenBy;
  /** Lost-parcel tasks: the parcel and what the carrier last said. */
  parcel?: LostParcelFacts | null;
  /** Parcel-returned tasks: the undelivered parcel coming back (lib/sav/parcelReturnedTask.ts). */
  parcelReturn?: ParcelReturnedFacts | null;
  productName?: string | null;
  sizeLabel?: string | null;
  gtin?: string | null;
  returnKind?: ReturnKind | null;
  /** Warehouse control state after the scan: PENDING, QUARANTINE, PASSED. */
  qcState?: string | null;
  condition?: string | null;
  boxCondition?: string | null;
  location?: string | null;
  returnRef?: string | null;
  note?: string | null;
  labelCode?: string | null;
  warehouseUnitId?: string | null;
  /** The sale, when known: gross price in CHF. */
  soldChf?: number | null;
  /** Where the pair is now, in words. */
  stockWord?: string | null;
  /** The Gorgias ticket the app opened for this task (lib/sav/gorgiasSync.ts). */
  gorgiasTicketId?: number | null;
  /** The app's own closing of the task was written on that ticket. */
  gorgiasClosedNoted?: boolean;
  /** The returns desk's control of the parcel (one pop-up, every channel). */
  inspection?: ReturnInspection | null;
  /** How many pairs of the return file the desk took in so far (several pairs share one task). */
  pairsSeen?: number | null;
  /**
   * Return tasks (Shopify): what the rule of 2026-12-09 gives back, from the file's list price, so the person sees
   * the amounts before opening the order sheet (which refines them with the paid price). storeCredit null: not offered.
   */
  refundQuote?: { currency: string; gross: number; card: number; storeCredit: number | null; fullRefund: boolean } | null;
};

export type SavTaskRow = {
  id: string;
  kind: SavTaskKind;
  orderName: string;
  channel: string | null;
  orderRef: string | null;
  unitId: string | null;
  lineId: string | null;
  /** The return file the parcel belongs to (MarketplaceReturn.id), when known. */
  marketplaceReturnId: string | null;
  title: string;
  details: SavTaskDetails | null;
  status: SavTaskStatus;
  decision: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdBy: string;
  createdAt: string;
};

export class SavTaskError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

const isShopify = (channel: string | null | undefined) => String(channel ?? "").toUpperCase().startsWith("SHOPIFY");

/** The order as the customer-service screens know it: "#8101" for Shopify, the portal number elsewhere. */
export function savOrderName(channel: string | null | undefined, orderRef: string | null | undefined): string | null {
  const ref = String(orderRef ?? "").trim();
  if (!ref) return null;
  return isShopify(channel) ? (normalizeOrderName(ref) ?? ref) : ref;
}

/** Where the pair is now, for the person who decides the refund. */
export function stockWordFor(d: Pick<SavTaskDetails, "seenBy" | "qcState" | "note" | "location" | "inspection" | "warehouseUnitId">): string {
  if (d.seenBy === "ORDERBOOK") return "pas de fiche en stock : paire achetée pour cette commande, à recevoir à l'entrepôt";
  // The parcel was opened at the returns desk and the pair has no label yet (it never was in the warehouse).
  if (d.inspection && !d.warehouseUnitId) {
    return d.inspection.condition === "ok" ? "contrôlée bon état : l'entrepôt la rentre en stock (étiquette imprimée au comptoir)" : `mise de côté à l'entrepôt (${inspectionWords(d.inspection)})`;
  }
  if (d.qcState === "QUARANTINE") return `en quarantaine${d.location ? ` (${d.location})` : ""}${d.note ? ` : ${d.note}` : ""}`;
  if (d.qcState === "PASSED") return `contrôlée, en stock${d.location ? ` (${d.location})` : ""}, sans droit de vente tant que personne ne le rend`;
  return `en stock${d.location ? ` (${d.location})` : ""}, contrôle à faire, sans droit de vente`;
}

/** Pure: the one line the list shows. */
export function returnTaskTitle(d: SavTaskDetails, orderName: string): string {
  const pair = [d.productName, d.sizeLabel ? `(${d.sizeLabel})` : null].filter(Boolean).join(" ") || d.labelCode || "paire";
  const what = d.returnKind === "SHIPMENT_CANCELLED" ? "Colis revenu" : "Retour reçu";
  return `${what} : ${pair}, commande ${orderName}. Rembourser ?`;
}

export const toSavTaskRow = (r: Parameters<typeof toRow>[0]): SavTaskRow => toRow(r);

const toRow = (r: {
  id: string;
  kind: string;
  orderName: string;
  channel: string | null;
  orderRef: string | null;
  unitId: string | null;
  lineId: string | null;
  marketplaceReturnId?: string | null;
  title: string;
  details: unknown;
  status: string;
  decision: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  createdBy: string;
  createdAt: Date;
}): SavTaskRow => ({
  id: r.id,
  kind: r.kind as SavTaskKind,
  orderName: r.orderName,
  channel: r.channel,
  orderRef: r.orderRef,
  unitId: r.unitId,
  lineId: r.lineId,
  marketplaceReturnId: r.marketplaceReturnId ?? null,
  title: r.title,
  details: r.details && typeof r.details === "object" ? (r.details as SavTaskDetails) : null,
  status: r.status as SavTaskStatus,
  decision: r.decision,
  decidedBy: r.decidedBy,
  decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
});

const clean = (v: unknown, max = 200) => {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
};

/** Pure: the "Colis revenu" title once the parcel is back on the shelf (the scan said what it holds). */
export function parcelTaskBackTitle(title: string, d: Pick<SavTaskDetails, "productName" | "sizeLabel" | "location">): string {
  const base = title.replace(/ Revenu à l'entrepôt.*$/, "").replace(/ Réexpédier ou rembourser \?$/, "");
  const what = [d.productName, d.sizeLabel].filter(Boolean).join(" ");
  const where = d.location ? `, ${d.location}` : "";
  return `${base} Revenu à l'entrepôt${what ? ` : ${what}` : ""}${where}. Réexpédier ou rembourser ?`;
}

/**
 * A returned pair was seen: one open task per pair, or per return file when the parcel came with one (its pairs
 * share the task). Seen again (scanned twice, scanned after the order book already said "returned", a second
 * pair of the same return), the same task is updated, never doubled. Returns the task.
 */
export async function openReturnDecisionTask(input: {
  channel: string | null;
  orderRef: string | null;
  /** When the caller already knows the customer-service name of the order. */
  orderName?: string | null;
  unitId?: string | null;
  lineId?: string | null;
  /** The return file (MarketplaceReturn.id) the parcel belongs to: one task per file. */
  marketplaceReturnId?: string | null;
  details: SavTaskDetails;
  by: string;
}): Promise<SavTaskRow> {
  const orderName = clean(input.orderName, 80) ?? savOrderName(input.channel, input.orderRef) ?? (input.details.labelCode ? `paire ${input.details.labelCode}` : null);
  if (!orderName) throw new SavTaskError("Commande inconnue : impossible d'ouvrir la tâche.");
  const details: SavTaskDetails = {
    ...input.details,
    productName: clean(input.details.productName, 160),
    sizeLabel: clean(input.details.sizeLabel, 40),
    gtin: clean(input.details.gtin, 20),
    note: clean(input.details.note, 500),
    returnRef: clean(input.details.returnRef, 80),
    location: clean(input.details.location, 60),
    labelCode: clean(input.details.labelCode, 60),
    stockWord: input.details.stockWord ?? stockWordFor(input.details),
  };
  const title = returnTaskTitle(details, orderName);
  const by = clean(input.by, 40) ?? "system";
  const unitId = clean(input.unitId, 60);
  const lineId = clean(input.lineId, 80);
  const fileId = clean(input.marketplaceReturnId, 60);
  const sameUnit = [
    ...(fileId ? [{ marketplaceReturnId: fileId }] : []),
    ...(unitId ? [{ unitId }] : []),
    ...(details.warehouseUnitId ? [{ details: { path: ["warehouseUnitId"], equals: details.warehouseUnitId } }] : []),
    ...(!unitId && !details.warehouseUnitId && lineId ? [{ orderName, lineId }] : []),
  ];
  const existing = sameUnit.length ? await prisma.savTask.findFirst({ where: { kind: "RETURN_DECISION", status: "OPEN", OR: sameUnit }, orderBy: { createdAt: "desc" } }) : null;
  // An undelivered parcel already has its "Colis revenu" task (opened by the parcel watch): the scan completes
  // that one with what the warehouse saw, never a second task for the same parcel.
  const parcelTask = !existing && fileId ? await prisma.savTask.findFirst({ where: { kind: "PARCEL_RETURNED", status: "OPEN", marketplaceReturnId: fileId }, orderBy: { createdAt: "desc" } }) : null;
  if (parcelTask) {
    const before = (parcelTask.details as SavTaskDetails | null) ?? {};
    const merged: SavTaskDetails = { ...before, ...details, parcelReturn: before.parcelReturn ?? null, pairsSeen: (before.pairsSeen ?? 0) + (details.warehouseUnitId && details.warehouseUnitId !== before.warehouseUnitId ? 1 : 0) || null };
    const row = await prisma.savTask.update({
      where: { id: parcelTask.id },
      data: {
        title: parcelTaskBackTitle(parcelTask.title, merged),
        details: merged as object,
        unitId: unitId ?? parcelTask.unitId,
        lineId: lineId ?? parcelTask.lineId,
      },
    });
    return toRow(row);
  }
  if (existing) {
    const before = (existing.details as SavTaskDetails | null) ?? { seenBy: details.seenBy };
    // A second pair of the same return file: the task counts it, the newest pair's facts win.
    const another = Boolean(fileId && existing.marketplaceReturnId === fileId && details.warehouseUnitId && before.warehouseUnitId && before.warehouseUnitId !== details.warehouseUnitId);
    const merged: SavTaskDetails = { ...before, ...details, pairsSeen: another ? (before.pairsSeen ?? 1) + 1 : (before.pairsSeen ?? (details.warehouseUnitId ? 1 : null)) };
    const row = await prisma.savTask.update({
      where: { id: existing.id },
      data: {
        title: returnTaskTitle(merged, orderName),
        details: merged as object,
        channel: input.channel ?? existing.channel,
        orderRef: clean(input.orderRef, 80) ?? existing.orderRef,
        unitId: unitId ?? existing.unitId,
        lineId: lineId ?? existing.lineId,
        marketplaceReturnId: fileId ?? existing.marketplaceReturnId,
      },
    });
    return toRow(row);
  }
  const row = await prisma.savTask.create({
    data: { kind: "RETURN_DECISION", orderName, channel: clean(input.channel, 40), orderRef: clean(input.orderRef, 80), unitId, lineId, marketplaceReturnId: fileId, title, details: details as object, createdBy: by },
  });
  return toRow(row);
}

/**
 * The SAV sheet refunded (or closed without refund) the return file: its open task closes by itself with that
 * decision written, so nobody decides twice. Returns how many tasks it closed (0 when none was open).
 */
export async function closeReturnTasksForFile(marketplaceReturnId: string, decision: string, by: string): Promise<number> {
  const id = clean(marketplaceReturnId, 60);
  if (!id) return 0;
  const done = await prisma.savTask.updateMany({
    where: { kind: { in: ["RETURN_DECISION", "PARCEL_RETURNED"] }, status: "OPEN", marketplaceReturnId: id },
    data: { status: "DONE", decision: clean(decision, 800), decidedBy: clean(by, 40) ?? "sav", decidedAt: new Date() },
  });
  return done.count;
}

/** Who opens, refreshes and closes the lost-parcel tasks by itself (the parcel watch). */
export const LOST_PARCEL_ACTOR = "suivi-colis";

const workingDays = (n: number) => `${n} jour${n > 1 ? "s" : ""} ouvré${n > 1 ? "s" : ""}`;

/** Pure: the one line the list shows for a parcel without news (or that moved again after the alert). */
export function lostParcelTaskTitle(
  p: Pick<LostParcelFacts, "carrier" | "trackingNumber" | "businessDays" | "lastScanAt" | "movedAt" | "trackingStoppedAt">,
  orderName: string
): string {
  const parcel = `commande ${orderName}, ${p.carrier} ${p.trackingNumber}`;
  const stopped = p.trackingStoppedAt ? `, suivi arrêté après ${TRACKING_STOP_DAYS} jours sans nouvelle` : "";
  if (p.movedAt) return `Colis reparti : ${parcel}, nouveau scan après l'alerte${stopped}. Fermer si le client est servi.`;
  const silence = p.lastScanAt ? `aucun nouveau scan depuis ${workingDays(p.businessDays)}` : `jamais scanné depuis son départ (${workingDays(p.businessDays)})`;
  return `Colis bloqué : ${parcel}, ${silence}${stopped}. Chercher avec La Poste ?`;
}

export type LostParcelTaskRef = { id: string; status: SavTaskStatus; orderName: string; channel: string | null; orderRef: string | null; parcel: LostParcelFacts };

/** Lost-parcel tasks read per pass at most: far above three weeks of parcels. */
const LOST_PARCEL_TASKS_READ = 5000;

/** Every open lost-parcel task, and the decided ones opened since `since`, by parcel key (the newest task of a key wins). */
export async function lostParcelTasksByKey(since: Date): Promise<Map<string, LostParcelTaskRef>> {
  const rows = await prisma.savTask.findMany({
    where: { kind: "LOST_PARCEL", OR: [{ status: "OPEN" }, { createdAt: { gte: since } }] },
    orderBy: { createdAt: "desc" },
    take: LOST_PARCEL_TASKS_READ,
    select: { id: true, status: true, orderName: true, channel: true, orderRef: true, details: true },
  });
  const out = new Map<string, LostParcelTaskRef>();
  for (const r of rows) {
    const parcel = (r.details as SavTaskDetails | null)?.parcel;
    // Newest first: the first task met for a key is the one that counts.
    if (parcel?.key && !out.has(parcel.key)) out.set(parcel.key, { id: r.id, status: r.status as SavTaskStatus, orderName: r.orderName, channel: r.channel, orderRef: r.orderRef, parcel });
  }
  return out;
}

/**
 * One task per parcel, ever. A parcel already known is never opened twice: an open task gets the fresh carrier
 * facts, a decided one (done, dismissed) stays as the person left it. `created` says whether this call opened it.
 */
export async function openLostParcelTask(input: { channel: string | null; orderRef: string | null; orderName: string; parcel: LostParcelFacts }): Promise<{ task: SavTaskRow; created: boolean }> {
  const orderName = clean(input.orderName, 80);
  const key = clean(input.parcel.key, 60);
  if (!orderName || !key) throw new SavTaskError("Colis sans commande ou sans numéro : impossible d'ouvrir la tâche.");
  const parcel: LostParcelFacts = { ...input.parcel, key };
  const title = lostParcelTaskTitle(parcel, orderName);
  const existing = await prisma.savTask.findFirst({ where: { kind: "LOST_PARCEL", details: { path: ["parcel", "key"], equals: key } }, orderBy: { createdAt: "desc" } });
  if (existing) {
    if (existing.status !== "OPEN") return { task: toRow(existing), created: false };
    const details = { ...((existing.details as SavTaskDetails | null) ?? {}), parcel };
    const row = await prisma.savTask.update({ where: { id: existing.id }, data: { title, details: details as object } });
    return { task: toRow(row), created: false };
  }
  const row = await prisma.savTask.create({
    data: { kind: "LOST_PARCEL", orderName, channel: clean(input.channel, 40), orderRef: clean(input.orderRef, 80), title, details: { parcel } as object, createdBy: LOST_PARCEL_ACTOR },
  });
  return { task: toRow(row), created: true };
}

/** New carrier facts for a parcel whose task is still open (it moved again, or is still silent). False when the task is decided. */
export async function refreshLostParcelTask(id: string, parcel: LostParcelFacts): Promise<boolean> {
  const row = await prisma.savTask.findUnique({ where: { id }, select: { kind: true, status: true, orderName: true, details: true } });
  if (!row || row.kind !== "LOST_PARCEL" || row.status !== "OPEN") return false;
  const details = { ...((row.details as SavTaskDetails | null) ?? {}), parcel };
  const done = await prisma.savTask.updateMany({ where: { id, status: "OPEN" }, data: { title: lostParcelTaskTitle(parcel, row.orderName), details: details as object } });
  return done.count > 0;
}

/**
 * The carrier says delivered: the open task closes by itself with the reason written (it can be reopened). The
 * reading that closed it stays on the task: reopened, its parcel is never asked about again (Swiss Post's fair use).
 */
export async function closeLostParcelTask(id: string, decision: string, parcel?: LostParcelFacts): Promise<boolean> {
  const row = parcel ? await prisma.savTask.findUnique({ where: { id }, select: { details: true } }) : null;
  const details = parcel ? { ...((row?.details as SavTaskDetails | null) ?? {}), parcel } : null;
  const done = await prisma.savTask.updateMany({
    where: { id, kind: "LOST_PARCEL", status: "OPEN" },
    data: { status: "DONE", decision: clean(decision, 800), decidedBy: LOST_PARCEL_ACTOR, decidedAt: new Date(), ...(details ? { details: details as object } : {}) },
  });
  return done.count > 0;
}

/** `kind` keeps one kind only, `notKind` leaves one out (the SAV day lists stuck parcels apart from the returns). */
export async function listSavTasks(filter: { status?: "OPEN" | "ALL"; orderNames?: string[]; kind?: SavTaskKind; notKind?: SavTaskKind | SavTaskKind[]; limit?: number } = {}): Promise<SavTaskRow[]> {
  const names = filter.orderNames?.map((n) => String(n ?? "").trim()).filter(Boolean);
  const alts = names?.flatMap((n) => [n, normalizeOrderName(n) ?? n]);
  const notKinds = filter.notKind ? (Array.isArray(filter.notKind) ? filter.notKind : [filter.notKind]) : [];
  const rows = await prisma.savTask.findMany({
    where: {
      ...(filter.status === "OPEN" ? { status: "OPEN" } : {}),
      ...(alts?.length ? { orderName: { in: alts } } : {}),
      // The "customer informed" marks of late deliveries are not tasks anyone has to see.
      kind: filter.kind ?? { notIn: [LATE_HANDLED_KIND, ...notKinds] },
    },
    orderBy: [{ createdAt: "desc" }],
    take: Math.min(Math.max(filter.limit ?? 100, 1), 300),
  });
  return rows.map(toRow);
}

export async function countOpenSavTasks(): Promise<number> {
  return prisma.savTask.count({ where: { status: "OPEN" } });
}

/**
 * done: the decision is written (refunded so much, exchanged, refused and why). dismiss: nothing to do.
 * reopen: taken back. Checked against the current state in the same statement: two people cannot both win.
 */
export async function decideSavTask(id: string, change: { action: "done" | "dismiss" | "reopen"; decision?: string | null; by: string }): Promise<SavTaskRow> {
  const decision = clean(change.decision, 800);
  if (change.action === "done" && !decision) throw new SavTaskError("Écrire la décision (remboursé combien, échange, refus et pourquoi).");
  const by = clean(change.by, 40) ?? "sav";
  const now = new Date();
  const from: SavTaskStatus[] = change.action === "reopen" ? ["DONE", "DISMISSED"] : ["OPEN"];
  const data =
    change.action === "reopen"
      ? { status: "OPEN", decision: null, decidedBy: null, decidedAt: null }
      : { status: change.action === "done" ? "DONE" : "DISMISSED", decision, decidedBy: by, decidedAt: now };
  const done = await prisma.savTask.updateMany({ where: { id, status: { in: from } }, data });
  const row = await prisma.savTask.findUnique({ where: { id } });
  if (!row) throw new SavTaskError("Tâche introuvable.", 404);
  if (done.count === 0) throw new SavTaskError(change.action === "reopen" ? "Cette tâche est déjà ouverte." : "Cette tâche a déjà été traitée : recharger la page.", 409);
  return toRow(row);
}
