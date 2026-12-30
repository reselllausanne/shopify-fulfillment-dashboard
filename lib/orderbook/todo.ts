import { isRegionRefusedDetail } from "@/lib/stockxAutoCheckout/chooseLane";
import { isStockxAutoBuyExcluded } from "@/lib/stockxAutoCheckout/precheckAvailability";
import type { OpsAction, OpsChannel, OpsSeverity, OpsTaskType } from "@/lib/ops/lineTaskState";
import { buildOpsTasks, type OpsBuyerStatusDto, type OpsTaskDto } from "@/lib/ops/opsTasks";
import { businessDaysBetween } from "@/lib/sav/rules";
import { LATE_SUPPLY_AFTER_DAYS } from "@/lib/sav/today";
import { BLOCKED_AFTER_DAYS, NO_TRACKING_AFTER_DAYS } from "@/lib/warehouse/shipping";
import { allocateShelf, productKey, type Allocation, type Shelf } from "./allocation";
import { listOpenUnits, type BookDb, type BookUnit } from "./book";
import { loadElsewhereTags, type ElsewhereTag } from "./elsewhereTag";
import { gtinCodeKey } from "./rules";
import { loadShelf } from "./shelf";
import { wordFor, type StockxWord } from "./stockxSync";
import { CHANNEL_LABEL, STATE_LABEL, type Channel, type UnitState } from "./types";

/**
 * What a person has to do today about the orders: the pairs nobody has bought, the purchases that fell through,
 * the parcels that never got a number, the deliveries that are late, the orders open for too long. Each with
 * what the automatic buyer tried and why it stopped, when it did.
 */

export type TodoIssueKind = "TO_BUY" | "SUPPLIER_CANCELLED" | "NO_TRACKING" | "LATE" | "ARRIVED_UNSCANNED" | "OLD";
export type TodoIssue = { kind: TodoIssueKind; text: string };

export type TodoTask = {
  type: OpsTaskType;
  reason: string;
  /** The buyer's reason code behind `reason` ("too_expensive", "rebuy_no_sellers"…). */
  code: string;
  explanation: string;
  suggestedAction: string;
  actions: OpsAction[];
  severity: OpsSeverity;
  lineKey: string;
  channel: OpsChannel;
  orderRef: string;
  sellChf: number | null;
  bestBuyChf: number | null;
  bestLane: string | null;
  gapPct: number | null;
  stockxOrderNumber: string | null;
  lastVerdictAt: string | null;
  /** The buyer's log on this line, newest first: what it saw and why it stopped, each time it looked. */
  history: TodoVerdict[];
};

/** One pass of the automatic buyer over a line, in the words of the person who reads the list. */
export type TodoVerdict = {
  at: string;
  status: string;
  reason: string | null;
  /** The buyer's reason code behind `reason` ("margin", "oos_no_ask"…). */
  code: string | null;
  detail: string | null;
  source: string;
  cheapestChf: number | null;
  lane: string | null;
  pageTotalChf: number | null;
};

/** What the StockX account says about the purchase of a unit: did it ship, is it still pending, was it cancelled. */
export type TodoStockx = {
  orderNumber: string;
  status: string | null;
  word: StockxWord;
  awb: string | null;
};

export type TodoUnit = {
  id: string;
  channel: Channel;
  channelLabel: string;
  orderRef: string;
  channelOrderId: string | null;
  lineRef: string;
  unitIndex: number;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  imageUrl: string | null;
  customerName: string | null;
  countryCode: string | null;
  express: boolean;
  orderedAt: string;
  ageDays: number;
  state: UnitState;
  stateLabel: string;
  supplier: { name: string | null; ref: string | null; tracking: string | null; eta: string | null; purchasedAt: string | null; cancelledAt: string | null; source: string | null };
  issue: TodoIssue;
  /** Sold beyond what the shelves hold, for an article we keep in stock: to order again. */
  oversold: boolean;
  /** Same article and size as the other units carrying this key (see TodoGroup). */
  groupKey: string;
  task: TodoTask | null;
  /** The word that keeps the automatic buyer off this article (excluded brand), null when it may buy it. */
  excludedWord: string | null;
  /** The StockX purchase behind this unit, when there is one. */
  stockx: TodoStockx | null;
  /** To buy or to rebuy: where else the pair was seen (a shop, GOAT), from the stored searches. Null: nothing known. */
  elsewhere: ElsewhereTag | null;
};

