import { Prisma, type PrismaClient } from "@prisma/client";
import { CHANNEL_LABEL, OPEN_STATES, STATE_LABEL, type Channel, type UnitState } from "@/lib/orderbook/types";
import { orderConflicts, unitWarning, type BookLineFacts, type BookUnitFacts } from "./bookPlan";
import { entry, historyOf, withEntry } from "./history";
import { HEADER_LABEL, LINE_LABEL, oneLine, type HeaderInput, type LineInput, type SupplierInput } from "./input";
import { sizeValue, whatsappNumber } from "./message";
import { splitSizeFromName } from "./sizeInName";
import { linksToOrder, stateText } from "./unitWords";
import {
  SupplierOrderError,
  canChangeLines,
  editableHeaderFields,
  editableLineFields,
  isLate,
  lineActionError,
  lineReceived,
  nextReference,
  nextSteps,
  orderTotals,
  planTransition,
  referenceDay,
  settledStatus,
  type HeaderField,
  type LineField,
  type Totals,
  type TransitionInput,
} from "./status";
import { LINE_STATUS_LABEL, PO_STATUS_LABEL, SUPPLIER_CHANNEL_LABEL, type HistoryEntry, type LineStatus, type PoStatus, type SupplierChannel } from "./types";

/**
 * Suppliers and their orders in the database. Every change of an order runs in one transaction that first locks
 * the order row, so two people clicking at once are served one after the other and the second one sees the first
 * one's result. The order book is written afterwards (lib/supplierOrders/book.ts).
 */

export type SoDb = PrismaClient;
type Tx = Prisma.TransactionClient;
/** Interactive transactions: the application's client is extended and refuses the array form. */
const TX = { maxWait: 10_000, timeout: 30_000 };

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const num = (d: Prisma.Decimal | number | null | undefined) => (d === null || d === undefined ? null : Number(d));
const gtinKey = (v: unknown) => {
  const digits = String(v ?? "").replace(/\s+/g, "");
  return /^\d{8,14}$/.test(digits) ? digits.replace(/^0+/, "") || null : null;
};

/** The three tables exist on this database (the migration may not have run yet). Never throws. */
export async function supplierTablesExist(db: SoDb | Tx): Promise<boolean> {
  try {
    const rows = await db.$queryRaw<{ ok: string | null }[]>`SELECT to_regclass('"SupplierPurchaseOrderLine"')::text AS ok`;
    return Boolean(rows[0]?.ok);
  } catch {
    return false;
  }
}

async function bookInstalled(db: SoDb | Tx): Promise<boolean> {
  try {
    const rows = await db.$queryRaw<{ ok: string | null }[]>`SELECT to_regclass('"OrderBookUnit"')::text AS ok`;
    return Boolean(rows[0]?.ok);
  } catch {
    return false;
  }
}

function uniqueOn(err: unknown, word: string): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002" && JSON.stringify(err.meta ?? {}).includes(word);
}

/** A pair already on another supplier order (partial unique index) reads as a refusal, not a crash. */
function translate(err: unknown): unknown {
  if (uniqueOn(err, "orderBookUnitId")) return new SupplierOrderError("Une de ces paires est déjà sur une autre commande fournisseur : recharger la liste.", 409);
  return err;
}

// ───────────────────────────── Suppliers ─────────────────────────────

export type SupplierDto = {
  id: string;
  name: string;
  channel: SupplierChannel;
  channelLabel: string;
  phone: string | null;
  /** The number wa.me can use (international form), null when it cannot. */
  whatsapp: string | null;
  email: string | null;
  website: string | null;
  currency: string;
  leadTimeDays: number | null;
  shippingFee: number | null;
  notes: string | null;
  active: boolean;
  orders: number;
  createdAt: string;
  updatedAt: string;
};

type SupplierRow = Prisma.SupplierGetPayload<Record<string, never>> & { _count?: { orders: number } };

