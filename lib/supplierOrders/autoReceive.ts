import { Prisma, type PrismaClient } from "@prisma/client";
import { RECEIVE_AUTO, RECEIVE_UNDONE, entry, withEntry } from "./history";
import { reopenedStatus, settledStatus } from "./status";
import { sameSupplier } from "./supplierName";
import { PO_ACTIVE, PO_STATUS_LABEL, type LineStatus, type PoStatus } from "./types";

export { sameSupplier } from "./supplierName";

/**
 * Automatic reception (owner rule 2026-12-10: a scan updates the state by itself). A pair received at the warehouse
 * (lib/warehouse/batches.ts › receiveUnit, once the pair exists, tells lib/warehouse/receiveHook.ts; the warehouse API
 * route plugs this module in there) is counted on the supplier-order line it answers:
 *
 *   - only a pair that comes from a supplier and is ours: a reception « Fournisseur » owned by Resell, or « Stock
 *     Resell » whose document names a supplier order (CF-20261210-01). A depositor's pair never closes our order;
 *   - the lines: the pair's barcode (any of its barcodes, leading zeros aside), a size that does not contradict the
 *     pair's, the batch's supplier when the batch names one (loosely: lib/supplierOrders/supplierName.ts). A line
 *     OPEN on an order sent and not settled (ORDERED, PAID, SHIPPED), or one marked received by hand (« Marquer reçu
 *     (secours) ») in the last BY_HAND_DAYS days with fewer pairs scanned than it ordered;
 *   - the order the batch names first (« Stock Resell »: only the orders it names), then a line received by hand (its
 *     pairs were said to be here: the scan is one of them, it must not close the line of another order), then the
 *     oldest order;
 *   - one receipt per pair, unique on the pair's warehouse id: a reception replayed, or the same pair told again, never
 *     counts twice nor on a second line. An open line is received once it has as many receipts as it ordered, the
 *     order once nothing is expected any more; the order book then hears it exactly as after « Marquer reçu ». A line
 *     received by hand only gains the receipt.
 *
 * A scan cancelled at the warehouse (voidReceivedScan: a box scanned twice) takes its receipt off again
 * (undoReceiptOfVoidedUnit): the line, and the order, that this pair had closed are expected again.
 *
 * It never breaks or slows the warehouse: it runs after the warehouse's own transaction, never throws (one log line
 * when it fails: the line stays as it was, « Marquer reçu (secours) » remains), and the gesture waits for it 2 s at
 * most (past that it finishes on its own). The receipt and the undo of one pair take the same lock first: a scan
 * cancelled while its reception was still being counted is never left counted.
 */

type Db = PrismaClient;
type Tx = Prisma.TransactionClient;

export type ReceivedUnitInput = {
  /** WarehouseUnit.id of the pair just received. */
  unitId: string;
  /** Its reception batch. The batch the pair records (originBatchId) wins when both are known. */
  batchId?: string | null;
  /** Barcode and size as the reception read them; the pair's other barcodes and sizes are read again here. */
  gtin?: string | null;
  size?: string | null;
  /** Who scanned (role), written in the order's history. */
  actor?: string | null;
};

export type SkipReason = "NO_TABLES" | "UNIT_NOT_FOUND" | "NOT_SUPPLIER_BATCH" | "NO_GTIN" | "NO_LINE" | "VOIDED";

export type AutoReceiveOutcome =
  | {
      status: "received";
      orderId: string;
      reference: string;
      lineId: string;
      lineNo: number;
      /** Pairs of the line scanned so far, this one included. */
      received: number;
      quantity: number;
      /** The line was already received by hand: it only gains this pair's receipt. */
      byHand: boolean;
      lineClosed: boolean;
      orderClosed: boolean;
    }
  /** This pair was already counted (the reception was replayed, the same pair told again): nothing written. */
  | { status: "already" }
  | { status: "skipped"; reason: SkipReason }
  | { status: "error"; message: string }
  /** Still running when the scan stopped waiting: it finishes on its own. */
  | { status: "pending" };

const WAIT_MS = 2_000;
/** Lines tried one after the other when the first ones were taken meanwhile by another scan. */
const MAX_TRIES = 5;
/** Short: the reception's operator is waiting. Past it the line stays open and the fallback remains. */
const TX = { maxWait: 3_000, timeout: 8_000 };
/**
 * A line received by hand takes the scans of its pairs for this long: they were said to be here, the scan usually
 * follows within days. Older, its pairs went elsewhere (straight to the customer, the shop): a later order's pairs of
 * the same model must close their own lines.
 */