/** The units to buy of one article and size, as one line: "× 8". */
export type TodoGroup = {
  key: string;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  imageUrl: string | null;
  quantity: number;
  orders: number;
  express: number;
  oldestOrderedAt: string;
  /** Pairs on the shelves, already given to older orders of the same article. */
  onShelf: number;
  /** Of `quantity`, the units sold beyond the stock of an article we keep in stock. */
  oversold: number;
};

export type TodoResult = {
  at: string;
  units: TodoUnit[];
  /** Articles to buy more than once, or sold beyond the stock. */
  groups: TodoGroup[];
  counts: Record<TodoIssueKind, number> & { total: number; express: number; restock: number };
  buyer: OpsBuyerStatusDto | null;
  warnings: string[];
};

const DAY = 86_400_000;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const days = (from: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY));
const day = (d: Date) => d.toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

type UnitFacts = Pick<BookUnit, "state" | "stateAt" | "stateSource" | "orderedAt" | "supplierRef" | "supplierName" | "tracking" | "eta" | "purchasedAt" | "supplyCancelledAt">;

/** After this many working days, a pair the supplier calls delivered but nobody scanned is to be looked for. */
export const ARRIVED_UNSCANNED_AFTER_BUSINESS_DAYS = 1;

/** What the shelves say about a unit nothing was bought for: a pair serves it, or none is left. Null: not asked. */
export type ShelfWord = "SERVED" | "SHORT" | null;

/** Pure: why this open unit needs a person today, or null when it simply waits its turn. */
export function issueOf(u: UnitFacts, now: Date, shelf: ShelfWord = null): TodoIssue | null {
  const age = days(u.orderedAt, now);
  // A pair on the shelves serves it: the warehouse picks it, nothing to buy.
  if (shelf === "SERVED") return null;
  // Linked to our own stock (physical stock, a local lot, fixed-price Essentials, a manual entry): the pair is
  // ours already, nothing to buy, even where the warehouse counts no labelled pair for it.
  // One that still has not left after days, with no pair on the shelves, is not to buy but must stay visible.
  if (u.state === "IN_STOCK") {
    return shelf === "SHORT" && age >= BLOCKED_AFTER_DAYS ? { kind: "OLD", text: `Vendue sur notre stock il y a ${age} j, aucune paire trouvée en rayon.` } : null;
  }
  if (u.supplyCancelledAt && u.state === "ORDERED") return { kind: "SUPPLIER_CANCELLED", text: `Achat annulé par le fournisseur le ${day(u.supplyCancelledAt)} : on cherche un nouveau vendeur (rachat automatique, client prévenu). Sans achat lié, remboursement automatique 5 jours après le mail au client.` };
  if (u.state === "ORDERED") return { kind: "TO_BUY", text: age === 0 ? "Pas encore achetée." : `Pas encore achetée, commandée il y a ${age} j.` };
  // The supplier (its account, its mail, the parcel tracking) says delivered, no scan at the desk since: the pair is somewhere.
  if (u.state === "ARRIVED" && u.stateSource !== "SCAN" && u.stateSource !== "OPERATOR" && businessDaysBetween(u.stateAt, now) > ARRIVED_UNSCANNED_AFTER_BUSINESS_DAYS) {
    return { kind: "ARRIVED_UNSCANNED", text: `Livrée selon le fournisseur le ${day(u.stateAt)}${u.supplierName ? ` (${u.supplierName})` : ""}, jamais scannée : à chercher au dépôt.` };
  }
  if (u.state === "BOUGHT" && !u.tracking) {
    const since = u.purchasedAt ? days(u.purchasedAt, now) : age;
    if (since >= NO_TRACKING_AFTER_DAYS) return { kind: "NO_TRACKING", text: `Achetée il y a ${since} j${u.supplierName ? ` (${u.supplierName})` : ""}, toujours sans numéro de colis.` };
  }
  if ((u.state === "BOUGHT" || u.state === "IN_TRANSIT") && u.eta && u.eta.getTime() < now.getTime() - DAY) {
    return { kind: "LATE", text: `Livraison ${/^goat$/i.test(u.supplierName ?? "") ? "estimée au" : "promise le"} ${day(u.eta)}, pas arrivée.` };
  }
  // Same delay as « Commandes ouvertes »: a row it calls late must offer something to do here.
  if (u.state === "BOUGHT" || u.state === "IN_TRANSIT") {
    const since = days(u.purchasedAt ?? u.orderedAt, now);
    if (since > LATE_SUPPLY_AFTER_DAYS) return { kind: "LATE", text: `Achetée il y a ${since} j${u.supplierName ? ` (${u.supplierName})` : ""}, toujours pas arrivée.` };
  }
  if (age >= BLOCKED_AFTER_DAYS && u.state !== "PICKED" && u.state !== "PACKED") return { kind: "OLD", text: `Commande ouverte depuis ${age} j.` };
  return null;
}

