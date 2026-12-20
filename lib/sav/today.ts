import { prisma } from "@/app/lib/prisma";
import { describeLostParcelWatch, lastLostParcelRun, type LostParcelRun, type WatchWord } from "@/lib/lostParcel/runs";
import { lostParcelThreshold } from "@/lib/lostParcel/stuck";
import { bookTablesExist, type BookUnit } from "@/lib/orderbook/book";
import { CHANNEL_LABEL, OPEN_STATES, STATE_LABEL, type Channel, type UnitState } from "@/lib/orderbook/types";
import { gorgiasEnvStatus, gorgiasReadCache, listOpenTickets, type GorgiasEnvStatus, type GorgiasTicket } from "./gorgias";
import { gorgiasLinksForTasks } from "./gorgiasLinks";
import { LATE_HANDLED_DAYS, LATE_HANDLED_KIND } from "./late";
import { listSavRequests, type SavRequestRow } from "./requests";
import { listSavTasks, savOrderName, type SavTaskRow } from "./tasks";

/**
 * The customer-service day in one answer: the returns to decide, the parcels stuck at the carrier, the questions
 * waiting for Théo, the pairs the customer is waiting for, the returns open, and the Gorgias mailbox when it is
 * connected. Every part is read on its own: one table missing or one service down names itself in `warnings` and
 * the rest still shows.
 */

/** A bought pair not here after this many days (from the purchase, else the order) is late. */
export const LATE_SUPPLY_AFTER_DAYS = 10;
/** A pair nobody bought after this many days is late. */
export const NOT_BOUGHT_AFTER_DAYS = 3;

export type LateKind = "ETA_PASSED" | "NO_ARRIVAL" | "NOT_BOUGHT";

export type LateUnit = {
  id: string;
  channel: Channel;
  channelLabel: string;
  orderRef: string;
  orderName: string;
  productName: string;
  sizeLabel: string | null;
  customerName: string | null;
  express: boolean;
  state: UnitState;
  stateLabel: string;
  orderedAt: string;
  ageDays: number;
  supplierName: string | null;
  supplierRef: string | null;
  tracking: string | null;
  eta: string | null;
  purchasedAt: string | null;
  kind: LateKind;
  /** Days past the promise or the threshold. */
  daysLate: number;
  text: string;
};

export type ReturnRow = {
  key: string;
  taskId: string | null;
  unitId: string | null;
  channel: string | null;
  channelLabel: string | null;
  orderName: string;
  orderRef: string | null;
  productName: string | null;
  sizeLabel: string | null;
  seenBy: "WAREHOUSE" | "ORDERBOOK";
  since: string;
  stockWord: string | null;
  title: string;
};

export type ReturnFileRow = {
  id: string;
  platform: string;
  orderName: string;
  productTitle: string | null;
  labelNumber: string | null;
  localStatus: string;
  createdAt: string;
  receivedAt: string | null;
  /** Who acts now: the warehouse (pair not arrived: scan it at arrival) or SAV (arrived, or the file is wrong). */
  owner: "WAREHOUSE" | "SAV";
  word: string;
};

const RETURN_FILE_OPEN = ["pending_receipt", "received", "inspected", "canceled_on_shopify", "closed_on_shopify", "missing_on_shopify"];

function returnFileWord(localStatus: string, receivedAt: Date | null, processStep: string | null, reasonCode: string | null = null): { owner: ReturnFileRow["owner"]; word: string } {
  if (localStatus === "canceled_on_shopify") return { owner: "SAV", word: "Annulé sur Shopify mais encore ouvert chez nous : à remettre à plat (SAV)." };
  if (localStatus === "closed_on_shopify") return { owner: "SAV", word: "Fermé sur Shopify mais encore ouvert chez nous : à remettre à plat (SAV)." };
  if (localStatus === "missing_on_shopify") return { owner: "SAV", word: "Introuvable sur Shopify : à vérifier puis fermer (SAV)." };
  if (processStep === "awaiting_exchange_payment") return { owner: "SAV", word: "Échange : le client doit encore payer la différence." };
  // A size exchange (lib/sav/exchange.ts): checked ok, it goes by itself; the file stays open only when the pair was not ok.
  if (reasonCode === "EXCHANGE") {
    if (receivedAt) return { owner: "SAV", word: "Échange : paire arrivée. En bon état, la nouvelle taille part seule à l'achat ; sinon le SAV décide sur la fiche." };
    return { owner: "WAREHOUSE", word: "Échange : pas encore arrivé. La nouvelle taille sera achetée après le contrôle à l'entrepôt." };
  }
  if (receivedAt) return { owner: "SAV", word: "Arrivé à l'entrepôt : le SAV décide et rembourse." };
  return { owner: "WAREHOUSE", word: "Pas encore arrivé : l'entrepôt le scanne à l'arrivée (Retours), puis le SAV décide." };
}

