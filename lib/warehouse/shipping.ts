import { Prisma } from "@prisma/client";
import { boardVersion, cachedBoard, invalidateShippingBoard } from "./boardCache";
import { classifyScan } from "./codes";
import { isSalesLinkEnabled } from "./config";
import type { WarehouseConn, WarehouseDb } from "./db";
import { DEPOSIT_NO_AGREEMENT } from "./depositSale";
import { conflict, invalid, notFound } from "./errors";
import { assertWritesEnabled } from "./operations";
import { recordOpenLines } from "./saleLines";
import {
  bestSaleCandidate,
  getUnitSaleContext,
  listActiveAllocations,
  listSaleCandidates,
  orderSaleCandidates,
  pairsInterchangeable,
  releaseReservation,
  reserveUnitForLine,
  swapReservationForLine,
  type SaleAllocationView,
  type SaleCandidate,
} from "./sales";
import { gtinKey } from "./shopStock";
import type { ActorContext } from "./types";
import { getUnitSummary, resolveScan } from "./units";

/**
 * Everything that still has to be shipped, and where each pair is.
 *
 * The warehouse does not read orders. A *source* (given by the application, see setShippingSource) lists the
 * lines still to ship with what is known about the purchase made for each unit. The warehouse adds the one
 * thing it knows: which labelled pair on a shelf can serve a unit, and which pair is already reserved.
 *
 * One unit = one row = one next gesture:
 *   PICK                a labelled pair is on a shelf for it (reserved or free)
 *   ARRIVED             the pair bought for this order is here: label it and send it
 *   ON_THE_WAY          bought, not here yet
 *   TO_BUY              nothing bought, nothing on the shelves
 *   SUPPLIER_CANCELLED  the purchase fell through, nothing on the shelves
 *   OTHER_STOCK         served by another supplier, or by a stock that carries no label of ours
 *
 * Nothing here ships anything or talks to a channel. The only write is a reservation, which can be undone.
 */

export type SupplyStage = "IN_STOCK" | "ARRIVED" | "BOUGHT" | "NOT_BOUGHT" | "SUPPLIER_CANCELLED" | "OTHER_SUPPLIER";

/** What is known about the purchase for one unit still to ship. */
export type UnitSupply = {
  stage: SupplyStage;
  tracking: string | null;
  supplierRef: string | null;
  eta: string | null;
  supplierName?: string;
  /** Position of the unit in its line (0-based); its position in the list when absent. */
  index?: number;
  /** When the purchase was made, when known. */
  purchasedAt?: string | null;
  /** The unit's state in the source's own words (the order book's: PICKED, PACKED…), when it has one. */
  state?: string | null;
};

export type ShippingLineInput = {
  /** Opaque code of where the order comes from, and the words a person reads. */
  channel: string;
  channelLabel: string;
  orderRef: string;
  orderKey: string | null;
  /** The channel's own order number when it differs from orderRef (what its portal searches by). */
  channelOrderId?: string | null;
  lineRef: string;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  /** The model's style code from the catalogue (« U1906980 »), so the line can be found by it; null when unknown. */
  styleCode?: string | null;
  imageUrl: string | null;
  customerName: string | null;
  countryCode: string | null;
  express: boolean;
  orderDate: string;
  /** Page of the application where the parcel label of this line is made. */
  labelScreen: string;
  /** Units ordered on the line, sent or not; the list below holds only those still to ship. */
  lineQuantity?: number;
  /** One entry per unit still to ship. */
  units: UnitSupply[];
};

export type ShippingSnapshot = { lines: ShippingLineInput[]; warnings: string[]; at: string };

/** A unit a code names in the source's own registry, open or already gone. */
export type CodeHit = {
  kind: "ORDER" | "SUPPLIER" | "TRACKING" | "OUT_TRACKING" | "GTIN";
  channel: string;
  lineRef: string;
  unitIndex: number;
  orderRef: string;
  state: string;
  /** The state in words. */
  stateLabel: string;
  open: boolean;
};

/** One order line found by a free search, with the state of each of its units. */
export type SearchHit = {
  channel: string;
  channelLabel: string;
  orderRef: string;
  channelOrderId: string | null;
  lineRef: string;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  customerName: string | null;
  orderDate: string;
  units: { unitIndex: number; state: string; stateLabel: string; open: boolean }[];
  /** Units still to ship. */
  open: number;
};

export type ShippingSource = {
  list(opts?: { fresh?: boolean }): Promise<ShippingSnapshot>;
  /** Every written form of a parcel number (carriers print longer codes than they store). */
  trackingKeys(code: string): string[];
  /** What a code names among every unit the source knows, open or not; absent when it keeps no registry. */
  findByCode?(code: string): Promise<CodeHit[]>;
  /** Free search (order, purchase, parcel, barcode, SKU, start of a name, customer), open or not. */
  search?(query: string): Promise<SearchHit[]>;
};