const OPS_TO_BOOK: Record<OpsChannel, Channel> = { shopify: "SHOPIFY", galaxus_dd: "GALAXUS_DIRECT", galaxus_wh: "GALAXUS_WAREHOUSE" };
const digits = (s: string | null) => String(s ?? "").replace(/\D/g, "");

/** The buyer's reason codes, in the words of the person who reads the list. */
const REASON_WORDS: Record<string, string> = {
  warehouse_out_of_queue: "Commande Galaxus entrepôt hors de la file de l'acheteur : jamais tentée.",
  never_tried: "Jamais tentée par l'acheteur automatique.",
  rebuy_pending: "Achat StockX annulé : rachat en attente.",
  no_awb: "Achat StockX confirmé, aucun numéro de colis reçu.",
  eta_passed: "Livraison promise dépassée.",
  too_expensive: "Trop cher sur StockX par rapport à la vente.",
  no_sellers: "Aucun vendeur sur StockX à cette taille.",
  oos_no_ask: "Aucun vendeur sur StockX à cette taille.",
  not_stockx: "Article jamais acheté sur StockX.",
  needs_review: "À vérifier par une personne.",
  held: "Mise en attente par une personne.",
  parked: "Mise de côté par l'acheteur.",
  retry: "L'acheteur réessaie.",
};
export function reasonWords(code: string): string {
  if (REASON_WORDS[code]) return REASON_WORDS[code];
  if (code.startsWith("rebuy_")) return `Rachat après annulation : ${reasonWords(code.slice(6)).replace(/\.$/, "").toLowerCase()}.`;
  return /^[a-z0-9_]+$/.test(code) ? code.replace(/_/g, " ") : code;
}

function toTask(t: OpsTaskDto): TodoTask {
  return {
    type: t.type,
    reason: t.reason === "oos_no_ask" && isRegionRefusedDetail(t.history?.[0]?.detail) ? "StockX ne vend pas cet article en Suisse." : reasonWords(t.reason),
    code: t.reason,
    explanation: t.explanation,
    suggestedAction: t.suggestedAction,
    actions: t.actions,
    severity: t.severity,
    lineKey: t.lineKey,
    channel: t.channel,
    orderRef: t.orderRef,
    sellChf: t.numbers?.sellChf ?? null,
    bestBuyChf: t.numbers?.bestBuyChf ?? null,
    bestLane: t.numbers?.bestLane ?? null,
    gapPct: t.numbers?.gapPct ?? null,
    stockxOrderNumber: t.stockxOrderNumber,
    lastVerdictAt: t.history?.[0]?.at ?? null,
    history: (t.history ?? []).slice(0, 12).map((h) => ({ at: h.at, status: h.status, reason: h.reason ? reasonWords(h.reason) : null, code: h.reason ?? null, detail: h.detail, source: h.source, cheapestChf: h.cheapestChf, lane: h.chosenLane, pageTotalChf: h.pageTotalChf })),
  };
}