function toSupplierDto(s: SupplierRow): SupplierDto {
  const channel = s.channel as SupplierChannel;
  return {
    id: s.id,
    name: s.name,
    channel,
    channelLabel: SUPPLIER_CHANNEL_LABEL[channel] ?? s.channel,
    phone: s.phone,
    whatsapp: whatsappNumber(s.phone),
    email: s.email,
    website: s.website,
    currency: s.currency,
    leadTimeDays: s.leadTimeDays,
    shippingFee: num(s.shippingFee),
    notes: s.notes,
    active: s.active,
    orders: s._count?.orders ?? 0,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

export async function listSuppliers(db: SoDb, opts: { includeInactive?: boolean } = {}): Promise<SupplierDto[]> {
  const rows = await db.supplier.findMany({
    where: opts.includeInactive ? {} : { active: true },
    orderBy: [{ active: "desc" }, { name: "asc" }],
    include: { _count: { select: { orders: true } } },
  });
  return rows.map(toSupplierDto);
}

export async function createSupplier(db: SoDb, input: SupplierInput): Promise<SupplierDto> {
  const row = await db.supplier.create({ data: { ...input }, include: { _count: { select: { orders: true } } } });
  return toSupplierDto(row);
}

export async function updateSupplier(db: SoDb, id: string, input: Partial<SupplierInput>): Promise<SupplierDto> {
  const found = await db.supplier.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw new SupplierOrderError("Fournisseur introuvable.", 404);
  const row = await db.supplier.update({ where: { id }, data: { ...input }, include: { _count: { select: { orders: true } } } });
  return toSupplierDto(row);
}

/** Only a supplier nobody ordered from yet (a typo); the others are deactivated. */
export async function deleteSupplier(db: SoDb, id: string): Promise<void> {
  const found = await db.supplier.findUnique({ where: { id }, include: { _count: { select: { orders: true } } } });
  if (!found) throw new SupplierOrderError("Fournisseur introuvable.", 404);
  if (found._count.orders > 0) throw new SupplierOrderError("Ce fournisseur a déjà des commandes : le désactiver plutôt que le supprimer.", 409);
  await db.supplier.delete({ where: { id } });
}

// ───────────────────────────── Orders: reading ─────────────────────────────

const ORDER_INCLUDE = {
  supplier: true,
  // The pairs scanned at the warehouse reception against each line (lib/supplierOrders/autoReceive.ts): a few per line.
  lines: { orderBy: { lineNo: "asc" }, include: { receipts: { select: { receivedAt: true, batchRef: true }, orderBy: { receivedAt: "asc" } } } },
} satisfies Prisma.SupplierPurchaseOrderInclude;
type OrderRow = Prisma.SupplierPurchaseOrderGetPayload<{ include: typeof ORDER_INCLUDE }>;
type LineRow = OrderRow["lines"][number];

export type OrderUnitDto = {
  id: string;
  channel: string;
  channelLabel: string;
  orderRef: string;
  state: string;
  stateLabel: string;
  customerName: string | null;
  express: boolean;
};

export type OrderLineDto = {
  id: string;
  lineNo: number;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  imageUrl: string | null;
  quantity: number;
  unitPrice: number | null;
  total: number | null;
  status: LineStatus;
  statusLabel: string;
  receivedAt: string | null;
  /** Pairs of the line counted received: all of it once received, else the pairs already scanned at the warehouse. */
  received: number;
  /** Pairs of the line scanned at the warehouse reception (each pair counted once). */
  scanned: number;
  /** When its last pair arrived (scanned at the reception, or « Marquer reçu »). */
  lastReceivedAt: string | null;
  /** The reception batch (REC-…) of its last pair scanned. */
  lastBatchRef: string | null;
  cancelledAt: string | null;
  note: string | null;
  orderBookUnitId: string | null;
  /** The customer pair this line buys, as the order book knows it now. */
  unit: OrderUnitDto | null;
  /** What to look at about that pair (customer order cancelled, bought elsewhere…). */
  warning: string | null;
};

export type OrderSupplierDto = { id: string; name: string; channel: string; channelLabel: string; phone: string | null; whatsapp: string | null; active: boolean };

export type OrderSummaryDto = {
  id: string;
  reference: string;
  status: PoStatus;
  statusLabel: string;
  supplier: OrderSupplierDto;
  currency: string;
  shippingFee: number | null;
  supplierRef: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  expectedAt: string | null;
  orderedAt: string | null;
  paidAt: string | null;
  shippedAt: string | null;
  receivedAt: string | null;
  /** When its last pair arrived (scanned at the warehouse reception, or « Marquer reçu »). */
  lastReceivedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  totals: Totals;
  lineCount: number;
  /** Lines that buy a pair for a customer order. */
  linkedCount: number;
  late: boolean;
};

export type OrderDto = OrderSummaryDto & {
  notes: string | null;
  history: HistoryEntry[];
  lines: OrderLineDto[];
  /** Steps a person may choose from here. */
  next: PoStatus[];
  editable: { header: readonly HeaderField[]; lines: readonly LineField[]; canChangeLines: boolean };
};

/** `scanned`: pairs of the line counted at the warehouse reception. */
type SummaryLine = { status: string; quantity: number; unitPrice: Prisma.Decimal | null; orderBookUnitId: string | null; receivedAt: Date | null; scanned: number };

const latest = (dates: (Date | null | undefined)[]): Date | null =>
  dates.reduce<Date | null>((max, d) => (d && (!max || d.getTime() > max.getTime()) ? d : max), null);

function toSupplierRef(s: OrderRow["supplier"]): OrderSupplierDto {
  const channel = s.channel as SupplierChannel;
  return { id: s.id, name: s.name, channel: s.channel, channelLabel: SUPPLIER_CHANNEL_LABEL[channel] ?? s.channel, phone: s.phone, whatsapp: whatsappNumber(s.phone), active: s.active };
}

/** `lastScanAt`: the last pair of the order scanned at the warehouse reception. */
function toSummary(o: Omit<OrderRow, "lines"> & { lines: SummaryLine[] }, lastScanAt: Date | null, now: Date): OrderSummaryDto {
  const status = o.status as PoStatus;
  const lines = o.lines.map((l) => ({ status: l.status as LineStatus, quantity: l.quantity, unitPrice: num(l.unitPrice), scanned: l.scanned }));
  return {
    id: o.id,
    reference: o.reference,
    status,
    statusLabel: PO_STATUS_LABEL[status] ?? o.status,
    supplier: toSupplierRef(o.supplier),
    currency: o.currency,
    shippingFee: num(o.shippingFee),
    supplierRef: o.supplierRef,
    carrier: o.carrier,
    trackingNumber: o.trackingNumber,
    expectedAt: iso(o.expectedAt),
    orderedAt: iso(o.orderedAt),
    paidAt: iso(o.paidAt),
    shippedAt: iso(o.shippedAt),
    receivedAt: iso(o.receivedAt),
    lastReceivedAt: iso(latest([lastScanAt, ...o.lines.map((l) => (l.status === "RECEIVED" ? l.receivedAt : null))])),
    cancelledAt: iso(o.cancelledAt),
    cancelReason: o.cancelReason,
    createdBy: o.createdBy,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
    totals: orderTotals(lines, num(o.shippingFee)),
    lineCount: o.lines.length,
    linkedCount: o.lines.filter((l) => l.orderBookUnitId).length,
    late: isLate({ status, expectedAt: o.expectedAt }, now),
  };
}

type UnitRow = BookUnitFacts & { channel: string; orderRef: string; customerName: string | null; express: boolean };

async function loadUnits(db: SoDb | Tx, ids: string[]): Promise<Map<string, UnitRow>> {
  const unique = [...new Set(ids)];
  if (!unique.length || !(await bookInstalled(db))) return new Map();
  const rows = await db.orderBookUnit.findMany({
    where: { id: { in: unique } },
    select: { id: true, state: true, supplierName: true, supplierRef: true, tracking: true, eta: true, purchasedAt: true, supplyCancelledAt: true, channel: true, orderRef: true, customerName: true, express: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

function lineFacts(l: LineRow): BookLineFacts {
  return { id: l.id, status: l.status as LineStatus, receivedAt: l.receivedAt, orderBookUnitId: l.orderBookUnitId };
}

const summaryLine = (l: LineRow): SummaryLine => ({
  status: l.status,
  quantity: l.quantity,
  unitPrice: l.unitPrice,
  orderBookUnitId: l.orderBookUnitId,
  receivedAt: l.receivedAt,
  scanned: l.receipts.length,
});

function toLineDto(l: LineRow, unit: UnitRow | null, reference: string, bookKnown: boolean): OrderLineDto {
  const status = l.status as LineStatus;
  const price = num(l.unitPrice);
  const lastScan = l.receipts.length ? l.receipts[l.receipts.length - 1] : null;
  return {
    id: l.id,
    lineNo: l.lineNo,
    ...splitSizeFromName(l.productName, l.sizeLabel),
    gtin: l.gtin,
    sku: l.sku,
    imageUrl: l.imageUrl,
    quantity: l.quantity,
    unitPrice: price,
    total: price === null ? null : Math.round(price * l.quantity * 100) / 100,
    status,
    statusLabel: LINE_STATUS_LABEL[status] ?? l.status,
    receivedAt: iso(l.receivedAt),
    received: lineReceived({ status, quantity: l.quantity, scanned: l.receipts.length }),
    scanned: l.receipts.length,
    lastReceivedAt: iso(latest([lastScan?.receivedAt, status === "RECEIVED" ? l.receivedAt : null])),
    lastBatchRef: lastScan?.batchRef ?? null,
    cancelledAt: iso(l.cancelledAt),
    note: l.note,
    orderBookUnitId: l.orderBookUnitId,
    unit: unit
      ? {
          id: unit.id,
          channel: unit.channel,
          channelLabel: CHANNEL_LABEL[unit.channel as Channel] ?? unit.channel,
          orderRef: unit.orderRef,
          state: unit.state,
          stateLabel: STATE_LABEL[unit.state as UnitState] ?? unit.state,
          customerName: unit.customerName,
          express: unit.express,
        }
      : null,
    warning: l.orderBookUnitId && bookKnown ? unitWarning(unit, reference, { status }) : null,
  };
}

export async function listOrders(
  db: SoDb,
  opts: { statuses?: PoStatus[]; supplierId?: string | null; limit?: number } = {},
  now: Date = new Date()
): Promise<{ orders: OrderSummaryDto[]; counts: Record<PoStatus, number> }> {
  const rows = await db.supplierPurchaseOrder.findMany({
    where: { ...(opts.statuses?.length ? { status: { in: opts.statuses } } : {}), ...(opts.supplierId ? { supplierId: opts.supplierId } : {}) },
    include: {
      supplier: true,
      lines: { select: { status: true, quantity: true, unitPrice: true, orderBookUnitId: true, receivedAt: true, _count: { select: { receipts: true } } } },
      receipts: { select: { receivedAt: true }, orderBy: { receivedAt: "desc" }, take: 1 },
    },
    orderBy: [{ createdAt: "desc" }],
    take: Math.min(Math.max(opts.limit ?? 200, 1), 500),
  });
  const grouped = await db.supplierPurchaseOrder.groupBy({ by: ["status"], _count: { _all: true } });
  const counts = { DRAFT: 0, ORDERED: 0, PAID: 0, SHIPPED: 0, RECEIVED: 0, CANCELLED: 0 } as Record<PoStatus, number>;
  for (const g of grouped) if (g.status in counts) counts[g.status as PoStatus] = g._count._all;
  return {
    orders: rows.map(({ receipts, lines, ...o }) => toSummary({ ...o, lines: lines.map(({ _count, ...l }) => ({ ...l, scanned: _count.receipts })) }, receipts[0]?.receivedAt ?? null, now)),
    counts,
  };
}

function toOrderDto(o: OrderRow, units: Map<string, UnitRow>, bookKnown: boolean, now: Date): OrderDto {
  const status = o.status as PoStatus;
  return {
    ...toSummary({ ...o, lines: o.lines.map(summaryLine) }, latest(o.lines.flatMap((l) => l.receipts.map((r) => r.receivedAt))), now),
    notes: o.notes,
    history: historyOf(o.history),
    lines: o.lines.map((l) => toLineDto(l, l.orderBookUnitId ? (units.get(l.orderBookUnitId) ?? null) : null, o.reference, bookKnown)),
    next: nextSteps({ status, paidAt: o.paidAt }),
    editable: { header: editableHeaderFields(status), lines: editableLineFields(status), canChangeLines: canChangeLines(status) },
  };
}

export async function getOrder(db: SoDb, id: string, now: Date = new Date()): Promise<OrderDto> {
  const order = await db.supplierPurchaseOrder.findUnique({ where: { id }, include: ORDER_INCLUDE });
  if (!order) throw new SupplierOrderError("Commande fournisseur introuvable.", 404);
  const unitIds = order.lines.map((l) => l.orderBookUnitId).filter((x): x is string => Boolean(x));
  const bookKnown = unitIds.length > 0 && (await bookInstalled(db));
  const units = bookKnown ? await loadUnits(db, unitIds) : new Map<string, UnitRow>();
  return toOrderDto(order, units, bookKnown, now);
}

// ───────────────────────────── Orders: lines from the order book ─────────────────────────────

type LineDraft = LineInput & { orderBookUnitId: string | null };
export type Skipped = { unitId: string; text: string };

/** The model reference (style code) the catalogue knows for each barcode. Best effort: nothing when unreadable. */
/** Style codes (KickDB) by GTIN key, for the lines and the pickers. Empty when KickDB is not readable. */
export async function styleCodes(db: Pick<SoDb, "kickDBVariant">, gtins: (string | null)[]): Promise<Map<string, string>> {
  const keys = [...new Set(gtins.map(gtinKey).filter((k): k is string => Boolean(k)))];
  if (!keys.length) return new Map();
  const forms = new Set<string>();
  for (const k of keys) {
    forms.add(k);
    for (const width of [12, 13, 14]) if (k.length < width) forms.add(k.padStart(width, "0"));
  }
  try {
    const rows = await db.kickDBVariant.findMany({
      where: { OR: [{ gtin: { in: [...forms] } }, { ean: { in: [...forms] } }] },
      select: { gtin: true, ean: true, product: { select: { styleId: true } } },
      take: 2000,
    });
    const wanted = new Set(keys);
    const out = new Map<string, string>();
    for (const r of rows) {
      const style = r.product?.styleId?.trim();
      if (!style) continue;
      for (const code of [r.gtin, r.ean]) {
        const k = gtinKey(code);
        if (k && wanted.has(k) && !out.has(k)) out.set(k, style.slice(0, 60));
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * One line per pair of a customer order a person picked. A pair nobody bought yet (commandée, en stock) is linked
 * to its customer order. A pair already bought, on its way or on the shelves (Théo 23.12: every order is shown and
 * can be ordered) goes on as restock, never linked, so the purchase the customer order has stays untouched. A pair
 * already on a supplier order or gone is left out and said.
 */
async function linesFromUnits(db: SoDb, ids: string[]): Promise<{ lines: LineDraft[]; skipped: Skipped[] }> {
  if (!ids.length) return { lines: [], skipped: [] };
  if (!(await bookInstalled(db))) throw new SupplierOrderError("Carnet de commandes non installé sur cette base.", 503);
  const units = await db.orderBookUnit.findMany({ where: { id: { in: ids } } });
  const byId = new Map(units.map((u) => [u.id, u]));
  const busy = await db.supplierPurchaseOrderLine.findMany({
    where: { orderBookUnitId: { in: ids }, status: { in: ["OPEN", "RECEIVED"] } },
    select: { orderBookUnitId: true, order: { select: { reference: true } } },
  });
  const busyBy = new Map(busy.map((b) => [b.orderBookUnitId as string, b.order.reference]));
  const styles = await styleCodes(db, units.map((u) => u.gtin));
  const picked: { draft: LineDraft; orderedAt: Date }[] = [];
  const skipped: Skipped[] = [];
  for (const id of ids) {
    const u = byId.get(id);
    if (!u) {
      skipped.push({ unitId: id, text: "Paire introuvable dans le carnet." });
      continue;
    }
    const head = `${u.orderRef} · ${u.productName}${u.sizeLabel ? ` ${u.sizeLabel}` : ""}`;
    const onOrder = busyBy.get(id);
    if (onOrder) {
      skipped.push({ unitId: id, text: `${head} : déjà sur ${onOrder}.` });
      continue;
    }
    if (!(OPEN_STATES as readonly string[]).includes(u.state)) {
      skipped.push({ unitId: id, text: `${head} : ${(STATE_LABEL[u.state as UnitState] ?? u.state).toLowerCase()}, plus rien à acheter.` });
      continue;
    }
    const links = linksToOrder(u.state);
    const key = gtinKey(u.gtin);
    // Galaxus orders carry the size only in the name ("… (38)"): the line gets its size, the name loses it.
    const named = splitSizeFromName(u.productName, u.sizeLabel);
    picked.push({
      orderedAt: u.orderedAt,
      draft: {
        productName: named.productName.slice(0, 200),
        sizeLabel: named.sizeLabel ? named.sizeLabel.slice(0, 40) : null,
        gtin: key ? String(u.gtin).replace(/\s+/g, "") : null,
        sku: key ? (styles.get(key) ?? null) : null,
        imageUrl: u.imageUrl && /^https?:\/\//i.test(u.imageUrl) ? u.imageUrl.slice(0, 500) : null,
        quantity: 1,
        unitPrice: null,
        note: links ? null : restockNote(u),
        orderBookUnitId: links ? u.id : null,
      },
    });
  }
  // Same model together, sizes in order, oldest customer order first: the order reads like the message.
  picked.sort(
    (a, b) =>
      a.draft.productName.localeCompare(b.draft.productName, "fr", { sensitivity: "base" }) ||
      sizeValue(a.draft.sizeLabel) - sizeValue(b.draft.sizeLabel) ||
      a.orderedAt.getTime() - b.orderedAt.getTime()
  );
  return { lines: picked.map((p) => p.draft), skipped };
}

const manualDraft = (l: LineInput): LineDraft => ({ ...l, orderBookUnitId: null });

/** Pure: the note of a restock line taken from a customer order already supplied (what it was, for the person). */
export function restockNote(u: { orderRef: string; state: string; supplierName?: string | null; supplierRef?: string | null }): string {
  const [label, ...who] = stateText(u).split(" · ");
  return `Réassort · commande ${u.orderRef} déjà ${label.toLowerCase()}${who.length ? ` · ${who.join(" · ")}` : ""}`.slice(0, 500);
}

function lineData(d: LineDraft, orderId: string, lineNo: number): Prisma.SupplierPurchaseOrderLineCreateManyInput {
  return {
    orderId,
    lineNo,
    productName: d.productName,
    sizeLabel: d.sizeLabel,
    gtin: d.gtin,
    sku: d.sku,
    imageUrl: d.imageUrl,
    quantity: d.quantity,
    unitPrice: d.unitPrice,
    note: d.note,
    orderBookUnitId: d.orderBookUnitId,
    status: "OPEN",
  };
}

// ───────────────────────────── Orders: writing ─────────────────────────────

async function lockAndLoad(tx: Tx, id: string): Promise<OrderRow> {
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "SupplierPurchaseOrder" WHERE "id" = ${id} FOR UPDATE`;
  if (!locked.length) throw new SupplierOrderError("Commande fournisseur introuvable.", 404);
  return tx.supplierPurchaseOrder.findUniqueOrThrow({ where: { id }, include: ORDER_INCLUDE });
}

export type CreateOrderInput = { supplierId: string; notes?: string | null; lines?: LineInput[]; unitIds?: string[] };
export type LinesResult = { added: number; skipped: Skipped[] };

/** A new draft for this supplier, with the picked pairs to buy and the lines typed by hand. */
export async function createOrder(db: SoDb, input: CreateOrderInput, actor: string | null, now: Date = new Date()): Promise<LinesResult & { id: string; reference: string }> {
  const supplier = await db.supplier.findUnique({ where: { id: input.supplierId } });
  if (!supplier) throw new SupplierOrderError("Fournisseur introuvable.", 404);
  if (!supplier.active) throw new SupplierOrderError("Fournisseur désactivé : le réactiver d'abord.", 409);
  const unitIds = input.unitIds ?? [];
  const fromBook = await linesFromUnits(db, unitIds);
  const drafts = [...fromBook.lines, ...(input.lines ?? []).map(manualDraft)];
  if (unitIds.length && !fromBook.lines.length && !(input.lines ?? []).length) {
    throw new SupplierOrderError(`Aucune des paires choisies ne peut être commandée : ${fromBook.skipped.map((s) => s.text).join(" ; ")}`, 409);
  }
  const prefix = `CF-${referenceDay(now)}-`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const created = await db.$transaction(async (tx) => {
        const taken = await tx.supplierPurchaseOrder.findMany({ where: { reference: { startsWith: prefix } }, select: { reference: true } });
        const reference = nextReference(
          taken.map((t) => t.reference),
          now
        );
        const order = await tx.supplierPurchaseOrder.create({
          data: {
            reference,
            supplierId: supplier.id,
            status: "DRAFT",
            currency: supplier.currency,
            shippingFee: supplier.shippingFee,
            notes: input.notes ?? null,
            createdBy: actor,
            history: [entry(now, actor, "CREATE", { to: "DRAFT", note: drafts.length ? `${drafts.length} ligne(s).` : null })] as unknown as Prisma.InputJsonValue,
          },
        });
        if (drafts.length) await tx.supplierPurchaseOrderLine.createMany({ data: drafts.map((d, i) => lineData(d, order.id, i + 1)) });
        return order;
      }, TX);
      return { id: created.id, reference: created.reference, added: drafts.length, skipped: fromBook.skipped };
    } catch (err) {
      // Two drafts created in the same instant took the same number: take the next one.
      if (uniqueOn(err, "reference") && attempt < 4) continue;
      throw translate(err);
    }
  }
}

/** More lines on a draft: picked pairs to buy and lines typed by hand. */
export async function addLines(db: SoDb, orderId: string, input: { lines?: LineInput[]; unitIds?: string[] }, actor: string | null, now: Date = new Date()): Promise<LinesResult> {
  const fromBook = await linesFromUnits(db, input.unitIds ?? []);
  const drafts = [...fromBook.lines, ...(input.lines ?? []).map(manualDraft)];
  if (!drafts.length) {
    throw new SupplierOrderError(fromBook.skipped.length ? `Rien à ajouter : ${fromBook.skipped.map((s) => s.text).join(" ; ")}` : "Aucune ligne à ajouter.", fromBook.skipped.length ? 409 : 400);
  }
  try {
    await db.$transaction(async (tx) => {
      const order = await lockAndLoad(tx, orderId);
      if (!canChangeLines(order.status as PoStatus)) throw new SupplierOrderError("Les lignes s'ajoutent seulement à un brouillon.", 409);
      const last = order.lines.reduce((m, l) => Math.max(m, l.lineNo), 0);
      await tx.supplierPurchaseOrderLine.createMany({ data: drafts.map((d, i) => lineData(d, orderId, last + 1 + i)) });
      await tx.supplierPurchaseOrder.update({
        where: { id: orderId },
        data: { history: withEntry(order.history, entry(now, actor, "LINES_ADDED", { note: `${drafts.length} ligne(s) ajoutée(s).` })) },
      });
    }, TX);
  } catch (err) {
    throw translate(err);
  }
  return { added: drafts.length, skipped: fromBook.skipped };
}

/** Change a line: anything on a draft (its customer pair can only be detached); price, reference and note later. */
export async function updateLine(db: SoDb, orderId: string, lineId: string, patch: Partial<LineInput> & { orderBookUnitId?: null }, actor: string | null, now: Date = new Date()): Promise<void> {
  const keys = Object.keys(patch) as LineField[];
  if (!keys.length) throw new SupplierOrderError("Rien à changer.");
  await db.$transaction(async (tx) => {
    const order = await lockAndLoad(tx, orderId);
    const line = order.lines.find((l) => l.id === lineId);
    if (!line) throw new SupplierOrderError("Ligne introuvable sur cette commande.", 404);
    const allowed = editableLineFields(order.status as PoStatus);
    const refused = keys.find((k) => !allowed.includes(k));
    if (refused) throw new SupplierOrderError(`« ${LINE_LABEL[refused]} » ne change plus une fois la commande passée.`, 409);
    const detaching = patch.orderBookUnitId === null && line.orderBookUnitId !== null;
    const linked = line.orderBookUnitId !== null && !detaching;
    if (linked && patch.quantity !== undefined && patch.quantity !== 1) {
      throw new SupplierOrderError("Une ligne reliée à une commande client compte une seule paire : la détacher pour changer la quantité.");
    }
    await tx.supplierPurchaseOrderLine.update({ where: { id: lineId }, data: { ...patch } });
    const data: Prisma.SupplierPurchaseOrderUpdateInput = { updatedAt: now };
    if (detaching) data.history = withEntry(order.history, entry(now, actor, "DETACH", { note: `Ligne ${line.lineNo} détachée de sa commande client (devient du stock).` }));
    await tx.supplierPurchaseOrder.update({ where: { id: orderId }, data });
  }, TX);
}

/** Remove a line from a draft. */
export async function removeLine(db: SoDb, orderId: string, lineId: string, now: Date = new Date()): Promise<void> {
  await db.$transaction(async (tx) => {
    const order = await lockAndLoad(tx, orderId);
    if (!canChangeLines(order.status as PoStatus)) throw new SupplierOrderError("Une ligne se retire seulement d'un brouillon : l'annuler à la place.", 409);
    if (!order.lines.some((l) => l.id === lineId)) throw new SupplierOrderError("Ligne introuvable sur cette commande.", 404);
    await tx.supplierPurchaseOrderLine.delete({ where: { id: lineId } });
    await tx.supplierPurchaseOrder.update({ where: { id: orderId }, data: { updatedAt: now } });
  }, TX);
}

/**
 * Change the order's own fields allowed at its step. Returns whether the order book has to hear it (the expected
 * date or the parcel number of an order already sent).
 */
export async function updateOrder(db: SoDb, id: string, patch: HeaderInput, actor: string | null, now: Date = new Date()): Promise<{ bookChanged: boolean }> {
  const keys = Object.keys(patch) as HeaderField[];
  if (!keys.length) throw new SupplierOrderError("Rien à changer.");
  return db.$transaction(async (tx) => {
    const order = await lockAndLoad(tx, id);
    const status = order.status as PoStatus;
    const allowed = editableHeaderFields(status);
    const refused = keys.find((k) => !allowed.includes(k));
    if (refused) throw new SupplierOrderError(`« ${HEADER_LABEL[refused]} » ne change plus à l'étape « ${PO_STATUS_LABEL[status]} ».`, 409);
    const data: Prisma.SupplierPurchaseOrderUncheckedUpdateInput = { ...patch };
    if (patch.supplierId && patch.supplierId !== order.supplierId) {
      const supplier = await tx.supplier.findUnique({ where: { id: patch.supplierId } });
      if (!supplier) throw new SupplierOrderError("Fournisseur introuvable.", 404);
      if (!supplier.active) throw new SupplierOrderError("Fournisseur désactivé : le réactiver d'abord.", 409);
      if (patch.currency === undefined) data.currency = supplier.currency;
      if (patch.shippingFee === undefined) data.shippingFee = supplier.shippingFee;
    }
    // Who changed the parcel number or the dates of an order already sent is worth keeping; a draft is a draft.
    if (status !== "DRAFT") data.history = withEntry(order.history, entry(now, actor, "EDIT", { note: `${keys.map((k) => HEADER_LABEL[k]).join(", ")} modifié(s).` }));
    await tx.supplierPurchaseOrder.update({ where: { id }, data });
    const bookFields: HeaderField[] = ["trackingNumber", "expectedAt"];
    return { bookChanged: status !== "DRAFT" && keys.some((k) => bookFields.includes(k)) };
  }, TX);
}

/** Only a draft is deleted; an order that was sent is cancelled instead (its history stays). */
export async function deleteDraft(db: SoDb, id: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const order = await lockAndLoad(tx, id);
    if (order.status !== "DRAFT") throw new SupplierOrderError("Seul un brouillon se supprime : annuler la commande à la place.", 409);
    await tx.supplierPurchaseOrder.delete({ where: { id } });
  }, TX);
}

function transitionNote(to: PoStatus, late: boolean, input: TransitionInput, lines: number): string | null {
  if (late) return "Paiement noté après l'envoi.";
  if (to === "SHIPPED") return [oneLine(input.carrier, 80), oneLine(input.trackingNumber, 80) ? `colis ${oneLine(input.trackingNumber, 80)}` : null].filter(Boolean).join(", ") || null;
  if (to === "RECEIVED") return lines ? `${lines} ligne(s) reçue(s).` : null;
  if (to === "CANCELLED") return oneLine(input.reason, 500);
  return null;
}

/**
 * Move the order to its next step (validated by planTransition). Sending it (ORDERED) is refused when one of its
 * pairs was bought elsewhere meanwhile: the person removes or detaches that line first.
 */
export async function transitionOrder(db: SoDb, id: string, to: PoStatus, input: TransitionInput, actor: string | null, now: Date = new Date()): Promise<{ from: PoStatus; to: PoStatus }> {
  return db.$transaction(async (tx) => {
    const order = await lockAndLoad(tx, id);
    const from = order.status as PoStatus;
    if (to === "ORDERED") {
      if (!order.supplier.active) throw new SupplierOrderError("Fournisseur désactivé : le réactiver d'abord.", 409);
      const linked = order.lines.filter((l) => l.status !== "CANCELLED" && l.orderBookUnitId);
      if (linked.length) {
        const units = await loadUnits(tx, linked.map((l) => l.orderBookUnitId as string));
        const conflicts = orderConflicts(order.lines.map(lineFacts), units, order.reference);
        if (conflicts.length) {
          const which = conflicts.map((c) => `ligne ${order.lines.find((l) => l.id === c.lineId)?.lineNo ?? "?"} (${c.text})`).join(", ");
          throw new SupplierOrderError(`Déjà achetées ailleurs entre-temps : ${which}. Retirer ces lignes ou les détacher de leur commande client.`, 409);
        }
      }
    }
    const plan = planTransition(
      {
        status: from,
        paidAt: order.paidAt,
        expectedAt: order.expectedAt,
        lines: order.lines.map((l) => ({ id: l.id, status: l.status as LineStatus, quantity: l.quantity, productName: l.productName, scanned: l.receipts.length })),
      },
      to,
      now,
      { ...input, leadTimeDays: order.supplier.leadTimeDays }
    );
    const received = plan.lines.filter((l) => l.status === "RECEIVED").map((l) => l.id);
    const cancelled = plan.lines.filter((l) => l.status === "CANCELLED").map((l) => l.id);
    if (received.length) await tx.supplierPurchaseOrderLine.updateMany({ where: { id: { in: received } }, data: { status: "RECEIVED", receivedAt: now } });
    if (cancelled.length) await tx.supplierPurchaseOrderLine.updateMany({ where: { id: { in: cancelled } }, data: { status: "CANCELLED", cancelledAt: now } });
    const late = !plan.order.status;
    const reached = plan.order.status ?? from;
    await tx.supplierPurchaseOrder.update({
      where: { id },
      data: { ...plan.order, history: withEntry(order.history, entry(now, actor, late ? "PAID_LATE" : "STATUS", { from, to: reached, note: transitionNote(to, late, input, received.length) })) },
    });
    return { from, to: reached };
  }, TX);
}

/**
 * « Marquer reçu (secours) »: lines arrived without being scanned at the warehouse reception (which closes them by
 * itself, lib/supplierOrders/autoReceive.ts): the given ones, or every line still expected. `quantity` (one line, not
 * tied to a customer pair) is how many of its pairs are here in all, never fewer than the ones already scanned: the
 * rest stays expected on a new line. The order is received once nothing is expected.
 */
export async function receiveLines(
  db: SoDb,
  id: string,
  input: { lineIds?: string[]; quantity?: number | null },
  actor: string | null,
  now: Date = new Date()
): Promise<{ pairs: number; status: PoStatus; settled: boolean }> {
  return db.$transaction(async (tx) => {
    const order = await lockAndLoad(tx, id);
    const status = order.status as PoStatus;
    const targets = input.lineIds?.length
      ? input.lineIds.map((lineId) => {
          const line = order.lines.find((l) => l.id === lineId);
          if (!line) throw new SupplierOrderError("Ligne introuvable sur cette commande.", 404);
          return line;
        })
      : order.lines.filter((l) => l.status === "OPEN");
    if (!targets.length) throw new SupplierOrderError(status === "DRAFT" ? "Passer d'abord la commande en « Commandée »." : "Plus aucune ligne à recevoir.", 409);
    for (const line of targets) {
      const error = lineActionError(status, { status: line.status as LineStatus }, "receive");
      if (error) throw new SupplierOrderError(`Ligne ${line.lineNo} : ${error}`, 409);
    }

    let pairs = 0;
    if (input.quantity !== undefined && input.quantity !== null) {
      if (targets.length !== 1) throw new SupplierOrderError("Une quantité reçue se donne pour une seule ligne.");
      const line = targets[0];
      if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > line.quantity) throw new SupplierOrderError(`Quantité reçue : de 1 à ${line.quantity}.`);
      const scanned = line.receipts.length;
      if (input.quantity < scanned) {
        throw new SupplierOrderError(`${scanned} paires de cette ligne sont déjà scannées à la réception : indiquer au moins ${scanned}.`);
      }
      if (input.quantity < line.quantity) {
        const last = order.lines.reduce((m, l) => Math.max(m, l.lineNo), 0);
        await tx.supplierPurchaseOrderLine.create({
          data: {
            orderId: id,
            lineNo: last + 1,
            productName: line.productName,
            sizeLabel: line.sizeLabel,
            gtin: line.gtin,
            sku: line.sku,
            imageUrl: line.imageUrl,
            quantity: line.quantity - input.quantity,
            unitPrice: line.unitPrice,
            note: line.note,
            status: "OPEN",
          },
        });
        await tx.supplierPurchaseOrderLine.update({ where: { id: line.id }, data: { quantity: input.quantity, status: "RECEIVED", receivedAt: now } });
        pairs = input.quantity;
      }
    }
    if (!pairs) {
      await tx.supplierPurchaseOrderLine.updateMany({ where: { id: { in: targets.map((t) => t.id) } }, data: { status: "RECEIVED", receivedAt: now } });
      pairs = targets.reduce((n, t) => n + t.quantity, 0);
    }

    const after = await tx.supplierPurchaseOrderLine.findMany({ where: { orderId: id }, select: { status: true } });
    const next = settledStatus(status, after.map((l) => ({ status: l.status as LineStatus })));
    const data: Prisma.SupplierPurchaseOrderUpdateInput = {
      history: withEntry(order.history, entry(now, actor, "RECEIVE", { from: status, to: next, note: `${pairs} paire(s) reçue(s)${next !== status ? " : commande reçue" : ""}.` })),
    };
    if (next !== status) {
      data.status = next;
      if (next === "RECEIVED") data.receivedAt = now;
    }
    await tx.supplierPurchaseOrder.update({ where: { id }, data });
    return { pairs, status: next, settled: next !== status };
  }, TX);
}

/**
 * One line will not come (the supplier lacks the size). When part of it was already scanned at the reception, that
 * part stays received and only the rest is cancelled, on a line of its own. The order is settled once nothing is
 * expected.
 */
export async function cancelLine(db: SoDb, id: string, lineId: string, reason: string | null, actor: string | null, now: Date = new Date()): Promise<{ status: PoStatus; settled: boolean }> {
  return db.$transaction(async (tx) => {
    const order = await lockAndLoad(tx, id);
    const status = order.status as PoStatus;
    const line = order.lines.find((l) => l.id === lineId);
    if (!line) throw new SupplierOrderError("Ligne introuvable sur cette commande.", 404);
    const error = lineActionError(status, { status: line.status as LineStatus }, "cancel");
    if (error) throw new SupplierOrderError(error, 409);
    const why = oneLine(reason, 300);
    const cancelNote = [line.note, why ? `Annulée : ${why}` : "Annulée"].filter(Boolean).join(" · ").slice(0, 500);
    const scanned = line.receipts.length;
    if (scanned > 0) {
      const last = order.lines.reduce((m, l) => Math.max(m, l.lineNo), 0);
      await tx.supplierPurchaseOrderLine.update({ where: { id: lineId }, data: { quantity: scanned, status: "RECEIVED", receivedAt: line.receipts[scanned - 1].receivedAt } });
      await tx.supplierPurchaseOrderLine.create({
        data: {
          orderId: id,
          lineNo: last + 1,
          productName: line.productName,
          sizeLabel: line.sizeLabel,
          gtin: line.gtin,
          sku: line.sku,
          imageUrl: line.imageUrl,
          quantity: line.quantity - scanned,
          unitPrice: line.unitPrice,
          note: cancelNote,
          status: "CANCELLED",
          cancelledAt: now,
        },
      });
    } else {
      await tx.supplierPurchaseOrderLine.update({ where: { id: lineId }, data: { status: "CANCELLED", cancelledAt: now, note: cancelNote } });
    }
    const next = settledStatus(status, [
      ...order.lines.map((l) => ({ status: l.id === lineId ? (scanned > 0 ? "RECEIVED" : "CANCELLED") : (l.status as LineStatus) })),
      ...(scanned > 0 ? [{ status: "CANCELLED" as LineStatus }] : []),
    ]);
    const what = scanned > 0 ? `Ligne ${line.lineNo} : ${scanned} reçue(s) au scan, ${line.quantity - scanned} annulée(s)` : `Ligne ${line.lineNo} annulée`;
    const data: Prisma.SupplierPurchaseOrderUpdateInput = {
      history: withEntry(order.history, entry(now, actor, "CANCEL_LINE", { from: status, to: next, note: `${what}${why ? ` : ${why}` : ""}.` })),
    };
    if (next !== status) {
      data.status = next;
      if (next === "RECEIVED") data.receivedAt = now;
      if (next === "CANCELLED") {
        data.cancelledAt = now;
        data.cancelReason = "Toutes les lignes annulées.";
      }
    }
    await tx.supplierPurchaseOrder.update({ where: { id }, data });
    return { status: next, settled: next !== status };
  }, TX);
}