/** Free search for the cases where the order number is unknown; empty when the source keeps no registry. */
export async function searchShipping(query: string): Promise<{ hits: SearchHit[] }> {
  const q = String(query ?? "").trim();
  if (!source?.search || q.length < 2) return { hits: [] };
  return { hits: await source.search(q) };
}

let source: ShippingSource | null = null;
export function setShippingSource(next: ShippingSource | null): void {
  if (next !== source) invalidateShippingBoard();
  source = next;
}

export type ShippingStep = "PICK" | "ARRIVED" | "ON_THE_WAY" | "TO_BUY" | "SUPPLIER_CANCELLED" | "OTHER_STOCK";

export const SHIPPING_STEPS: ShippingStep[] = ["PICK", "ARRIVED", "ON_THE_WAY", "TO_BUY", "SUPPLIER_CANCELLED", "OTHER_STOCK"];

export type ShippingPair = {
  unitId: string;
  shortRef: string;
  locationCode: string | null;
  locationShortCode: string | null;
  ownerName: string | null;
  /** Set when this pair is reserved for this very line. */
  allocationId: string | null;
  /** The photo on the pair's own record, shown when the channel gave none. */
  imageUrl: string | null;
  /** Place of the pair's location on the walk through the racks; null when it has no location. */
  walkSequence?: number | null;
  /** A piece of a box of identical pieces (« Boîtes »): picked by scanning the box label or the article barcode. */
  caseCode?: string | null;
};

export type ShippingRow = Omit<ShippingLineInput, "units"> & {
  key: string;
  unitNo: number;
  unitCount: number;
  step: ShippingStep;
  pair: ShippingPair | null;
  tracking: string | null;
  supplierRef: string | null;
  eta: string | null;
  /** The promised delivery of the purchase has passed and the pair is not here. */
  late: boolean;
  ageDays: number;
  purchasedAt: string | null;
  /** The unit's state in the order book (PICKED once taken from the shelf, PACKED once in a parcel); null without a book. */
  bookState?: string | null;
  /** Why this unit needs a person today, in words; null when it simply waits its turn. */
  blocked: string | null;
  note: string | null;
};

export type ShippingBoard =
  | {
      available: true;
      at: string;
      /** Fingerprint of the board: a screen sends it back to learn whether anything changed. */
      version?: string;
      rows: ShippingRow[];
      counts: Record<ShippingStep, number>;
      /** Units that need a person today (see whyBlocked). */
      blocked: number;
      channels: { code: string; label: string; count: number }[];
      countries: string[];
      warnings: string[];
      /** False: pairs can be seen but not reserved on this installation. */
      reservationsEnabled: boolean;
    }
  | { available: false; reason: string };

const DAY = 86_400_000;
/** An order still open after this many days is not waiting any more: someone has to look at it. */
export const BLOCKED_AFTER_DAYS = 21;
/** A purchase with no parcel number after this many days is not on its way. */
export const NO_TRACKING_AFTER_DAYS = 14;

/** Pure: why a unit needs a person today, or null. The daily list of stuck units is made of these. */
export function whyBlocked(r: { step: ShippingStep; ageDays: number; late: boolean; purchasedAt: string | null; tracking: string | null }, now: number = Date.now()): string | null {
  if (r.late) return "Livraison promise dépassée, paire pas arrivée.";
  if (r.step === "ON_THE_WAY" && !r.tracking && r.purchasedAt) {
    const days = Math.floor((now - Date.parse(r.purchasedAt)) / DAY);
    if (days > NO_TRACKING_AFTER_DAYS) return `Achat sans numéro de suivi depuis ${days} jours.`;
  }
  if (r.step !== "PICK" && r.step !== "ARRIVED" && r.ageDays > BLOCKED_AFTER_DAYS) return `Commande ouverte depuis ${r.ageDays} jours.`;
  return null;
}

/**
 * A pair that may serve an order on its own: nothing blocks it and the shared rule says it is sellable (pairChoice).
 * A depositor pair needs no per-pair sale right; it needs an active partner, an ACTIVE agreement and a price (these
 * facts come with the candidate: listSaleCandidates reads them, in the same query as the pair).
 */
const notSellableWords = (c: SaleCandidate): string =>
  c.ownerKind === "PARTNER"
    ? [!c.partnerActive && "déposant désactivé", !c.agreementActive && DEPOSIT_NO_AGREEMENT, !(c.validatedPrice != null && c.validatedPrice > 0) && "pas de prix saisi par le déposant"].filter(Boolean).join(", ") || "paire non vendable"
    : "propriétaire à confirmer";

/** Why a pair does not serve an order on its own, or null when it is free to sell. */
export function notFreeToSellReason(c: SaleCandidate): string | null {
  if (c.blockers.length) return c.blockers.join(", ");
  return c.sellable ? null : notSellableWords(c);
}

export const isFreeToSell = (c: SaleCandidate): boolean => notFreeToSellReason(c) === null;