export const BY_HAND_DAYS = 30;
const DAY = 86_400_000;

// ───────────────────────────── Matching rules (pure) ─────────────────────────────

/**
 * Every stored form of these barcodes: digits only, the leading zeros of EAN-13 / UPC-12 / GTIN-14 in any width.
 * A line keeps its barcode as typed (8 to 14 digits), so the lookup lists its possible forms instead of trimming it.
 */
export function gtinVariants(codes: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const code of codes) {
    const digits = String(code ?? "").replace(/\s+/g, "");
    if (!/^\d{8,14}$/.test(digits)) continue;
    const bare = digits.replace(/^0+/, "");
    if (!bare) continue;
    for (let width = Math.max(bare.length, 8); width <= 14; width += 1) out.add(bare.padStart(width, "0"));
  }
  return [...out];
}

export type SizeForm = { system: "EU" | "US" | "UK" | null; value: number | null; text: string };

const SYSTEMS: Record<string, "EU" | "US" | "UK"> = { EU: "EU", EUR: "EU", FR: "EU", US: "US", USA: "US", UK: "UK" };

/**
 * A size as written: « EU 42.5 », « 42 2/3 », « US 9 », « 9.5Y », « M ». The system comes from the label, else from
 * `system`; a bare number from 30 up is European (35 to 50 for adults), a smaller bare one stays without a system.
 */
export function parseSize(raw: string | null | undefined, system?: string | null): SizeForm | null {
  let s = String(raw ?? "")
    .replace(/⅓/g, " 1/3")
    .replace(/⅔/g, " 2/3")
    .replace(/½/g, ".5")
    .toUpperCase()
    .replace(/,/g, ".")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return null;
  let sys: SizeForm["system"] = system ? (SYSTEMS[system.trim().toUpperCase()] ?? null) : null;
  const prefix = /^(EUR|EU|FR|USA|US|UK)(?![A-Z])\.?\s*(.*)$/.exec(s);
  const suffix = prefix ? null : /^(.*?)\s*(?<![A-Z])(EUR|EU|FR|USA|US|UK)$/.exec(s);
  if (prefix) {
    sys = SYSTEMS[prefix[1]];
    s = prefix[2].trim();
  } else if (suffix) {
    sys = SYSTEMS[suffix[2]];
    s = suffix[1].trim();
  }
  if (!s) return null;
  const n = /^(\d+(?:\.\d+)?)(?:\s*(\d)\/(\d))?/.exec(s);
  const text = s.replace(/\s+/g, "");
  if (!n) return { system: sys, value: null, text };
  const value = Number(n[1]) + (n[2] && Number(n[3]) > 0 ? Number(n[2]) / Number(n[3]) : 0);
  if (!sys && value >= 30) sys = "EU";
  return { system: sys, value, text };
}

/**
 * Does the line's size agree with the pair's sizes? Only sizes of the same system are compared (« US 9 » is never
 * read against « EU 42.5 »): `unknown` when nothing compares, the barcode then decides alone.
 */
export function sizeVerdict(lineSize: string | null | undefined, unitSizes: SizeForm[]): "match" | "mismatch" | "unknown" {
  const want = parseSize(lineSize);
  if (!want) return "unknown";
  let compared = false;
  for (const have of unitSizes) {
    if (have.system !== want.system || (have.value === null) !== (want.value === null)) continue;
    compared = true;
    const same = want.value !== null && have.value !== null ? Math.abs(have.value - want.value) < 0.05 : have.text === want.text;
    if (same) return "match";
  }
  return compared ? "mismatch" : "unknown";
}

/** The supplier-order references (CF-20261210-01) written on the batch (document reference, title). */
export function orderRefsIn(...texts: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const t of texts) for (const m of String(t ?? "").toUpperCase().matchAll(/\bCF-\d{8}-\d{2,4}\b/g)) out.add(m[0]);
  return [...out];
}

/** A reception whose pairs may answer our supplier orders: ours, from a supplier, or naming one of our orders. */
export function receptionFromSupplier(batch: { flow: string | null; ownerKind: string | null }, refs: string[]): boolean {
  if (batch.ownerKind !== "OWN") return false;
  return batch.flow === "SUPPLIER" || (batch.flow === "OWN_STOCK" && refs.length > 0);
}