const isStockxRef = (ref: string | null | undefined): ref is string => /^\d{2}-[A-Z0-9]{4,20}$/i.test(String(ref ?? "").trim());

/**
 * The StockX account's word on the purchases behind these units (the three link tables, by order number).
 * Read-only; a failure leaves every unit without it.
 */
export async function loadStockxStatus(db: BookDb, refs: string[]): Promise<Map<string, TodoStockx>> {
  const out = new Map<string, TodoStockx>();
  const wanted = [...new Set(refs.filter(isStockxRef).map((r) => r.trim().toUpperCase()))];
  if (wanted.length === 0) return out;
  const put = (num: string | null, status: string | null, awb: string | null) => {
    const key = String(num ?? "").trim().toUpperCase();
    if (!key || out.has(key)) return;
    out.set(key, { orderNumber: key, status, word: wordFor(status), awb });
  };
  const [shopify, galaxus, decathlon] = await Promise.all([
    db.orderMatch.findMany({ where: { stockxOrderNumber: { in: wanted, mode: "insensitive" } }, select: { stockxOrderNumber: true, stockxStatus: true, stockxAwb: true } }),
    db.galaxusStockxMatch.findMany({ where: { stockxOrderNumber: { in: wanted, mode: "insensitive" } }, select: { stockxOrderNumber: true, stockxStatus: true, stockxAwb: true } }),
    db.decathlonStockxMatch.findMany({ where: { stockxOrderNumber: { in: wanted, mode: "insensitive" } }, select: { stockxOrderNumber: true, stockxStatus: true, stockxAwb: true } }),
  ]);
  for (const r of [...shopify, ...galaxus, ...decathlon]) put(r.stockxOrderNumber, r.stockxStatus, r.stockxAwb);
  return out;
}

/** The buyer's tasks, keyed the way the book names units: by line (Shopify) and by line and unit (Galaxus). */
export function indexTasks(tasks: OpsTaskDto[]): { byUnit: Map<string, TodoTask>; byLine: Map<string, TodoTask> } {
  const byUnit = new Map<string, TodoTask>();
  const byLine = new Map<string, TodoTask>();
  for (const t of [...tasks].sort((a, b) => a.rank - b.rank)) {
    const channel = OPS_TO_BOOK[t.channel];
    if (!channel) continue;
    const task = toTask(t);
    const lineId = channel === "SHOPIFY" ? digits(t.lineId) : String(t.lineId ?? "");
    // A line's task never speaks for the other lines of its order (Alo Yoga verdict shown on the Ugg of 211105460).
    const lineKeys = lineId ? [`${channel}:${lineId}`] : [`${channel}:order:${t.orderRef}`];
    for (const k of lineKeys) if (!byLine.has(k)) byLine.set(k, task);
    if (lineId && channel !== "SHOPIFY") {
      const k = `${channel}:${lineId}:${t.unitIndex}`;
      if (!byUnit.has(k)) byUnit.set(k, task);
    }
  }
  return { byUnit, byLine };
}

export function taskFor(u: Pick<BookUnit, "channel" | "lineRef" | "unitIndex" | "orderRef">, idx: ReturnType<typeof indexTasks>): TodoTask | null {
  const lineId = u.channel === "SHOPIFY" ? digits(u.lineRef) : u.lineRef;
  return idx.byUnit.get(`${u.channel}:${lineId}:${u.unitIndex}`) ?? idx.byLine.get(`${u.channel}:${lineId}`) ?? idx.byLine.get(`${u.channel}:order:${u.orderRef}`) ?? null;
}

const SEVERITY_RANK: Record<OpsSeverity, number> = { urgent: 0, normal: 1, low: 2 };

/** NER ships its own Galaxus lines (NER_…): not ours to buy or track. Every other line is, depositors' stock included. */
export function isOurSupply(u: Pick<BookUnit, "channel" | "sku">): boolean {
  return !(/^GALAXUS/.test(String(u.channel)) && /^NER_/i.test(String(u.sku ?? "").trim()));
}

export type Described = { unit: BookUnit; issue: TodoIssue; oversold: boolean; groupKey: string };