/**
 * Suppliers whose stock stands in our own building (NER): their lines are packed here like an arrived pair,
 * listed « à emballer », with no supplier note and no « paire dans tes mains ? » question.
 */
export const SAME_BUILDING_SUPPLIERS: ReadonlySet<string> = new Set(["NER"]);

/** The 3-letter depositor key a channel SKU starts with (NER_195… → NER), or "" for none. */
export const skuDepositorKey = (sku: string | null | undefined): string => {
  const m = /^([A-Z]{3})_/i.exec(String(sku ?? "").trim());
  return m ? m[1].toUpperCase() : "";
};

/** The depositor sold its own offer (line SKU NER_…) and this is its pair: it goes, sale right or not. */
export const isDepositorOwnSale = (sku: string | null | undefined, c: SaleCandidate): boolean =>
  c.ownerKind === "PARTNER" && !c.blockers.length && Boolean(c.ownerPartnerKey) && skuDepositorKey(sku) === String(c.ownerPartnerKey).toUpperCase();

/**
 * Kept for the callers that still ask for it (the wall screen): a candidate now carries the depositor facts itself
 * (partnerActive, agreementActive, validatedPrice, sellable), so nothing is read here any more.
 */
export type ShippingCandidate = SaleCandidate;
export async function withDepositSaleFacts(_conn: WarehouseConn, candidates: SaleCandidate[]): Promise<ShippingCandidate[]> {
  return candidates;
}

const pairFromCandidate = (c: SaleCandidate): ShippingPair => ({
  unitId: c.unitId,
  shortRef: c.shortRef,
  locationCode: c.locationCode,
  locationShortCode: c.locationShortCode,
  ownerName: c.ownerKind === "PARTNER" ? c.ownerName : null,
  allocationId: null,
  imageUrl: c.itemImageUrl ?? null,
  walkSequence: c.locationWalkSequence ?? null,
  caseCode: c.caseCode ?? null,
});

const pairFromAllocation = (a: SaleAllocationView): ShippingPair => ({
  unitId: a.unitId,
  shortRef: a.shortRef,
  locationCode: a.locationCode,
  locationShortCode: a.locationShortCode,
  ownerName: a.ownerKind === "PARTNER" ? a.ownerName : null,
  allocationId: a.id,
  imageUrl: a.itemImageUrl ?? null,
  walkSequence: a.locationWalkSequence ?? null,
  caseCode: a.caseCode ?? null,
});

/** Express first, then the oldest order: the order in which pairs are given and rows are shown. */
const byUrgency = (a: ShippingLineInput, b: ShippingLineInput) =>
  Number(b.express) - Number(a.express) || a.orderDate.localeCompare(b.orderDate) || a.lineRef.localeCompare(b.lineRef);

/**
 * Pure: give each unit still to ship its next step. A pair is promised to one unit only; the pair bought for
 * an order is never replaced by a shelf pair behind the operator's back (it is only mentioned).
 */