export type CandidateLine = {
  id: string;
  orderId: string;
  reference: string;
  lineNo: number;
  quantity: number;
  sizeLabel: string | null;
  supplierName: string;
  orderedAt: Date | null;
  createdAt: Date;
  /** Received by hand (« Marquer reçu (secours) ») with pairs not scanned yet: this scan is likely one of them. */
  byHand?: boolean;
};

/**
 * The lines this pair may go to, best first. Kept: a size that does not contradict the pair's, the batch's supplier
 * when it names one, and with `onlyNamed` (« Stock Resell », looked at only for the orders it names) those orders.
 * Order: the orders the batch names, then the lines received by hand, then the oldest order.
 */
export function rankCandidates(
  lines: CandidateLine[],
  hints: { sizes: SizeForm[]; supplierName?: string | null; refs?: string[]; onlyNamed?: boolean }
): CandidateLine[] {
  const named = new Set((hints.refs ?? []).map((r) => r.toUpperCase()));
  const isNamed = (l: CandidateLine) => named.has(l.reference.toUpperCase());
  const time = (d: Date | null) => (d ? d.getTime() : Number.POSITIVE_INFINITY);
  return lines
    .filter((l) => sizeVerdict(l.sizeLabel, hints.sizes) !== "mismatch" && sameSupplier(hints.supplierName, l.supplierName) && (!hints.onlyNamed || isNamed(l)))
    .sort(
      (a, b) =>
        Number(isNamed(b)) - Number(isNamed(a)) ||
        Number(Boolean(b.byHand)) - Number(Boolean(a.byHand)) ||
        time(a.orderedAt) - time(b.orderedAt) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.lineNo - b.lineNo
    );
}

/**
 * What taking this pair's receipt off does to its line: the pairs still scanned, and whether the line is expected
 * again. Only a line the scans had closed reopens (it carries the date of the scan that closed it, receipts carry
 * theirs); a line received by hand keeps its word and stays received.
 */
export function lineAfterUndo(
  line: { status: string; quantity: number; receivedAt: Date | null; receipts: { warehouseUnitId: string; receivedAt: Date }[] },
  unitId: string
): { scanned: number; reopen: boolean } {
  const closedAt = line.status === "RECEIVED" && line.receivedAt ? line.receivedAt.getTime() : null;
  const closedByScans = closedAt !== null && line.receipts.some((r) => r.receivedAt.getTime() === closedAt);
  const scanned = line.receipts.filter((r) => r.warehouseUnitId !== unitId).length;
  return { scanned, reopen: closedByScans && scanned < line.quantity };
}

// ───────────────────────────── Database ─────────────────────────────

/** The receipts table exists (the migration may not have run yet): checked again every 5 minutes while it does not. */
const tableSeen = new WeakMap<object, { ok: boolean; at: number }>();

async function receiptsInstalled(db: Db): Promise<boolean> {
  const seen = tableSeen.get(db);
  if (seen && (seen.ok || Date.now() - seen.at < 5 * 60_000)) return seen.ok;
  const rows = await db.$queryRaw<{ ok: string | null }[]>(Prisma.sql`SELECT to_regclass('"SupplierPurchaseOrderReceipt"')::text AS "ok"`);
  const ok = Boolean(rows[0]?.ok);
  tableSeen.set(db, { ok, at: Date.now() });
  return ok;
}

/**
 * The receipt and the undo of one pair, one after the other: both take this lock first, before the order's. An undo
 * waits for a receipt being written and then sees it; a receipt written after an undo sees the cancelled scan.
 */