/**
 * Pure: the open units that need a person, once the shelves have been counted. A unit with nothing bought is
 * to buy only when no pair on the shelves can be given to it (oldest order first, one pair per unit). A unit
 * linked to our own stock takes a pair when there is one, and is never to buy. `shelf` null: the warehouse is
 * not read here, units are judged on their purchase alone.
 */
export function describeUnits(open: BookUnit[], shelf: Shelf | null, now: Date): { rows: Described[]; allocation: Allocation | null } {
  const ours = open.filter(isOurSupply);
  const allocation = shelf ? allocateShelf(ours, shelf) : null;
  const rows: Described[] = [];
  for (const u of ours) {
    const word: ShelfWord = !allocation ? null : allocation.served.has(u.id) ? "SERVED" : allocation.short.has(u.id) ? "SHORT" : null;
    const issue = issueOf(u, now, word);
    if (!issue) continue;
    const key = gtinCodeKey(u.gtin);
    const stocked = Boolean(key && shelf?.known.has(key));
    rows.push({ unit: u, issue, oversold: word === "SHORT" && stocked, groupKey: productKey(u) });
  }
  return { rows, allocation };
}

/** Pure: the units to buy, one line per article and size. Kept: bought more than once, or sold beyond the stock. */
export function groupToBuy(rows: Described[], allocation: Allocation | null): TodoGroup[] {
  const groups = new Map<string, TodoGroup & { refs: Set<string> }>();
  for (const { unit: u, issue, oversold, groupKey } of rows) {
    if (issue.kind !== "TO_BUY") continue;
    let g = groups.get(groupKey);
    if (!g) {
      const key = gtinCodeKey(u.gtin);
      g = { key: groupKey, productName: u.productName, sizeLabel: u.sizeLabel, gtin: u.gtin, imageUrl: u.imageUrl, quantity: 0, orders: 0, express: 0, oldestOrderedAt: u.orderedAt.toISOString(), onShelf: (key && allocation?.products.get(key)?.served) || 0, oversold: 0, refs: new Set() };
      groups.set(groupKey, g);
    }
    g.quantity += 1;
    g.refs.add(`${u.channel}:${u.orderRef}`);
    if (u.express) g.express += 1;
    if (oversold) g.oversold += 1;
    if (!g.imageUrl && u.imageUrl) g.imageUrl = u.imageUrl;
    if (u.orderedAt.toISOString() < g.oldestOrderedAt) g.oldestOrderedAt = u.orderedAt.toISOString();
  }
  return [...groups.values()]
    .filter((g) => g.quantity > 1 || g.oversold > 0)
    .map(({ refs, ...g }) => ({ ...g, orders: refs.size }))
    .sort((a, b) => b.oversold - a.oversold || b.quantity - a.quantity || a.oldestOrderedAt.localeCompare(b.oldestOrderedAt));
}

/** The articles sold beyond the stock right now (no buyer verdicts read): what the restock notice is made of. */
export async function findRestock(db: BookDb, now: Date = new Date()): Promise<TodoGroup[]> {
  const open = await listOpenUnits(db);
  const shelf = await loadShelf(db, open.filter(isOurSupply));
  const { rows, allocation } = describeUnits(open, shelf, now);
  return groupToBuy(rows, allocation).filter((g) => g.oversold > 0);
}