export function buildShippingRows(
  lines: ShippingLineInput[],
  candidates: SaleCandidate[],
  allocations: SaleAllocationView[],
  now: number = Date.now()
): ShippingRow[] {
  const free = new Map<string, SaleCandidate[]>();
  const kept = new Map<string, number>();
  for (const c of candidates) {
    const key = gtinKey(c.gtin);
    if (isFreeToSell(c)) free.set(key, [...(free.get(key) ?? []), c]);
    else if (c.blockers.length === 0) kept.set(key, (kept.get(key) ?? 0) + 1);
  }
  // A depositor's own pairs here, by depositor and barcode: a line the depositor sold itself (NER_… on Galaxus)
  // whose pair it left with us is ours to ship, sale right or not (the depositor made the sale).
  const depositorShelf = new Map<string, SaleCandidate[]>();
  for (const c of candidates) {
    if (c.ownerKind !== "PARTNER" || !c.ownerPartnerKey || c.blockers.length) continue;
    const key = `${c.ownerPartnerKey.toUpperCase()}:${gtinKey(c.gtin)}`;
    depositorShelf.set(key, [...(depositorShelf.get(key) ?? []), c]);
  }
  const takeDepositorPair = (supplier: string | undefined, sku: string | null, gtin: string): SaleCandidate | null => {
    const who = String(supplier ?? "").trim().toUpperCase();
    if (!who || skuDepositorKey(sku) !== who || !gtin) return null;
    const pair = depositorShelf.get(`${who}:${gtin}`)?.shift() ?? null;
    if (pair) {
      const list = free.get(gtin);
      if (list) free.set(gtin, list.filter((c) => c.unitId !== pair.unitId));
    }
    return pair;
  };
  const reserved = new Map<string, SaleAllocationView[]>();
  for (const a of allocations) {
    if (a.status !== "ACTIVE") continue;
    const key = `${a.channel}:${a.lineRef ?? ""}`;
    reserved.set(key, [...(reserved.get(key) ?? []), a]);
  }

  const rows: ShippingRow[] = [];
  for (const line of [...lines].sort(byUrgency)) {
    const { units, ...head } = line;
    const mine = [...(reserved.get(`${line.channel}:${line.lineRef}`) ?? [])];
    const key = line.gtin ? gtinKey(line.gtin) : "";
    const shelf = free.get(key) ?? [];
    const age = Math.max(0, Math.floor((now - Date.parse(line.orderDate)) / DAY));
    // The reserved pairs go first to the units already taken from the shelf (picked, packed), then in order.
    const held = new Map<number, SaleAllocationView>();
    const taken = (u: UnitSupply) => u.state === "PICKED" || u.state === "PACKED";
    units.forEach((u, i) => {
      if (taken(u) && mine.length) held.set(i, mine.shift()!);
    });
    units.forEach((_, i) => {
      if (!held.has(i) && mine.length) held.set(i, mine.shift()!);
    });
    units.forEach((unit, i) => {
      let step: ShippingStep;
      let pair: ShippingPair | null = null;
      let note: string | null = null;
      let depositorPair: SaleCandidate | null = null;
      const allocation = held.get(i);
      if (allocation) {
        step = "PICK";
        pair = pairFromAllocation(allocation);
      } else if (unit.stage === "OTHER_SUPPLIER" && (depositorPair = takeDepositorPair(unit.supplierName, line.sku, key))) {
        // The depositor sold its own offer and its pair is on our shelf: it cannot send it, we do.
        step = "PICK";
        pair = pairFromCandidate(depositorPair);
        note = `Paire de ${unit.supplierName} déposée chez nous : à expédier d'ici.`;
      } else if (unit.stage === "OTHER_SUPPLIER" && SAME_BUILDING_SUPPLIERS.has(String(unit.supplierName ?? "").trim().toUpperCase())) {
        // Its stock stands in our building and we pack it (owner, 2026-12-18): here, like an arrived pair, no note.
        step = "ARRIVED";
      } else if (unit.stage === "OTHER_SUPPLIER") {
        // Someone else may be sending it: offering a shelf pair here could ship the order twice.
        step = "OTHER_STOCK";
        note = `Fournisseur ${unit.supplierName ?? "externe"}.${shelf.length ? " Une paire identique est en rayon." : ""}`;
      } else if (unit.stage === "ARRIVED" || unit.stage === "BOUGHT") {
        step = unit.stage === "ARRIVED" ? "ARRIVED" : "ON_THE_WAY";
        if (step === "ON_THE_WAY" && shelf.length) note = "Une paire identique est en rayon.";
      } else {
        const next = shelf.shift();
        if (next) {
          step = "PICK";
          pair = pairFromCandidate(next);
          if (unit.stage === "NOT_BOUGHT") note = "En rayon : rien à acheter.";
          if (unit.stage === "SUPPLIER_CANCELLED") note = "Achat annulé, mais la paire est en rayon.";
        } else {
          step = unit.stage === "NOT_BOUGHT" ? "TO_BUY" : unit.stage === "SUPPLIER_CANCELLED" ? "SUPPLIER_CANCELLED" : "OTHER_STOCK";
          if (key && kept.get(key)) note = "Une paire de déposant correspond mais n'est pas vendable : accord de dépôt, prix ou partenaire à vérifier.";
        }
      }
      const eta = unit.eta && !Number.isNaN(Date.parse(unit.eta)) ? unit.eta : null;
      const purchasedAt = unit.purchasedAt && !Number.isNaN(Date.parse(unit.purchasedAt)) ? unit.purchasedAt : null;
      const index = unit.index ?? i;
      const late = step === "ON_THE_WAY" && eta !== null && Date.parse(eta) < now - DAY;
      rows.push({
        ...head,
        imageUrl: head.imageUrl ?? pair?.imageUrl ?? null,
        key: `${line.channel}:${line.lineRef}:${index}`,
        unitNo: index + 1,
        unitCount: Math.max(line.lineQuantity ?? 0, units.length, index + 1),
        step,
        pair,
        tracking: unit.tracking,
        supplierRef: unit.supplierRef,
        eta,
        late,
        ageDays: age,
        purchasedAt,
        bookState: unit.state ?? null,
        blocked: whyBlocked({ step, ageDays: age, late, purchasedAt, tracking: unit.tracking }, now),
        note,
      });
    });
  }
  return rows;
}

function summarize(rows: ShippingRow[]) {
  const counts = Object.fromEntries(SHIPPING_STEPS.map((s) => [s, 0])) as Record<ShippingStep, number>;
  const channels = new Map<string, { code: string; label: string; count: number }>();
  const countries = new Set<string>();
  let blocked = 0;
  for (const r of rows) {
    counts[r.step] += 1;
    if (r.blocked) blocked += 1;
    const c = channels.get(r.channel) ?? { code: r.channel, label: r.channelLabel, count: 0 };
    c.count += 1;
    channels.set(r.channel, c);
    if (r.countryCode) countries.add(r.countryCode.toUpperCase());
  }
  return { counts, blocked, channels: [...channels.values()].sort((a, b) => a.label.localeCompare(b.label)), countries: [...countries].sort() };
}