async function openReturnFiles(): Promise<ReturnFileRow[]> {
  const rows = await prisma.marketplaceReturn.findMany({
    where: { localStatus: { in: RETURN_FILE_OPEN } },
    orderBy: { createdAt: "desc" },
    take: 300,
    select: { id: true, platform: true, externalOrderId: true, productTitle: true, returnLabelNumber: true, localStatus: true, processStep: true, returnReasonCode: true, createdAt: true, receivedAt: true },
  });
  return rows.map((r) => ({
    id: r.id,
    platform: r.platform,
    orderName: r.externalOrderId,
    productTitle: r.productTitle,
    labelNumber: r.returnLabelNumber,
    localStatus: r.localStatus,
    createdAt: r.createdAt.toISOString(),
    receivedAt: r.receivedAt ? r.receivedAt.toISOString() : null,
    ...returnFileWord(r.localStatus, r.receivedAt, r.processStep, r.returnReasonCode),
  }));
}

export type SavToday = {
  at: string;
  /** Open tasks other than stuck parcels (the returns to decide). */
  tasks: SavTaskRow[];
  /** Open "Colis bloqué" tasks: a parcel with no new carrier scan for 3 business days (lib/lostParcel). */
  lostParcels: SavTaskRow[];
  /** Open "Colis revenu" tasks: a parcel we sent is coming back undelivered (lib/outboundTracking). */
  parcelsReturned: SavTaskRow[];
  /** When the parcels were last checked at the carrier, in one sentence. */
  lostParcelWatch: WatchWord;
  /** Gorgias ticket of the order's customer, by task id, when known: its page in the app (/sav/gorgias?ticket=…). */
  gorgiasLinks: Record<string, string>;
  requests: SavRequestRow[];
  late: LateUnit[];
  returns: ReturnRow[];
  /** Return files opened on Shopify/Decathlon and not finished: who must act now. Same rows as /ops/retours and /warehouse/returns. */
  returnFiles: ReturnFileRow[];
  /** `missing` / `invalid`: the variables to set when it is not wired (names only, never a value). */
  gorgias: { configured: boolean; domain: string | null; missing: GorgiasEnvStatus["missing"]; invalid: GorgiasEnvStatus["invalid"]; tickets: GorgiasTicket[]; error: string | null };
  counts: { tasks: number; lostParcels: number; parcelsReturned: number; requests: number; late: number; returns: number; gorgias: number };
  warnings: string[];
};

const DAY = 86_400_000;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const days = (from: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY));
const day = (d: Date) => d.toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

type LateFacts = Pick<BookUnit, "state" | "orderedAt" | "eta" | "purchasedAt" | "supplierName" | "tracking">;

/** Pure: why the customer of this open unit is waiting too long, or null when it is on time. */
export function lateOf(u: LateFacts, now: Date): { kind: LateKind; daysLate: number; text: string } | null {
  if (!OPEN_STATES.includes(u.state as UnitState)) return null;
  if ((u.state === "BOUGHT" || u.state === "IN_TRANSIT") && u.eta && u.eta.getTime() < now.getTime() - DAY) {
    const late = days(u.eta, now);
    return { kind: "ETA_PASSED", daysLate: late, text: `Livraison promise le ${day(u.eta)}, pas arrivée (${late} j de retard).` };
  }
  if (u.state === "BOUGHT" || u.state === "IN_TRANSIT") {
    const since = days(u.purchasedAt ?? u.orderedAt, now);
    if (since > LATE_SUPPLY_AFTER_DAYS) {
      return {
        kind: "NO_ARRIVAL",
        daysLate: since - LATE_SUPPLY_AFTER_DAYS,
        text: `Achetée il y a ${since} j${u.supplierName ? ` (${u.supplierName})` : ""}${u.tracking ? ", colis en route" : ", sans numéro de colis"}, toujours pas arrivée.`,
      };
    }
  }
  if (u.state === "ORDERED") {
    const age = days(u.orderedAt, now);
    if (age > NOT_BOUGHT_AFTER_DAYS) return { kind: "NOT_BOUGHT", daysLate: age - NOT_BOUGHT_AFTER_DAYS, text: `Commandée il y a ${age} j, toujours pas achetée.` };
  }
  return null;
}

const asChannel = (c: string): Channel => (c in CHANNEL_LABEL ? (c as Channel) : "SHOPIFY");