async function lockPair(tx: Tx, unitId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`supplier-receipt:${unitId}`}))`);
}

type UnitFacts = {
  gtin: string | null;
  sizeLabel: string | null;
  sizeSystem: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  aliases: string[] | null;
  batchId: string | null;
  batchRef: string | null;
  flow: string | null;
  ownerKind: string | null;
  supplierName: string | null;
  sourceDocRef: string | null;
  title: string | null;
  /** The pair already has its receipt. */
  counted: boolean;
  /** Its scan was cancelled at the warehouse. */
  voided: boolean;
};

/** The pair's barcodes and sizes, its reception batch, whether it is counted already or cancelled, in one read. */
async function loadUnitFacts(db: Db, unitId: string, batchId: string | null): Promise<UnitFacts | null> {
  const rows = await db.$queryRaw<UnitFacts[]>(Prisma.sql`
    SELECT i."gtin", i."sizeLabel", i."sizeSystem", i."sizeEu", i."sizeUs",
           ARRAY(SELECT a."value" FROM "WarehouseItemAlias" a WHERE a."itemId" = i."id" AND a."namespace" = 'GTIN') AS "aliases",
           b."id" AS "batchId", b."reference" AS "batchRef", b."flow", b."ownerKind", b."supplierName", b."sourceDocRef", b."title",
           EXISTS (SELECT 1 FROM "SupplierPurchaseOrderReceipt" r WHERE r."warehouseUnitId" = u."id") AS "counted",
           EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'VOID_SCAN') AS "voided"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    LEFT JOIN "WarehouseBatch" b ON b."id" = COALESCE(u."originBatchId", ${batchId}::text)
    WHERE u."id" = ${unitId}`);
  return rows[0] ?? null;
}

type Receipt = { unitId: string; batchId: string | null; batchRef: string | null; actor: string | null; now: Date };
type Recorded = Extract<AutoReceiveOutcome, { status: "received" }> & { linked: boolean };
type RecordResult = Recorded | { status: "already" } | { status: "voided" } | null;

const plural = (n: number, word: string) => `${word}${n > 1 ? "s" : ""}`;

/**
 * Count the pair on this line, in one transaction behind the pair's lock and the order's (the same lock as every change
 * of the order, lib/supplierOrders/orders.ts): null when the line was closed or filled meanwhile (try the next one).
 */
async function recordOnLine(db: Db, lineId: string, orderId: string, r: Receipt): Promise<RecordResult> {
  return db.$transaction(async (tx): Promise<RecordResult> => {
    await lockPair(tx, r.unitId);
    // Read once the pair's lock is held: a scan cancelled meanwhile is seen here (its undo had nothing to take off).
    const locked = await tx.$queryRaw<{ id: string; voided: boolean }[]>(Prisma.sql`
      SELECT o."id", EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = ${r.unitId} AND m."type" = 'VOID_SCAN') AS "voided"
      FROM "SupplierPurchaseOrder" o WHERE o."id" = ${orderId} FOR UPDATE OF o`);
    if (!locked.length) return null;
    if (locked[0].voided) return { status: "voided" };
    const order = await tx.supplierPurchaseOrder.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        reference: true,
        status: true,
        history: true,
        lines: { select: { id: true, lineNo: true, status: true, quantity: true, orderBookUnitId: true, _count: { select: { receipts: true } } } },
      },
    });
    const line = order?.lines.find((l) => l.id === lineId);
    if (!order || !line) return null;
    const from = order.status as PoStatus;
    const scanned = line._count.receipts;
    // An open line of an order on its way, or a line received by hand whose pairs are not all scanned yet.
    const byHand = line.status === "RECEIVED";
    const takes = line.status === "OPEN" ? PO_ACTIVE.includes(from) : byHand && (PO_ACTIVE.includes(from) || from === "RECEIVED");
    if (!takes || scanned >= line.quantity) return null;

    // ON CONFLICT DO NOTHING on the pair's id: a pair already counted (here or on another line) is not counted again.
    const inserted = await tx.supplierPurchaseOrderReceipt.createMany({
      data: [{ orderId: order.id, lineId: line.id, warehouseUnitId: r.unitId, batchId: r.batchId, batchRef: r.batchRef, receivedBy: r.actor, receivedAt: r.now }],
      skipDuplicates: true,
    });
    if (!inserted.count) return { status: "already" };

    const received = scanned + 1;
    const lot = r.batchRef ? `, lot ${r.batchRef}` : "";
    const base = { status: "received" as const, orderId: order.id, reference: order.reference, lineId: line.id, lineNo: line.lineNo, received, quantity: line.quantity };
    if (byHand) {
      // Its pairs were said to be here (« Marquer reçu »): this scan is one of them. Nothing else changes.
      const note = `Ligne ${line.lineNo} : paire scannée, rattachée à la ligne reçue à la main (${received}/${line.quantity} ${plural(received, "scannée")})${lot}.`;
      await tx.supplierPurchaseOrder.update({ where: { id: order.id }, data: { history: withEntry(order.history, entry(r.now, r.actor, RECEIVE_AUTO, { from, to: from, note })) } });
      return { ...base, byHand: true, lineClosed: false, orderClosed: false, linked: false };
    }

    const lineClosed = received >= line.quantity;
    if (lineClosed) await tx.supplierPurchaseOrderLine.update({ where: { id: line.id }, data: { status: "RECEIVED", receivedAt: r.now } });
    const next = settledStatus(
      from,
      order.lines.map((l) => ({ status: (l.id === line.id && lineClosed ? "RECEIVED" : l.status) as LineStatus }))
    );
    const note = `Ligne ${line.lineNo} : ${received}/${line.quantity} ${plural(received, "reçue")}${lot}${next !== from ? " : commande reçue" : ""}.`;
    const data: Prisma.SupplierPurchaseOrderUpdateInput = { history: withEntry(order.history, entry(r.now, r.actor, RECEIVE_AUTO, { from, to: next, note })) };
    if (next !== from) {
      data.status = next;
      if (next === "RECEIVED") data.receivedAt = r.now;
    }
    await tx.supplierPurchaseOrder.update({ where: { id: order.id }, data });
    return { ...base, byHand: false, lineClosed, orderClosed: next === "RECEIVED" && from !== "RECEIVED", linked: Boolean(line.orderBookUnitId) };
  }, TX);
}

const logLine = (err: unknown): string => {
  const code = err instanceof Prisma.PrismaClientKnownRequestError ? `${err.code} ` : "";
  const lines = (err instanceof Error ? err.message : String(err))
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return `${code}${lines[lines.length - 1] ?? "unknown error"}`.slice(0, 300);
};

/** The work's answer, or `pending` once `waitMs` passed (the work then finishes on its own). */
async function bounded<T>(work: Promise<T>, waitMs: number, pending: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(pending), waitMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const LINE_SELECT = {
  id: true,
  orderId: true,
  lineNo: true,
  quantity: true,
  sizeLabel: true,
  _count: { select: { receipts: true } },
  order: { select: { reference: true, orderedAt: true, createdAt: true, supplier: { select: { name: true } } } },
} satisfies Prisma.SupplierPurchaseOrderLineSelect;
type LineRow = Prisma.SupplierPurchaseOrderLineGetPayload<{ select: typeof LINE_SELECT }>;

const candidate = (l: LineRow, byHand: boolean): CandidateLine => ({
  id: l.id,
  orderId: l.orderId,
  reference: l.order.reference,
  lineNo: l.lineNo,
  quantity: l.quantity,
  sizeLabel: l.sizeLabel,
  supplierName: l.order.supplier.name,
  orderedAt: l.order.orderedAt,
  createdAt: l.order.createdAt,
  byHand,
});

/** The matching and the writing; may throw (the caller below never does). */
export async function receiveOnSupplierOrder(db: Db, input: ReceivedUnitInput, now: Date = new Date()): Promise<AutoReceiveOutcome> {
  if (!input.unitId) return { status: "skipped", reason: "UNIT_NOT_FOUND" };
  if (!(await receiptsInstalled(db))) return { status: "skipped", reason: "NO_TABLES" };
  const facts = await loadUnitFacts(db, input.unitId, input.batchId ?? null);
  if (!facts) return { status: "skipped", reason: "UNIT_NOT_FOUND" };
  // The same pair told again (a replayed reception): it keeps its one receipt, no second line is looked for.
  if (facts.counted) return { status: "already" };
  if (facts.voided) return { status: "skipped", reason: "VOIDED" };
  const refs = orderRefsIn(facts.sourceDocRef, facts.title);
  if (!receptionFromSupplier(facts, refs)) return { status: "skipped", reason: "NOT_SUPPLIER_BATCH" };
  const gtins = gtinVariants([facts.gtin, ...(facts.aliases ?? []), input.gtin]);
  if (!gtins.length) return { status: "skipped", reason: "NO_GTIN" };

  // « Stock Resell » is looked at only because it names supplier orders: its pairs count for those orders alone.
  const onlyNamed = facts.flow === "OWN_STOCK";
  const named = onlyNamed ? { reference: { in: refs } } : {};
  const [open, byHand] = await Promise.all([
    db.supplierPurchaseOrderLine.findMany({
      where: { status: "OPEN", gtin: { in: gtins }, order: { status: { in: [...PO_ACTIVE] }, ...named } },
      select: LINE_SELECT,
      orderBy: [{ order: { orderedAt: "asc" } }, { lineNo: "asc" }],
      take: 50,
    }),
    // Marked received by hand lately: its pairs were said to be here, this scan may be one of them.
    db.supplierPurchaseOrderLine.findMany({
      where: {
        status: "RECEIVED",
        receivedAt: { gte: new Date(now.getTime() - BY_HAND_DAYS * DAY) },
        gtin: { in: gtins },
        order: { status: { in: [...PO_ACTIVE, "RECEIVED"] }, ...named },
      },
      select: LINE_SELECT,
      orderBy: [{ receivedAt: "desc" }],
      take: 50,
    }),
  ]);
  const sizes = [
    parseSize(facts.sizeLabel, facts.sizeSystem),
    parseSize(facts.sizeEu, "EU"),
    parseSize(facts.sizeUs, "US"),
    parseSize(input.size),
  ].filter((s): s is SizeForm => s !== null);
  const ranked = rankCandidates(
    [...open.map((l) => candidate(l, false)), ...byHand.filter((l) => l._count.receipts < l.quantity).map((l) => candidate(l, true))],
    { sizes, supplierName: facts.supplierName, refs, onlyNamed }
  );

  const receipt: Receipt = { unitId: input.unitId, batchId: facts.batchId ?? input.batchId ?? null, batchRef: facts.batchRef, actor: input.actor ?? null, now };
  for (const line of ranked.slice(0, MAX_TRIES)) {
    const done = await recordOnLine(db, line.id, line.orderId, receipt);
    if (!done) continue;
    if (done.status === "voided") return { status: "skipped", reason: "VOIDED" };
    if (done.status !== "received") return done;
    const { linked, ...outcome } = done;
    // The customer pair this line bought becomes « arrivée » in the order book, as after « Marquer reçu ».
    if (linked && outcome.lineClosed) {
      try {
        const { syncOrderToBook } = await import("./book");
        const book = await syncOrderToBook(db, outcome.orderId, input.actor ?? null, {}, now);
        if (book.errors.length) console.error(`[supplier-orders] ${outcome.reference}: order book not updated after the reception: ${book.errors.join(" ; ").slice(0, 300)}`);
      } catch (err) {
        console.error(`[supplier-orders] ${outcome.reference}: order book not updated after the reception: ${logLine(err)}`);
      }
    }
    return outcome;
  }
  return { status: "skipped", reason: "NO_LINE" };
}

/**
 * The listener of the warehouse reception (lib/warehouse/receiveHook.ts, plugged in by app/api/warehouse/[...path]/route.ts),
 * told right after the pair is created. Never throws: a failure is one log line and the line stays open. Waits `waitMs`
 * (2 s) at most.
 */
export async function closeSupplierLineFromReceivedUnit(db: Db, input: ReceivedUnitInput, opts: { now?: Date; waitMs?: number } = {}): Promise<AutoReceiveOutcome> {
  const work = receiveOnSupplierOrder(db, input, opts.now ?? new Date()).catch((err: unknown): AutoReceiveOutcome => {
    const message = logLine(err);
    console.error(`[supplier-orders] automatic reception skipped for pair ${input.unitId}: ${message}`);
    return { status: "error", message };
  });
  return bounded<AutoReceiveOutcome>(work, opts.waitMs ?? WAIT_MS, { status: "pending" });
}

// ───────────────────────────── A scan cancelled at the warehouse ─────────────────────────────

export type VoidedUnitInput = {
  /** WarehouseUnit.id of the pair whose scan was cancelled. */
  unitId: string;
  /** Who cancelled it (role), written in the order's history. */
  actor?: string | null;
};

export type UndoOutcome =
  | {
      status: "undone";
      orderId: string;
      reference: string;
      lineId: string;
      lineNo: number;
      /** Pairs of the line still scanned. */
      scanned: number;
      quantity: number;
      /** The scans had closed the line: it is expected again. */
      lineReopened: boolean;
      /** The order had become received: it is on its way again. */
      orderReopened: boolean;
    }
  /** No receipt for this pair: never counted on a supplier order, or already taken off. Nothing written. */
  | { status: "none" }
  | { status: "skipped"; reason: "NO_TABLES" | "UNIT_NOT_FOUND" }
  | { status: "error"; message: string }
  /** Still running when the warehouse stopped waiting: it finishes on its own. */
  | { status: "pending" };

/**
 * A pair's scan was cancelled at the warehouse (a box scanned twice is one pair): its receipt goes, the line counts one
 * pair less; the line, and the order, that this pair had closed are expected again, with one step in the order's
 * history. A line received by hand stays received. Keyed by the pair: a second call finds nothing and writes nothing.
 * May throw (the caller below never does).
 */
export async function undoReceiptOfVoidedUnit(db: Db, input: VoidedUnitInput, now: Date = new Date()): Promise<UndoOutcome> {
  if (!input.unitId) return { status: "skipped", reason: "UNIT_NOT_FOUND" };
  if (!(await receiptsInstalled(db))) return { status: "skipped", reason: "NO_TABLES" };
  const actor = input.actor ?? null;
  return db.$transaction(async (tx): Promise<UndoOutcome> => {
    // The pair's lock first, as its reception takes it: a reception still being counted finishes before this looks.
    await lockPair(tx, input.unitId);
    const receipt = await tx.supplierPurchaseOrderReceipt.findUnique({
      where: { warehouseUnitId: input.unitId },
      select: { id: true, orderId: true, lineId: true, batchRef: true },
    });
    if (!receipt) return { status: "none" };
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SupplierPurchaseOrder" WHERE "id" = ${receipt.orderId} FOR UPDATE`);
    const order = await tx.supplierPurchaseOrder.findUniqueOrThrow({
      where: { id: receipt.orderId },
      select: {
        id: true,
        reference: true,
        status: true,
        history: true,
        shippedAt: true,
        paidAt: true,
        lines: {
          where: { id: receipt.lineId },
          select: { id: true, lineNo: true, status: true, quantity: true, receivedAt: true, orderBookUnitId: true, receipts: { select: { warehouseUnitId: true, receivedAt: true } } },
        },
      },
    });
    const line = order.lines[0];
    if (!line) throw new Error(`line ${receipt.lineId} of the receipt not found`);
    const { scanned, reopen } = lineAfterUndo(line, input.unitId);

    await tx.supplierPurchaseOrderReceipt.delete({ where: { id: receipt.id } });
    if (reopen) await tx.supplierPurchaseOrderLine.update({ where: { id: line.id }, data: { status: "OPEN", receivedAt: null } });
    const from = order.status as PoStatus;
    const to = reopen && from === "RECEIVED" ? reopenedStatus(order) : from;

    const head = `Ligne ${line.lineNo} : réception annulée (scan annulé)${receipt.batchRef ? `, lot ${receipt.batchRef}` : ""}`;
    const tail =
      line.status === "RECEIVED" && !reopen
        ? " ; la ligne reste reçue (marquée à la main)."
        : ` : ${scanned}/${line.quantity} ${plural(scanned, "reçue")}${reopen ? ", ligne de nouveau attendue" : ""}${to !== from ? `, commande de nouveau « ${PO_STATUS_LABEL[to]} »` : ""}.` +
          // The order book only moves forward: the customer pair it said « arrivée » stays so until a person corrects it.
          (reopen && line.orderBookUnitId ? " La paire de la commande client reste « arrivée » dans le carnet : à corriger dans Commandes." : "");
    const data: Prisma.SupplierPurchaseOrderUpdateInput = { history: withEntry(order.history, entry(now, actor, RECEIVE_UNDONE, { from, to, note: head + tail })) };
    if (to !== from) {
      data.status = to;
      data.receivedAt = null;
    }
    await tx.supplierPurchaseOrder.update({ where: { id: order.id }, data });
    return {
      status: "undone",
      orderId: order.id,
      reference: order.reference,
      lineId: line.id,
      lineNo: line.lineNo,
      scanned,
      quantity: line.quantity,
      lineReopened: reopen,
      orderReopened: to !== from,
    };
  }, TX);
}

/**
 * The listener of a scan cancelled at the warehouse (lib/warehouse/receiveHook.ts, plugged in by
 * app/api/warehouse/[...path]/route.ts), told once the cancellation is committed. Never throws: a failure is one log
 * line and the receipt stays. Waits `waitMs` (2 s) at most.
 */
export async function undoSupplierReceiptOfVoidedUnit(db: Db, input: VoidedUnitInput, opts: { now?: Date; waitMs?: number } = {}): Promise<UndoOutcome> {
  const work = undoReceiptOfVoidedUnit(db, input, opts.now ?? new Date()).catch((err: unknown): UndoOutcome => {
    const message = logLine(err);
    console.error(`[supplier-orders] cancelled scan still counted on its supplier order for pair ${input.unitId}: ${message}`);
    return { status: "error", message };
  });
  return bounded<UndoOutcome>(work, opts.waitMs ?? WAIT_MS, { status: "pending" });
}