async function buildShippingBoard(conn: WarehouseConn, src: ShippingSource, fresh: boolean): Promise<ShippingBoard> {
  let snapshot: ShippingSnapshot;
  try {
    snapshot = await src.list({ fresh });
  } catch {
    return { available: false, reason: "La liste des commandes est illisible pour le moment." };
  }
  const gtins = [...new Set(snapshot.lines.map((l) => l.gtin).filter((g): g is string => Boolean(g)))];
  const [candidates, allocations] = await Promise.all([
    listSaleCandidates(conn, gtins, { allowStorageOnly: true }),
    listActiveAllocations(conn),
  ]);
  const rows = buildShippingRows(snapshot.lines, candidates, allocations);
  const body = { rows, ...summarize(rows), warnings: snapshot.warnings, reservationsEnabled: isSalesLinkEnabled() };
  return { available: true, at: snapshot.at, version: boardVersion(body), ...body };
}

/**
 * The board. `shared` (the screens' routes): built at most once every few seconds for every station together (see
 * boardCache), since 3000 open lines read by several stations every minute and on every scan would otherwise be
 * rebuilt each time; any warehouse gesture or order-book write rebuilds it. Without `shared`: built now.
 */
export async function getShippingBoard(conn: WarehouseConn, opts: { fresh?: boolean; shared?: boolean } = {}): Promise<ShippingBoard> {
  const src = source;
  if (!src) return { available: false, reason: "La liste des commandes n'est pas branchée sur cette installation." };
  if (!opts.shared) return buildShippingBoard(conn, src, Boolean(opts.fresh));
  return cachedBoard((fresh) => buildShippingBoard(conn, src, fresh), { fresh: opts.fresh });
}

/** A screen that already shows version `since` gets « unchanged » instead of the whole list again. */
export type ShippingBoardAnswer = ShippingBoard | { available: true; unchanged: true; version: string; at: string };

export async function getShippingBoardSince(conn: WarehouseConn, opts: { fresh?: boolean; since?: string | null } = {}): Promise<ShippingBoardAnswer> {
  const board = await getShippingBoard(conn, { fresh: opts.fresh, shared: true });
  if (board.available && opts.since && board.version === opts.since) return { available: true, unchanged: true, version: board.version, at: board.at };
  return board;
}

// ───────────────────────────── One scan ─────────────────────────────

export type ScannedPair = {
  unitId: string;
  shortRef: string;
  name: string;
  sizeLabel: string | null;
  locationCode: string | null;
  /** Why this pair cannot serve an order, in words; empty when it can. */
  blockers: string[];
  /** Box label scanned: every piece of the box still in stock (any of them answers the scan). */
  boxUnitIds?: string[];
  /**
   * Still reserved for an order that was cancelled: the person holding it gives it back (the desk releases it at this
   * scan and reads the pair again). Never set for an order that shipped: which pair left is a person's answer.
   */
  cancelledHold?: { allocationId: string; orderRef: string };
};

export type ShippingScan = {
  kind: "PAIR" | "PARCEL" | "PRODUCT" | "ORDER" | "NOTHING";
  message: string;
  pair: ScannedPair | null;
  /** Rows that answer the scan, most urgent first. */
  rows: ShippingRow[];
};

const nothing = (message: string): ShippingScan => ({ kind: "NOTHING", message, pair: null, rows: [] });
const plainRef = (v: string) => v.trim().replace(/^#/, "").toUpperCase();

/** Pure part of the search among rows, for anything that is not one of our labels. */
export function matchRows(rows: ShippingRow[], code: string, trackingKeys: (c: string) => string[]): { kind: ShippingScan["kind"]; rows: ShippingRow[] } {
  const wanted = new Set(trackingKeys(code));
  const parcel = rows.filter((r) => r.tracking && trackingKeys(r.tracking).some((k) => wanted.has(k)));
  if (parcel.length) return { kind: "PARCEL", rows: parcel };
  const digits = code.replace(/\s+/g, "");
  if (/^\d{8,14}$/.test(digits)) {
    const key = gtinKey(digits);
    const product = rows.filter((r) => r.gtin && gtinKey(r.gtin) === key);
    if (product.length) return { kind: "PRODUCT", rows: product };
  }
  const ref = plainRef(code);
  if (ref.length >= 3) {
    const order = rows.filter((r) => plainRef(r.orderRef) === ref || (r.supplierRef && plainRef(r.supplierRef) === ref));
    if (order.length) return { kind: "ORDER", rows: order };
  }
  return { kind: "NOTHING", rows: [] };
}

const frWhen = (iso: string): string =>
  new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)).replace(",", " à");

