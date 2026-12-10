import { Prisma, type PrismaClient } from "@prisma/client";
import { RECEIVE_AUTO, entry, withEntry } from "./history";
import { settledStatus } from "./status";
import { PO_ACTIVE, type LineStatus, type PoStatus } from "./types";

/**
 * Automatic reception (owner rule 2026-12-10: a scan updates the state by itself). A pair received at the warehouse
 * (lib/warehouse/batches.ts › receiveUnit, once the pair exists, tells lib/warehouse/receiveHook.ts; the warehouse API
 * route plugs this module in there) closes the supplier-order line it answers:
 *
 *   - only a pair that comes from a supplier and is ours: a reception « Fournisseur » owned by Resell, or « Stock
 *     Resell » whose document names a supplier order (CF-20261210-01). A depositor's pair never closes our order;
 *   - the line: OPEN, on an order sent and not settled (ORDERED, PAID, SHIPPED), the pair's barcode (any of its
 *     barcodes, leading zeros aside), a size that does not contradict the pair's, the batch's supplier when the batch
 *     names one; the order the batch names first, then the oldest order;
 *   - one receipt per pair, unique on the pair's warehouse id: a reception replayed, or the same pair counted again,
 *     never counts twice. The line is received once it has as many receipts as it ordered, the order once nothing is
 *     expected any more; the order book then hears it exactly as after « Marquer reçu ».
 *
 * It never breaks or slows the reception: it runs after the reception's own transaction, never throws (one log line
 * when it fails: the line stays open, « Marquer reçu (secours) » remains), and the scan waits for it 2 s at most
 * (past that it finishes on its own).
 */

type Db = PrismaClient;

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

export type SkipReason = "NO_TABLES" | "UNIT_NOT_FOUND" | "NOT_SUPPLIER_BATCH" | "NO_GTIN" | "NO_LINE";

export type AutoReceiveOutcome =
  | {
      status: "received";
      orderId: string;
      reference: string;
      lineId: string;
      lineNo: number;
      /** Pairs of the line received so far, this one included. */
      received: number;
      quantity: number;
      lineClosed: boolean;
      orderClosed: boolean;
    }
  /** This pair was already counted (the reception was replayed): nothing written. */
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

const fold = (s: string | null | undefined) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * The supplier the batch names is this supplier: same name, or one name holds the other as whole words (« Chine »
 * typed at the reception for « Fournisseur Chine »). A batch that names no supplier accepts any.
 */
