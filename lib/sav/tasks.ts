import { prisma } from "@/app/lib/prisma";
import { normalizeOrderName } from "./orderFacts";

/**
 * Work waiting for the customer-service person, opened by the warehouse or the order book. Today one kind:
 * a returned pair was seen (scanned back into stock, or marked returned in the order book), and someone has
 * to decide what the customer gets. Nothing here refunds anything: the decision is written in words, the
 * refund itself is done where it is done today (Shopify, the Galaxus portal).
 */

export type SavTaskKind = "RETURN_DECISION";
export type SavTaskStatus = "OPEN" | "DONE" | "DISMISSED";
export type ReturnSeenBy = "WAREHOUSE" | "ORDERBOOK";
export type ReturnKind = "CUSTOMER_RETURN" | "SHIPMENT_CANCELLED";

export type SavTaskDetails = {
  seenBy: ReturnSeenBy;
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
};

export type SavTaskRow = {
  id: string;
  kind: SavTaskKind;
  orderName: string;
  channel: string | null;
  orderRef: string | null;
  unitId: string | null;
  lineId: string | null;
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
export function stockWordFor(d: Pick<SavTaskDetails, "seenBy" | "qcState" | "note" | "location">): string {
  if (d.seenBy === "ORDERBOOK") return "pas de fiche en stock : paire achetée pour cette commande, à recevoir à l'entrepôt";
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

const toRow = (r: {
  id: string;
  kind: string;
  orderName: string;
  channel: string | null;
  orderRef: string | null;
  unitId: string | null;
  lineId: string | null;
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

/**
 * A returned pair was seen: one open task per pair. Seen again (scanned twice, scanned after the order book
 * already said "returned"), the same task is updated, never doubled. Returns the task.
 */
export async function openReturnDecisionTask(input: {
  channel: string | null;
  orderRef: string | null;
  /** When the caller already knows the customer-service name of the order. */
  orderName?: string | null;
  unitId?: string | null;
  lineId?: string | null;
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
  const sameUnit = [
    ...(unitId ? [{ unitId }] : []),
    ...(details.warehouseUnitId ? [{ details: { path: ["warehouseUnitId"], equals: details.warehouseUnitId } }] : []),
    ...(!unitId && !details.warehouseUnitId && lineId ? [{ orderName, lineId }] : []),
  ];
  const existing = sameUnit.length ? await prisma.savTask.findFirst({ where: { kind: "RETURN_DECISION", status: "OPEN", OR: sameUnit }, orderBy: { createdAt: "desc" } }) : null;
  if (existing) {
    const merged: SavTaskDetails = { ...((existing.details as SavTaskDetails | null) ?? { seenBy: details.seenBy }), ...details };
    const row = await prisma.savTask.update({
      where: { id: existing.id },
      data: { title: returnTaskTitle(merged, orderName), details: merged as object, channel: input.channel ?? existing.channel, orderRef: clean(input.orderRef, 80) ?? existing.orderRef, unitId: unitId ?? existing.unitId, lineId: lineId ?? existing.lineId },
    });
    return toRow(row);
  }
  const row = await prisma.savTask.create({
    data: { kind: "RETURN_DECISION", orderName, channel: clean(input.channel, 40), orderRef: clean(input.orderRef, 80), unitId, lineId, title, details: details as object, createdBy: by },
  });
  return toRow(row);
}

export async function listSavTasks(filter: { status?: "OPEN" | "ALL"; orderNames?: string[]; limit?: number } = {}): Promise<SavTaskRow[]> {
  const names = filter.orderNames?.map((n) => String(n ?? "").trim()).filter(Boolean);
  const alts = names?.flatMap((n) => [n, normalizeOrderName(n) ?? n]);
  const rows = await prisma.savTask.findMany({
    where: { ...(filter.status === "OPEN" ? { status: "OPEN" } : {}), ...(alts?.length ? { orderName: { in: alts } } : {}) },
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