/** Pure: why a pair in hand is not free, with the order that has it (the person holds it and must know where to look). */
export function awayReason(sale: { active: Pick<SaleAllocationView, "orderRef"> | null; lastSale: Pick<SaleAllocationView, "orderRef" | "shippedAt"> | null }, presence: string): string {
  if (sale.active) return `réservée pour la commande ${sale.active.orderRef}, qui n'a plus rien à expédier`;
  if (presence !== "PRESENT" && sale.lastSale) return `notée partie avec la commande ${sale.lastSale.orderRef}${sale.lastSale.shippedAt ? ` le ${frWhen(sale.lastSale.shippedAt)}` : ""}`;
  return presence === "PRESENT" ? "pas libre à la vente" : "sortie du stock";
}

export async function scanForShipping(conn: WarehouseConn, rawCode: string, opts: { shared?: boolean } = {}): Promise<ShippingScan> {
  const code = String(rawCode ?? "").trim();
  if (!code) return nothing("Rien à chercher.");
  const board = await getShippingBoard(conn, { shared: opts.shared });
  if (!board.available) return nothing(board.reason);

  const kind = classifyScan(code).kind;
  if (kind === "UNIT_LABEL" || kind === "CASE_LABEL") {
    const resolved = await resolveScan(conn, code);
    if (resolved.kind === "CASE") return nothing(`Boîte ${resolved.case.code} vide : aucune pièce à prélever dedans.`);
    if (resolved.kind !== "UNIT") return nothing("Étiquette inconnue dans le stock.");
    if (resolved.case && resolved.case.present === 0) return nothing("Boîte vide : toutes ses pièces sont sorties du stock.");
    const gtins = await conn.$queryRaw<{ value: string }[]>(Prisma.sql`
      SELECT "value" FROM "WarehouseItemAlias" WHERE "itemId" = ${resolved.unit.itemId} AND "namespace" = 'GTIN'`);
    const candidates = await listSaleCandidates(conn, gtins.map((g) => g.value), { allowStorageOnly: true });
    // A box label names the box, not one piece: the piece is the one already reserved for an open order, else the
    // piece the order book would choose among the box's free pieces.
    let scan = resolved;
    if (resolved.case) {
      const inBox = new Set(resolved.case.presentUnitIds);
      const heldId = board.rows.find((r) => r.pair?.allocationId && inBox.has(r.pair.unitId))?.pair?.unitId;
      const free = orderSaleCandidates(candidates.filter((c) => inBox.has(c.unitId) && isFreeToSell(c)));
      const pick = heldId ?? free[0]?.unitId ?? null;
      if (pick && pick !== resolved.unit.id) scan = { ...resolved, unit: await getUnitSummary(conn, pick) };
    }
    const mine = candidates.find((c) => c.unitId === scan.unit.id) ?? null;
    const box = resolved.case ? new Set(resolved.case.presentUnitIds) : null;
    const held = board.rows.filter((r) => r.pair && (box ? box.has(r.pair.unitId) : r.pair.unitId === scan.unit.id) && r.pair.allocationId);
    const sale = !held.length && !mine ? await getUnitSaleContext(conn, scan.unit.id) : null;
    const cancelled = sale?.active?.lineRef
      ? (
          await conn.$queryRaw<{ state: string }[]>(Prisma.sql`
            SELECT "state" FROM "WarehouseSaleLine" WHERE "channel" = ${sale.active.channel} AND "lineRef" = ${sale.active.lineRef}`)
        )[0]?.state === "CANCELLED"
      : false;
    const pair: ScannedPair = {
      unitId: scan.unit.id,
      shortRef: String(scan.unit.id).slice(0, 8),
      name: scan.unit.itemName ?? "Paire",
      sizeLabel: scan.unit.itemSizeLabel,
      locationCode: scan.unit.currentLocationCode,
      blockers: held.length ? [] : !mine ? [awayReason(sale ?? { active: null, lastSale: null }, scan.unit.presence)] : [notFreeToSellReason(mine)].filter((x): x is string => x !== null),
      ...(resolved.case ? { boxUnitIds: resolved.case.presentUnitIds } : {}),
      ...(cancelled && sale?.active ? { cancelledHold: { allocationId: sale.active.id, orderRef: sale.active.orderRef } } : {}),
    };
    if (held.length) {
      if (!box) return { kind: "PAIR", message: "Cette paire est réservée pour cette commande.", pair, rows: held };
      const proposed = board.rows.filter((r) => r.pair && box.has(r.pair.unitId) && !r.pair.allocationId && r.step === "PICK");
      return { kind: "PAIR", message: `Boîte : ${held.length} pièce(s) réservée(s) pour des commandes.`, pair, rows: [...held, ...proposed] };
    }
    const keys = new Set(gtins.map((g) => gtinKey(g.value)));
    const same = board.rows.filter((r) => r.gtin && keys.has(gtinKey(r.gtin)) && !r.pair?.allocationId);
    // An order whose own bought pair is already here does not wait for a shelf pair: shown last, for the record.
    const settled = (r: ShippingRow) => r.step === "ARRIVED" || r.step === "OTHER_STOCK";
    const waiting = same.filter((r) => !settled(r));
    // Lines already holding an identical pair (reserved, maybe picked): the pair in hand may take its place at the
    // packing desk (the reservation swaps when both pairs are identical). After the lines without a pair.
    const twins = board.rows.filter((r) => r.gtin && keys.has(gtinKey(r.gtin)) && r.step === "PICK" && r.pair?.allocationId && r.pair.unitId !== scan.unit.id);
    const rows = [...waiting, ...twins, ...same.filter(settled)];
    const message = !waiting.length
      ? "Aucune commande n'attend cette paire."
      : pair.blockers.length
        ? `Cette paire ne peut pas partir : ${pair.blockers.join(", ")}.`
        : waiting.length === 1
          ? "Une commande attend cette paire."
          : `${waiting.length} unités attendent ce modèle : la plus urgente est en premier.`;
    return { kind: "PAIR", message, pair, rows };
  }

  // The source's registry knows every unit, gone or not: a code that names only closed units says so.
  const src = source;
  if (src?.findByCode) {
    const hits = await src.findByCode(code);
    if (hits.length) {
      const kind = hitKind(hits[0].kind);
      const keys = new Set(hits.filter((h) => h.open).map((h) => `${h.channel}:${h.lineRef}:${h.unitIndex}`));
      const rows = board.rows.filter((r) => keys.has(r.key));
      if (rows.length) return { kind, message: kind === "PARCEL" ? "Colis reconnu." : kind === "PRODUCT" ? "Code-barres reconnu." : "Commande trouvée.", pair: null, rows };
      const [h] = hits;
      const others = hits.length - 1;
      return nothing(`Rien à expédier pour ce code : ${h.orderRef} · ${h.stateLabel.toLowerCase()}${others ? ` (et ${others} autre${others > 1 ? "s" : ""} unité${others > 1 ? "s" : ""})` : ""}.`);
    }
  }
  let found = matchRows(board.rows, code, (c) => src!.trackingKeys(c));
  if (found.kind === "NOTHING" && /^\d{8,14}$/.test(code)) {
    // Another barcode of an article of the stock (its second code, our internal one): the orders wait under the first.
    const codes = await conn.$queryRaw<{ value: string }[]>(Prisma.sql`
      SELECT DISTINCT b."value" FROM "WarehouseItemAlias" a JOIN "WarehouseItemAlias" b ON b."itemId" = a."itemId" AND b."namespace" = 'GTIN'
      WHERE a."namespace" = 'GTIN' AND ltrim(a."value", '0') = ${gtinKey(code)}`);
    const keys = new Set(codes.map((c) => gtinKey(c.value)));
    const rows = keys.size ? board.rows.filter((r) => r.gtin && keys.has(gtinKey(r.gtin))) : [];
    if (rows.length) found = { kind: "PRODUCT", rows };
  }
  if (found.kind === "NOTHING") return nothing("Aucune commande à expédier ne correspond.");
  const message =
    found.kind === "PARCEL" ? "Colis reconnu." : found.kind === "PRODUCT" ? "Code-barres reconnu." : "Commande trouvée.";
  return { kind: found.kind, message, pair: null, rows: found.rows };
}

