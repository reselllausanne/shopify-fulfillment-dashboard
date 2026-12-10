import type { OpsAction, OpsChannel, OpsSeverity, OpsTaskType } from "@/lib/ops/lineTaskState";
import { buildOpsTasks, type OpsBuyerStatusDto, type OpsTaskDto } from "@/lib/ops/opsTasks";
import { BLOCKED_AFTER_DAYS, NO_TRACKING_AFTER_DAYS } from "@/lib/warehouse/shipping";
import { listOpenUnits, type BookDb, type BookUnit } from "./book";
import { CHANNEL_LABEL, STATE_LABEL, type Channel, type UnitState } from "./types";

/**
 * What a person has to do today about the orders: the pairs nobody has bought, the purchases that fell through,
 * the parcels that never got a number, the deliveries that are late, the orders open for too long. Each with
 * what the automatic buyer tried and why it stopped, when it did.
 */

export type TodoIssueKind = "TO_BUY" | "SUPPLIER_CANCELLED" | "NO_TRACKING" | "LATE" | "OLD";
export type TodoIssue = { kind: TodoIssueKind; text: string };

export type TodoTask = {
  type: OpsTaskType;
  reason: string;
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
  task: TodoTask | null;
};

export type TodoResult = {
  at: string;
  units: TodoUnit[];
  counts: Record<TodoIssueKind, number> & { total: number; express: number };
  buyer: OpsBuyerStatusDto | null;
  warnings: string[];
};

const DAY = 86_400_000;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const days = (from: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY));
const day = (d: Date) => d.toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

type UnitFacts = Pick<BookUnit, "state" | "orderedAt" | "supplierRef" | "supplierName" | "tracking" | "eta" | "purchasedAt" | "supplyCancelledAt">;

/** Pure: why this open unit needs a person today, or null when it simply waits its turn. */
export function issueOf(u: UnitFacts, now: Date): TodoIssue | null {
  const age = days(u.orderedAt, now);
  if (u.supplyCancelledAt && u.state === "ORDERED") return { kind: "SUPPLIER_CANCELLED", text: `Achat annulé par le fournisseur le ${day(u.supplyCancelledAt)} : on cherche un nouveau vendeur (rachat automatique, client prévenu).` };
  if (u.state === "ORDERED") return { kind: "TO_BUY", text: age === 0 ? "Pas encore achetée." : `Pas encore achetée, commandée il y a ${age} j.` };
  if (u.state === "BOUGHT" && !u.tracking) {
    const since = u.purchasedAt ? days(u.purchasedAt, now) : age;
    if (since >= NO_TRACKING_AFTER_DAYS) return { kind: "NO_TRACKING", text: `Achetée il y a ${since} j${u.supplierName ? ` (${u.supplierName})` : ""}, toujours sans numéro de colis.` };
  }
  if ((u.state === "BOUGHT" || u.state === "IN_TRANSIT") && u.eta && u.eta.getTime() < now.getTime() - DAY) {
    return { kind: "LATE", text: `Livraison promise le ${day(u.eta)}, pas arrivée.` };
  }
  if (age >= BLOCKED_AFTER_DAYS && u.state !== "IN_STOCK" && u.state !== "PICKED" && u.state !== "PACKED") return { kind: "OLD", text: `Commande ouverte depuis ${age} j.` };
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
    reason: reasonWords(t.reason),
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
  };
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
    const lineKeys = lineId ? [`${channel}:${lineId}`] : [];
    lineKeys.push(`${channel}:order:${t.orderRef}`);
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

/** Galaxus lines a partner supplier ships itself (NER_…, REI_…) are not ours to buy or track; StockX lines (STX_…) are. */
export function isOurSupply(u: Pick<BookUnit, "channel" | "sku">): boolean {
  if (u.channel !== "GALAXUS") return true;
  const sku = String(u.sku ?? "").trim();
  return !sku || /^STX_/i.test(sku);
}

export async function buildTodo(db: BookDb, now: Date = new Date()): Promise<TodoResult> {
  const warnings: string[] = [];
  const open = await listOpenUnits(db);
  let idx = indexTasks([]);
  let buyer: OpsBuyerStatusDto | null = null;
  try {
    const ops = await buildOpsTasks({ now: now.getTime() });
    idx = indexTasks(ops.tasks);
    buyer = ops.buyer;
    warnings.push(...ops.warnings);
  } catch (err) {
    warnings.push(`Les verdicts de l'acheteur automatique ne sont pas lisibles pour le moment : ${err instanceof Error ? err.message : String(err)}`);
  }

  const units: TodoUnit[] = [];
  for (const u of open) {
    if (!isOurSupply(u)) continue;
    const issue = issueOf(u, now);
    if (!issue) continue;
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
      task: taskFor(u, idx),
    });
  }
  // Express first, then the buyer's urgent ones, then the oldest orders.
  units.sort((a, b) => Number(b.express) - Number(a.express) || SEVERITY_RANK[a.task?.severity ?? "low"] - SEVERITY_RANK[b.task?.severity ?? "low"] || a.orderedAt.localeCompare(b.orderedAt));
  const counts = { TO_BUY: 0, SUPPLIER_CANCELLED: 0, NO_TRACKING: 0, LATE: 0, OLD: 0, total: units.length, express: 0 };
  for (const u of units) {
    counts[u.issue.kind] += 1;
    if (u.express) counts.express += 1;
  }
  return { at: now.toISOString(), units, counts, buyer, warnings };
}
