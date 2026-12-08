import { Prisma } from "@prisma/client";
import { classifyScan } from "./codes";
import { isSalesLinkEnabled } from "./config";
import type { WarehouseConn, WarehouseDb } from "./db";
import { conflict, invalid, notFound } from "./errors";
import { assertWritesEnabled } from "./operations";
import { recordOpenLines } from "./saleLines";
import { listActiveAllocations, listSaleCandidates, reserveUnitForLine, type SaleAllocationView, type SaleCandidate } from "./sales";
import { gtinKey } from "./shopStock";
import type { ActorContext } from "./types";
import { resolveScan } from "./units";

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
export type UnitSupply = { stage: SupplyStage; tracking: string | null; supplierRef: string | null; eta: string | null; supplierName?: string };

export type ShippingLineInput = {
  /** Opaque code of where the order comes from, and the words a person reads. */
  channel: string;
  channelLabel: string;
  orderRef: string;
  orderKey: string | null;
  lineRef: string;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  imageUrl: string | null;
  customerName: string | null;
  countryCode: string | null;
  express: boolean;
  orderDate: string;
  /** Page of the application where the parcel label of this line is made. */
  labelScreen: string;
  /** One entry per unit still to ship. */
  units: UnitSupply[];
};

export type ShippingSnapshot = { lines: ShippingLineInput[]; warnings: string[]; at: string };

export type ShippingSource = {
  list(opts?: { fresh?: boolean }): Promise<ShippingSnapshot>;
  /** Every written form of a parcel number (carriers print longer codes than they store). */
  trackingKeys(code: string): string[];
};

let source: ShippingSource | null = null;
export function setShippingSource(next: ShippingSource | null): void {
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
  note: string | null;
};

export type ShippingBoard =
  | {
      available: true;
      at: string;
      rows: ShippingRow[];
      counts: Record<ShippingStep, number>;
      channels: { code: string; label: string; count: number }[];
      countries: string[];
      warnings: string[];
      /** False: pairs can be seen but not reserved on this installation. */
      reservationsEnabled: boolean;
    }
  | { available: false; reason: string };

const DAY = 86_400_000;

/** A pair kept for a depositor with no sale right never serves an order on its own. */
const isFreeToSell = (c: SaleCandidate) => c.blockers.length === 0 && !(c.ownerKind === "PARTNER" && c.saleState === "STORAGE_ONLY");

const pairFromCandidate = (c: SaleCandidate): ShippingPair => ({
  unitId: c.unitId,
  shortRef: c.shortRef,
  locationCode: c.locationCode,
  locationShortCode: c.locationShortCode,
  ownerName: c.ownerKind === "PARTNER" ? c.ownerName : null,
  allocationId: null,
});