const hitKind = (k: CodeHit["kind"]): ShippingScan["kind"] => (k === "TRACKING" || k === "OUT_TRACKING" ? "PARCEL" : k === "GTIN" ? "PRODUCT" : "ORDER");

// ───────────────────────────── Reservation ─────────────────────────────

/**
 * "This pair leaves for this order." The line is recorded first so that, once the channel says it left, the
 * pair leaves the stock by itself (see saleLines). Undone by releasing the reservation.
 */
/**
 * The pair in hand is still reserved for an order that was cancelled: it is given back, by the person who holds it
 * (it answered « ne peut pas partir » at every desk, with nothing to do, and stayed off sale on every channel).
 * Decided here, never by the desk: only the reservation of a CANCELLED line is freed. An order that shipped keeps
 * its pair until a person says which pair left.
 */
export async function releaseCancelledHold(
  db: WarehouseDb,
  input: { opKey: string; unitId: string },
  ctx: ActorContext
): Promise<{ released: boolean; orderRef: string | null }> {
  if (!isSalesLinkEnabled()) throw conflict("MODULE_DISABLED", "La réservation pour les commandes n'est pas activée sur cette installation.");
  const { active } = await getUnitSaleContext(db, input.unitId);
  // Nothing held (a repeat of the same gesture): nothing to do.
  if (!active?.lineRef) return { released: false, orderRef: null };
  const line = await db.$queryRaw<{ state: string }[]>(Prisma.sql`
    SELECT "state" FROM "WarehouseSaleLine" WHERE "channel" = ${active.channel} AND "lineRef" = ${active.lineRef}`);
  if (line[0]?.state !== "CANCELLED") {
    throw conflict("UNIT_STATE_CONFLICT", `La commande ${active.orderRef} n'est pas annulée : sa paire reste réservée.`);
  }
  await releaseReservation(db, { opKey: input.opKey, allocationId: active.id, reason: `Commande ${active.orderRef} annulée` }, ctx);
  return { released: true, orderRef: active.orderRef };
}