/** `elsewhere` false: no tag read (the background fill reads the list to know what to search). */
export async function buildTodo(db: BookDb, now: Date = new Date(), opts: { elsewhere?: boolean } = {}): Promise<TodoResult> {
  const warnings: string[] = [];
  let idx = indexTasks([]);
  let buyer: OpsBuyerStatusDto | null = null;
  // The buyer's verdicts and the open units + shelf do not depend on each other: read side by side.
  const [opsRead, { open, shelf }] = await Promise.all([
    buildOpsTasks({ now: now.getTime() }).then(
      (ops) => ({ ops, error: null as unknown }),
      (error: unknown) => ({ ops: null, error })
    ),
    (async () => {
      const open = await listOpenUnits(db);
      return { open, shelf: await loadShelf(db, open.filter(isOurSupply)) };
    })(),
  ]);
  if (opsRead.ops) {
    idx = indexTasks(opsRead.ops.tasks);
    buyer = opsRead.ops.buyer;
    warnings.push(...opsRead.ops.warnings);
  } else {
    const err = opsRead.error;
    warnings.push(`Les verdicts de l'acheteur automatique ne sont pas lisibles pour le moment : ${err instanceof Error ? err.message : String(err)}`);
  }

  const { rows, allocation } = describeUnits(open, shelf, now);
  const units: TodoUnit[] = [];
  for (const { unit: u, issue, oversold, groupKey } of rows) {
    units.push({
      id: u.id,
      channel: u.channel as Channel,
      channelLabel: CHANNEL_LABEL[u.channel as Channel] ?? u.channel,
      orderRef: u.orderRef,
      channelOrderId: u.channelOrderId,
      lineRef: u.lineRef,
      unitIndex: u.unitIndex,
      productName: u.productName,
      sizeLabel: u.sizeLabel,
      gtin: u.gtin,
      sku: u.sku,
      imageUrl: u.imageUrl,
      customerName: u.customerName,
      countryCode: u.countryCode,
      express: u.express,
      orderedAt: u.orderedAt.toISOString(),
      ageDays: days(u.orderedAt, now),
      state: u.state as UnitState,
      stateLabel: STATE_LABEL[u.state as UnitState] ?? u.state,
      supplier: { name: u.supplierName, ref: u.supplierRef, tracking: u.tracking, eta: iso(u.eta), purchasedAt: iso(u.purchasedAt), cancelledAt: iso(u.supplyCancelledAt), source: u.supplySource },
      issue,
      oversold,
      groupKey,
      task: taskFor(u, idx),
      excludedWord: isStockxAutoBuyExcluded({ title: u.productName, sku: u.sku }).keyword ?? null,
      stockx: null,
      elsewhere: null,
    });
  }
  // Where else the pairs to buy were seen: stored searches only, a short read, no tag when it fails. Read beside the StockX word.
  const wanted = opts.elsewhere === false ? [] : units.filter((u) => u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED");
  const tagsRead = loadElsewhereTags(db, wanted.map((u) => ({ id: u.id, gtin: u.gtin, sku: u.sku, productName: u.productName, sizeLabel: u.sizeLabel, saleChf: u.task?.sellChf ?? null, express: u.express })), { now }).catch(() => new Map<string, ElsewhereTag>());
  // What the StockX account says about each purchase: shipped, pending, cancelled.
  try {
    const stockx = await loadStockxStatus(db, units.map((u) => (u.supplier.name === "STOCKX" ? u.supplier.ref : u.task?.stockxOrderNumber) ?? ""));
    for (const u of units) {
      const ref = String((u.supplier.name === "STOCKX" ? u.supplier.ref : null) ?? u.task?.stockxOrderNumber ?? "").trim().toUpperCase();
      u.stockx = (ref && stockx.get(ref)) || null;
    }
  } catch (err) {
    warnings.push(`Le statut StockX des achats n'est pas lisible pour le moment : ${err instanceof Error ? err.message : String(err)}`);
  }
  const tags = await tagsRead;
  for (const u of wanted) u.elsewhere = tags.get(u.id) ?? null;
  // Express first, then the buyer's urgent ones, then the oldest orders.
  units.sort((a, b) => Number(b.express) - Number(a.express) || SEVERITY_RANK[a.task?.severity ?? "low"] - SEVERITY_RANK[b.task?.severity ?? "low"] || a.orderedAt.localeCompare(b.orderedAt));
  const counts = { TO_BUY: 0, SUPPLIER_CANCELLED: 0, NO_TRACKING: 0, LATE: 0, ARRIVED_UNSCANNED: 0, OLD: 0, total: units.length, express: 0, restock: 0 };
  for (const u of units) {
    counts[u.issue.kind] += 1;
    if (u.express) counts.express += 1;
    if (u.oversold) counts.restock += 1;
  }
  return { at: now.toISOString(), units, groups: groupToBuy(rows, allocation), counts, buyer, warnings };
}