export function sameSupplier(batchSupplier: string | null | undefined, supplierName: string | null | undefined): boolean {
  const a = fold(batchSupplier);
  if (!a) return true;
  const b = fold(supplierName);
  if (!b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 3 && ` ${long} `.includes(` ${short} `);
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
};

/** The lines this pair may close, best first: right size and supplier; the order the batch names, then the oldest. */
export function rankCandidates(lines: CandidateLine[], hints: { sizes: SizeForm[]; supplierName?: string | null; refs?: string[] }): CandidateLine[] {
  const named = new Set(hints.refs ?? []);
  const time = (d: Date | null) => (d ? d.getTime() : Number.POSITIVE_INFINITY);
  return lines
    .filter((l) => sizeVerdict(l.sizeLabel, hints.sizes) !== "mismatch" && sameSupplier(hints.supplierName, l.supplierName))
    .sort(
      (a, b) =>
        Number(named.has(b.reference.toUpperCase())) - Number(named.has(a.reference.toUpperCase())) ||
        time(a.orderedAt) - time(b.orderedAt) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.lineNo - b.lineNo
    );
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
};

/** The pair's barcodes and sizes and its reception batch, in one read. */
async function loadUnitFacts(db: Db, unitId: string, batchId: string | null): Promise<UnitFacts | null> {
  const rows = await db.$queryRaw<UnitFacts[]>(Prisma.sql`
    SELECT i."gtin", i."sizeLabel", i."sizeSystem", i."sizeEu", i."sizeUs",
           ARRAY(SELECT a."value" FROM "WarehouseItemAlias" a WHERE a."itemId" = i."id" AND a."namespace" = 'GTIN') AS "aliases",
           b."id" AS "batchId", b."reference" AS "batchRef", b."flow", b."ownerKind", b."supplierName", b."sourceDocRef", b."title"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    LEFT JOIN "WarehouseBatch" b ON b."id" = COALESCE(u."originBatchId", ${batchId}::text)
    WHERE u."id" = ${unitId}`);
  return rows[0] ?? null;
}

type Receipt = { unitId: string; batchId: string | null; batchRef: string | null; actor: string | null; now: Date };
type Recorded = Extract<AutoReceiveOutcome, { status: "received" }> & { linked: boolean };

/**
 * Count the pair on this line, in one transaction behind the same lock as every change of the order
 * (lib/supplierOrders/orders.ts): null when the line was closed or filled meanwhile (try the next one).
 */
async function recordOnLine(db: Db, lineId: string, orderId: string, r: Receipt): Promise<Recorded | { status: "already" } | null> {
  return db.$transaction(async (tx): Promise<Recorded | { status: "already" } | null> => {
    const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "SupplierPurchaseOrder" WHERE "id" = ${orderId} FOR UPDATE`);
    if (!locked.length) return null;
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
    if (!order || !line || !PO_ACTIVE.includes(order.status as PoStatus) || line.status !== "OPEN" || line._count.receipts >= line.quantity) return null;

    // ON CONFLICT DO NOTHING on the pair's id: a pair already counted (here or on another line) is not counted again.
    const inserted = await tx.supplierPurchaseOrderReceipt.createMany({
      data: [{ orderId: order.id, lineId: line.id, warehouseUnitId: r.unitId, batchId: r.batchId, batchRef: r.batchRef, receivedBy: r.actor, receivedAt: r.now }],
      skipDuplicates: true,
    });
    if (!inserted.count) return { status: "already" };

    const received = line._count.receipts + 1;
    const lineClosed = received >= line.quantity;
    if (lineClosed) await tx.supplierPurchaseOrderLine.update({ where: { id: line.id }, data: { status: "RECEIVED", receivedAt: r.now } });
    const from = order.status as PoStatus;
    const next = settledStatus(
      from,
      order.lines.map((l) => ({ status: (l.id === line.id && lineClosed ? "RECEIVED" : l.status) as LineStatus }))
    );
    const note = `Ligne ${line.lineNo} : ${received}/${line.quantity} reçue${received > 1 ? "s" : ""}${r.batchRef ? `, lot ${r.batchRef}` : ""}${next !== from ? " : commande reçue" : ""}.`;
    const data: Prisma.SupplierPurchaseOrderUpdateInput = { history: withEntry(order.history, entry(r.now, r.actor, RECEIVE_AUTO, { from, to: next, note })) };
    if (next !== from) {
      data.status = next;
      if (next === "RECEIVED") data.receivedAt = r.now;
    }
    await tx.supplierPurchaseOrder.update({ where: { id: order.id }, data });
    return {
      status: "received",
      orderId: order.id,
      reference: order.reference,
      lineId: line.id,
      lineNo: line.lineNo,
      received,
      quantity: line.quantity,
      lineClosed,
      orderClosed: next === "RECEIVED" && from !== "RECEIVED",
      linked: Boolean(line.orderBookUnitId),
    };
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

/** The matching and the writing; may throw (the caller below never does). */
export async function receiveOnSupplierOrder(db: Db, input: ReceivedUnitInput, now: Date = new Date()): Promise<AutoReceiveOutcome> {
  if (!input.unitId) return { status: "skipped", reason: "UNIT_NOT_FOUND" };
  if (!(await receiptsInstalled(db))) return { status: "skipped", reason: "NO_TABLES" };
  const facts = await loadUnitFacts(db, input.unitId, input.batchId ?? null);
  if (!facts) return { status: "skipped", reason: "UNIT_NOT_FOUND" };
  const refs = orderRefsIn(facts.sourceDocRef, facts.title);
  if (!receptionFromSupplier(facts, refs)) return { status: "skipped", reason: "NOT_SUPPLIER_BATCH" };
  const gtins = gtinVariants([facts.gtin, ...(facts.aliases ?? []), input.gtin]);
  if (!gtins.length) return { status: "skipped", reason: "NO_GTIN" };

  const rows = await db.supplierPurchaseOrderLine.findMany({
    where: { status: "OPEN", gtin: { in: gtins }, order: { status: { in: [...PO_ACTIVE] } } },
    select: {
      id: true,
      orderId: true,
      lineNo: true,
      quantity: true,
      sizeLabel: true,
      order: { select: { reference: true, orderedAt: true, createdAt: true, supplier: { select: { name: true } } } },
    },
    orderBy: [{ order: { orderedAt: "asc" } }, { lineNo: "asc" }],
    take: 50,
  });
  const sizes = [
    parseSize(facts.sizeLabel, facts.sizeSystem),
    parseSize(facts.sizeEu, "EU"),
    parseSize(facts.sizeUs, "US"),
    parseSize(input.size),
  ].filter((s): s is SizeForm => s !== null);
  const ranked = rankCandidates(
    rows.map((l) => ({
      id: l.id,
      orderId: l.orderId,
      reference: l.order.reference,
      lineNo: l.lineNo,
      quantity: l.quantity,
      sizeLabel: l.sizeLabel,
      supplierName: l.order.supplier.name,
      orderedAt: l.order.orderedAt,
      createdAt: l.order.createdAt,
    })),
    { sizes, supplierName: facts.supplierName, refs }
  );

  const receipt: Receipt = { unitId: input.unitId, batchId: facts.batchId ?? input.batchId ?? null, batchRef: facts.batchRef, actor: input.actor ?? null, now };
  for (const line of ranked.slice(0, MAX_TRIES)) {
    const done = await recordOnLine(db, line.id, line.orderId, receipt);
    if (!done) continue;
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<AutoReceiveOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ status: "pending" }), opts.waitMs ?? WAIT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