export async function reserveForShipping(
  db: WarehouseDb,
  input: { opKey: string; unitId: string; channel: string; lineRef: string },
  ctx: ActorContext
) {
  assertWritesEnabled();
  if (!isSalesLinkEnabled()) throw conflict("MODULE_DISABLED", "La réservation pour les commandes n'est pas activée sur cette installation.");
  if (!source) throw invalid("La liste des commandes n'est pas branchée sur cette installation.");
  const snapshot = await source.list();
  const line = snapshot.lines.find((l) => l.channel === input.channel && l.lineRef === input.lineRef);
  if (!line) throw notFound("Ligne de commande à expédier");
  if (!line.gtin) throw conflict("CONFLICT", "Cette ligne n'a pas de code-barres : impossible de vérifier la paire.");
  // strictCatalog: the pair is chosen on the catalogue price of our own pairs: never on a guess when it cannot be read.
  const candidates = await listSaleCandidates(db, [line.gtin], { allowStorageOnly: true, strictCatalog: true });
  const pair = candidates.find((c) => c.unitId === input.unitId);
  const depositorSale = Boolean(pair && isDepositorOwnSale(line.sku, pair));
  // A pair already reserved or gone is left to the reservation itself, which answers a repeated gesture.
  if (pair && !depositorSale && !isFreeToSell(pair)) {
    throw conflict("UNIT_STATE_CONFLICT", `Paire non réservable : ${notFreeToSellReason(pair)}.`);
  }
  if (!pair) {
    const same = await db.$queryRaw<{ ok: number }[]>(Prisma.sql`
      SELECT 1 AS ok FROM "WarehouseUnit" u JOIN "WarehouseItemAlias" a ON a."itemId" = u."itemId" AND a."namespace" = 'GTIN'
      WHERE u."id" = ${input.unitId} AND ltrim(a."value", '0') = ${gtinKey(line.gtin)} LIMIT 1`);
    if (!same.length) throw conflict("CONFLICT", "Cette paire n'est pas le modèle et la taille de la commande.");
  }
  const taken = await db.$queryRaw<{ id: string; unitId: string }[]>(Prisma.sql`
    SELECT "id", "unitId" FROM "WarehouseSaleAllocation" WHERE "channel" = ${line.channel} AND "lineRef" = ${line.lineRef} AND "status" = 'ACTIVE'
    ORDER BY "createdAt" DESC`);
  // The line already has its pair(s): an identical pair in hand (same article, same owner, same price) takes the place
  // of one of them, which goes back to being free on its shelf. Any other pair is refused.
  let swapFrom: string | null = null;
  if (taken.length >= line.units.length && !taken.some((t) => t.unitId === input.unitId)) {
    for (const t of taken) {
      if (await pairsInterchangeable(db, t.unitId, input.unitId)) {
        swapFrom = t.id;
        break;
      }
    }
    if (!swapFrom) throw conflict("ALREADY_ALLOCATED", "Cette commande a déjà sa paire, et celle-ci n'est pas identique (article, propriétaire ou prix) : la libérer avant d'en choisir une autre.");
  }
  // The pair that sells is the one the choice names (cheapest sellable, then ours, then the earliest received), or a
  // pair identical to it: same article, same owner, same price, so nobody is paid differently.
  const best = bestSaleCandidate(line.gtin, candidates);
  if (pair && !depositorSale && !swapFrom && best && best.unitId !== pair.unitId && !(await pairsInterchangeable(db, best.unitId, pair.unitId))) {
    throw conflict(
      "UNIT_STATE_CONFLICT",
      `Ce n'est pas la paire à vendre : prendre la moins chère (${best.shortRef}${best.locationCode ? `, ${best.locationCode}` : ""}).`,
      { bestUnitId: best.unitId }
    );
  }
  await recordOpenLines(db, [
    {
      channel: line.channel,
      orderRef: line.orderRef,
      orderKey: line.orderKey,
      lineRef: line.lineRef,
      gtin: line.gtin,
      productName: line.productName,
      sizeLabel: line.sizeLabel,
      customerName: line.customerName,
      express: line.express,
      orderDate: line.orderDate,
      openQuantity: line.units.length,
    },
  ]);
  const reserve = {
    opKey: input.opKey,
    unitId: input.unitId,
    channel: line.channel,
    orderRef: line.orderRef,
    lineRef: line.lineRef,
    allowStorageOnly: true,
    terms: { orderDate: line.orderDate },
    catalogPriceChf: pair?.catalogPriceChf ?? null,
  };
  if (swapFrom) return swapReservationForLine(db, { ...reserve, fromAllocationId: swapFrom }, ctx);
  return reserveUnitForLine(db, reserve, ctx);
}