function toLate(u: BookUnit, now: Date): LateUnit | null {
  const late = lateOf(u, now);
  if (!late) return null;
  const channel = asChannel(u.channel);
  return {
    id: u.id,
    channel,
    channelLabel: CHANNEL_LABEL[channel],
    orderRef: u.orderRef,
    orderName: savOrderName(u.channel, u.orderRef) ?? u.orderRef,
    productName: u.productName,
    sizeLabel: u.sizeLabel,
    customerName: u.customerName,
    express: u.express,
    state: u.state as UnitState,
    stateLabel: STATE_LABEL[u.state as UnitState] ?? u.state,
    orderedAt: u.orderedAt.toISOString(),
    ageDays: days(u.orderedAt, now),
    supplierName: u.supplierName,
    supplierRef: u.supplierRef,
    tracking: u.tracking,
    eta: iso(u.eta),
    purchasedAt: iso(u.purchasedAt),
    ...late,
  };
}

/** Pure: the late units in the order a person reads them, the longest wait first, express before the rest at equal wait. */
export function sortLate(units: LateUnit[]): LateUnit[] {
  return [...units].sort((a, b) => b.daysLate - a.daysLate || Number(b.express) - Number(a.express) || a.orderedAt.localeCompare(b.orderedAt));
}

export async function lateUnits(now: Date): Promise<LateUnit[]> {
  const rows = await prisma.orderBookUnit.findMany({
    where: { state: { in: [...OPEN_STATES] }, closedAt: null },
    orderBy: [{ orderedAt: "asc" }],
    take: 2000,
  });
  // A Shopify pair whose StockX buy was cancelled is the machine's (lib/unbuyableRefund): new seller or refund, with
  // its own mails. Kept out of the late list and its Gorgias tickets so the SAV never writes a second time.
  const machineOwned = (u: BookUnit) => u.channel === "SHOPIFY" && u.state === "ORDERED" && u.supplyCancelledAt != null;
  return sortLate(rows.filter((u) => !machineOwned(u)).map((u) => toLate(u, now)).filter((u): u is LateUnit => u !== null));
}

/**
 * The returns still open: the tasks waiting for a decision (warehouse scans and book returns) and the book's
 * RETURNED pairs of the last 90 days that have no decided task yet. One row per pair, the task linked when it exists.
 */
async function openReturns(openTasks: SavTaskRow[], now: Date): Promise<ReturnRow[]> {
  const rows: ReturnRow[] = openTasks
    .filter((t) => t.kind === "RETURN_DECISION")
    .map((t) => ({
      key: `task:${t.id}`,
      taskId: t.id,
      unitId: t.unitId,
      channel: t.channel,
      channelLabel: t.channel && t.channel in CHANNEL_LABEL ? CHANNEL_LABEL[t.channel as Channel] : t.channel,
      orderName: t.orderName,
      orderRef: t.orderRef,
      productName: t.details?.productName ?? null,
      sizeLabel: t.details?.sizeLabel ?? null,
      seenBy: t.details?.seenBy ?? "WAREHOUSE",
      since: t.createdAt,
      stockWord: t.details?.stockWord ?? null,
      title: t.title,
    }));
  const taskUnitIds = new Set(rows.map((r) => r.unitId).filter((id): id is string => Boolean(id)));
  const returned = await prisma.orderBookUnit.findMany({
    where: { state: "RETURNED", stateAt: { gte: new Date(now.getTime() - 90 * DAY) } },
    orderBy: { stateAt: "desc" },
    take: 200,
  });
  const unseen = returned.filter((u) => !taskUnitIds.has(u.id));
  const decided = unseen.length
    ? new Set((await prisma.savTask.findMany({ where: { unitId: { in: unseen.map((u) => u.id) }, status: { not: "OPEN" }, kind: { not: LATE_HANDLED_KIND } }, select: { unitId: true } })).map((t) => t.unitId))
    : new Set<string | null>();
  for (const u of unseen) {
    if (decided.has(u.id)) continue;
    const channel = asChannel(u.channel);
    rows.push({
      key: `unit:${u.id}`,
      taskId: null,
      unitId: u.id,
      channel: u.channel,
      channelLabel: CHANNEL_LABEL[channel],
      orderName: savOrderName(u.channel, u.orderRef) ?? u.orderRef,
      orderRef: u.orderRef,
      productName: u.productName,
      sizeLabel: u.sizeLabel,
      seenBy: "ORDERBOOK",
      since: u.stateAt.toISOString(),
      stockWord: null,
      title: `Retournée dans le carnet : ${u.productName}${u.sizeLabel ? ` (${u.sizeLabel})` : ""}, commande ${savOrderName(u.channel, u.orderRef) ?? u.orderRef}. Aucune tâche ouverte.`,
    });
  }
  return rows.sort((a, b) => b.since.localeCompare(a.since));
}