const pairFromAllocation = (a: SaleAllocationView): ShippingPair => ({
  unitId: a.unitId,
  shortRef: a.shortRef,
  locationCode: a.locationCode,
  locationShortCode: a.locationShortCode,
  ownerName: a.ownerKind === "PARTNER" ? a.ownerName : null,
  allocationId: a.id,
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
    units.forEach((unit, i) => {
      let step: ShippingStep;
      let pair: ShippingPair | null = null;
      let note: string | null = null;
      const allocation = mine.shift();
      if (allocation) {
        step = "PICK";
        pair = pairFromAllocation(allocation);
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
          if (key && kept.get(key)) note = "La paire d'un déposant correspond : son accord est nécessaire.";
        }
      }
      const eta = unit.eta && !Number.isNaN(Date.parse(unit.eta)) ? unit.eta : null;
      rows.push({
        ...head,
        key: `${line.channel}:${line.lineRef}:${i}`,
        unitNo: i + 1,
        unitCount: units.length,
        step,
        pair,
        tracking: unit.tracking,
        supplierRef: unit.supplierRef,
        eta,
        late: step === "ON_THE_WAY" && eta !== null && Date.parse(eta) < now - DAY,
        ageDays: age,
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
  for (const r of rows) {
    counts[r.step] += 1;
    const c = channels.get(r.channel) ?? { code: r.channel, label: r.channelLabel, count: 0 };
    c.count += 1;
    channels.set(r.channel, c);
    if (r.countryCode) countries.add(r.countryCode.toUpperCase());
  }
  return { counts, channels: [...channels.values()].sort((a, b) => a.label.localeCompare(b.label)), countries: [...countries].sort() };
}

export async function getShippingBoard(conn: WarehouseConn, opts: { fresh?: boolean } = {}): Promise<ShippingBoard> {
  if (!source) return { available: false, reason: "La liste des commandes n'est pas branchée sur cette installation." };
  let snapshot: ShippingSnapshot;
  try {
    snapshot = await source.list(opts);
  } catch {
    return { available: false, reason: "La liste des commandes est illisible pour le moment." };
  }
  const gtins = [...new Set(snapshot.lines.map((l) => l.gtin).filter((g): g is string => Boolean(g)))];
  const [candidates, allocations] = await Promise.all([
    listSaleCandidates(conn, gtins, { allowStorageOnly: true }),
    listActiveAllocations(conn),
  ]);
  const rows = buildShippingRows(snapshot.lines, candidates, allocations);
  return { available: true, at: snapshot.at, rows, ...summarize(rows), warnings: snapshot.warnings, reservationsEnabled: isSalesLinkEnabled() };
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

export async function scanForShipping(conn: WarehouseConn, rawCode: string): Promise<ShippingScan> {
  const code = String(rawCode ?? "").trim();
  if (!code) return nothing("Rien à chercher.");
  const board = await getShippingBoard(conn);
  if (!board.available) return nothing(board.reason);

  const kind = classifyScan(code).kind;
  if (kind === "UNIT_LABEL") {
    const scan = await resolveScan(conn, code);
    if (scan.kind !== "UNIT") return nothing("Étiquette inconnue dans le stock.");
    const gtins = await conn.$queryRaw<{ value: string }[]>(Prisma.sql`
      SELECT "value" FROM "WarehouseItemAlias" WHERE "itemId" = ${scan.unit.itemId} AND "namespace" = 'GTIN'`);
    const candidates = await listSaleCandidates(conn, gtins.map((g) => g.value), { allowStorageOnly: true });
    const mine = candidates.find((c) => c.unitId === scan.unit.id) ?? null;
    const held = board.rows.filter((r) => r.pair?.unitId === scan.unit.id && r.pair.allocationId);
    const pair: ScannedPair = {
      unitId: scan.unit.id,
      shortRef: String(scan.unit.id).slice(0, 8),
      name: scan.unit.itemName ?? "Paire",
      sizeLabel: scan.unit.itemSizeLabel,
      locationCode: scan.unit.currentLocationCode,
      blockers: held.length ? [] : !mine ? ["paire sortie du stock ou déjà réservée"] : mine.blockers.length ? mine.blockers : isFreeToSell(mine) ? [] : ["paire d'un déposant en « stockage seul »"],
    };
    if (held.length) return { kind: "PAIR", message: "Cette paire est réservée pour cette commande.", pair, rows: held };
    const keys = new Set(gtins.map((g) => gtinKey(g.value)));
    const same = board.rows.filter((r) => r.gtin && keys.has(gtinKey(r.gtin)) && !r.pair?.allocationId);
    // An order whose own bought pair is already here does not wait for a shelf pair: shown last, for the record.
    const settled = (r: ShippingRow) => r.step === "ARRIVED" || r.step === "OTHER_STOCK";
    const waiting = same.filter((r) => !settled(r));
    const rows = [...waiting, ...same.filter(settled)];
    const message = !waiting.length
      ? "Aucune commande n'attend cette paire."
      : pair.blockers.length
        ? `Cette paire ne peut pas partir : ${pair.blockers.join(", ")}.`
        : waiting.length === 1
          ? "Une commande attend cette paire."
          : `${waiting.length} unités attendent ce modèle : la plus urgente est en premier.`;
    return { kind: "PAIR", message, pair, rows };
  }

  const found = matchRows(board.rows, code, (c) => source!.trackingKeys(c));
  if (found.kind === "NOTHING") return nothing("Aucune commande à expédier ne correspond.");
  const message =
    found.kind === "PARCEL" ? "Colis reconnu." : found.kind === "PRODUCT" ? "Code-barres reconnu." : "Commande trouvée.";
  return { kind: found.kind, message, pair: null, rows: found.rows };
}

// ───────────────────────────── Reservation ─────────────────────────────

/**
 * "This pair leaves for this order." The line is recorded first so that, once the channel says it left, the
 * pair leaves the stock by itself (see saleLines). Undone by releasing the reservation.
 */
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
  const candidates = await listSaleCandidates(db, [line.gtin], { allowStorageOnly: true });
  const pair = candidates.find((c) => c.unitId === input.unitId);
  // A pair already reserved or gone is left to the reservation itself, which answers a repeated gesture.
  if (pair && !isFreeToSell(pair)) {
    const why = pair.blockers.length ? pair.blockers.join(", ") : "paire d'un déposant en « stockage seul »";
    throw conflict("UNIT_STATE_CONFLICT", `Paire non réservable : ${why}.`);
  }
  if (!pair) {
    const same = await db.$queryRaw<{ ok: number }[]>(Prisma.sql`
      SELECT 1 AS ok FROM "WarehouseUnit" u JOIN "WarehouseItemAlias" a ON a."itemId" = u."itemId" AND a."namespace" = 'GTIN'
      WHERE u."id" = ${input.unitId} AND ltrim(a."value", '0') = ${gtinKey(line.gtin)} LIMIT 1`);
    if (!same.length) throw conflict("CONFLICT", "Cette paire n'est pas le modèle et la taille de la commande.");
  }
  const taken = await db.$queryRaw<{ unitId: string }[]>(Prisma.sql`
    SELECT "unitId" FROM "WarehouseSaleAllocation" WHERE "channel" = ${line.channel} AND "lineRef" = ${line.lineRef} AND "status" = 'ACTIVE'`);
  if (taken.length >= line.units.length && !taken.some((t) => t.unitId === input.unitId)) {
    throw conflict("ALREADY_ALLOCATED", "Cette commande a déjà sa paire : la libérer avant d'en choisir une autre.");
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
  return reserveUnitForLine(
    db,
    { opKey: input.opKey, unitId: input.unitId, channel: line.channel, orderRef: line.orderRef, lineRef: line.lineRef, allowStorageOnly: true, terms: { orderDate: line.orderDate } },
    ctx
  );
}