export async function buildSavToday(now: Date = new Date()): Promise<SavToday> {
  const warnings: string[] = [];
  const part = async <T>(label: string, fallback: T, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(/does not exist/i.test(message) ? `${label} : table absente sur cette base (migration à passer).` : `${label} : ${message}`);
      return fallback;
    }
  };

  // Read apart: a burst of stuck parcels must never push the returns to decide out of the list.
  // Every read that needs nothing else runs side by side (each one is a round trip to the database or to Gorgias).
  const setup = gorgiasEnvStatus(process.env);
  const [tasks, lostParcels, parcelsReturned, lostRun, requests, hasBook, handled, returnFiles, gorgiasRes] = await Promise.all([
    part("Tâches SAV", [] as SavTaskRow[], () => listSavTasks({ status: "OPEN", notKind: ["LOST_PARCEL", "PARCEL_RETURNED"], limit: 200 })),
    part("Colis bloqués", [] as SavTaskRow[], () => listSavTasks({ status: "OPEN", kind: "LOST_PARCEL", limit: 200 })),
    part("Colis revenus", [] as SavTaskRow[], () => listSavTasks({ status: "OPEN", kind: "PARCEL_RETURNED", limit: 200 })),
    part<LostParcelRun | null>("Contrôle des colis", null, () => lastLostParcelRun(prisma)),
    part("Demandes à Théo", [] as SavRequestRow[], () => listSavRequests({ status: "OPEN", limit: 200 })),
    bookTablesExist(prisma).catch(() => false),
    part("Retards suivis", new Set<string | null>(), async () => {
      const marks = await prisma.savTask.findMany({ where: { kind: LATE_HANDLED_KIND, createdAt: { gte: new Date(now.getTime() - LATE_HANDLED_DAYS * DAY) } }, select: { unitId: true } });
      return new Set(marks.map((m) => m.unitId));
    }),
    part("Dossiers de retour", [] as ReturnFileRow[], () => openReturnFiles()),
    setup.configured ? listOpenTickets({ limit: 20 }, { cache: gorgiasReadCache }) : Promise.resolve(null),
  ]);
  const lostParcelWatch = describeLostParcelWatch(lostRun, now, lostParcelThreshold(process.env));
  if (!hasBook) warnings.push("Carnet de commandes non installé sur cette base : retards et retours du carnet non lus.");

  let gorgias: SavToday["gorgias"] = { configured: setup.configured, domain: setup.domain, missing: setup.missing, invalid: setup.invalid, tickets: [], error: null };
  if (gorgiasRes) gorgias = gorgiasRes.ok ? { ...gorgias, tickets: gorgiasRes.data } : { ...gorgias, error: gorgiasRes.error };
  const [allLate, returns, gorgiasLinks] = await Promise.all([
    hasBook ? part("Livraisons en retard", [] as LateUnit[], () => lateUnits(now)) : Promise.resolve([] as LateUnit[]),
    hasBook ? part("Retours ouverts", [] as ReturnRow[], () => openReturns(tasks, now)) : openReturnsWithoutBook(tasks),
    setup.configured ? part("Liens Gorgias", {} as Record<string, string>, () => gorgiasLinksForTasks([...tasks, ...lostParcels, ...parcelsReturned], { max: 10 })) : Promise.resolve({} as Record<string, string>),
  ]);
  const late = allLate.filter((u) => !handled.has(u.id));

  return {
    at: now.toISOString(),
    tasks,
    lostParcels,
    parcelsReturned,
    lostParcelWatch,
    gorgiasLinks,
    requests,
    late,
    returns,
    returnFiles,
    gorgias,
    counts: { tasks: tasks.length, lostParcels: lostParcels.length, parcelsReturned: parcelsReturned.length, requests: requests.length, late: late.length, returns: returns.length + returnFiles.length, gorgias: gorgias.tickets.length },
    warnings,
  };
}

/** Without the order book, the returns are the open tasks alone. */
async function openReturnsWithoutBook(openTasks: SavTaskRow[]): Promise<ReturnRow[]> {
  return openTasks
    .filter((t) => t.kind === "RETURN_DECISION")
    .map((t) => ({
      key: `task:${t.id}`,
      taskId: t.id,
      unitId: t.unitId,
      channel: t.channel,
      channelLabel: t.channel && t.channel in CHANNEL_LABEL ? CHANNEL_LABEL[t.channel as Channel] : t.channel,
      orderName: t.orderName,
      orderRef: t.orderRef,
      productName: t.details?.productName ?? null,
      sizeLabel: t.details?.sizeLabel ?? null,
      seenBy: t.details?.seenBy ?? "WAREHOUSE",
      since: t.createdAt,
      stockWord: t.details?.stockWord ?? null,
      title: t.title,
    }));
}
