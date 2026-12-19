import { prisma } from "@/app/lib/prisma";
import { CREDIT_NOTE_ACTION, SETTLED_MODE } from "./galaxusCreditNote";
import { loadGalaxusFilesByIds, type GalaxusFile } from "./galaxusFile";

/**
 * The Galaxus orders on which a credit note is still owed (invoiced to Galaxus, then cancelled or come back), for
 * the SAV to work through. Read-only. The amount of each is the one of the order file (creditNoteQuote), so the list
 * and the file never disagree. Galaxus deducts a credit note about 35 days after it receives it: oldest invoice first.
 */

export type CreditDueRow = {
  galaxusOrderId: string;
  orderNumber: string;
  customer: string;
  gross: number;
  invoices: string[];
  /** Date of the oldest invoice concerned. */
  invoicedAt: string | null;
  articles: string;
  cameBack: boolean;
  /** Part of the order was delivered: only the cancelled articles are credited. */
  partial: boolean;
  /** A credit note already made and not downloaded yet, if any. */
  waiting: boolean;
};

export type CreditDueList = { at: string; rows: CreditDueRow[]; total: number; made: { count: number; amount: number }; settled: { count: number; amount: number } };

let cache: { at: number; value: CreditDueList } | null = null;
const CACHE_MS = 60_000;

/** Ids of the orders that can owe a credit note: an invoice went out, and something was cancelled or came back. */
async function candidateIds(): Promise<string[]> {
  const invoiced = await prisma.galaxusOrder.findMany({
    where: { ediFiles: { some: { direction: "OUT", docType: "INVO", status: "uploaded" } } },
    select: { id: true, galaxusOrderId: true, orderNumber: true, cancelledAt: true, lines: { select: { closedAt: true } } },
  });
  // Real Galaxus orders only: the test orders of the EDI checks (GX-TEST-…) are not a debt.
  const byId = new Map(invoiced.filter((o) => /^\d{6,12}$/.test(o.galaxusOrderId)).map((o) => [o.id, o]));
  const ids = new Set<string>();
  for (const o of invoiced) if (byId.has(o.id) && (o.cancelledAt || o.lines.some((l) => l.closedAt))) ids.add(o.id);
  // Units the supplier side cancelled, and parcels that came back (read whole, then matched here: no huge IN lists).
  const dead = await prisma.orderBookUnit.findMany({ where: { state: "CANCELLED", channel: { startsWith: "GALAXUS" } }, distinct: ["orderKey"], select: { orderKey: true } });
  for (const u of dead) if (byId.has(u.orderKey)) ids.add(u.orderKey);
  const names = new Map<string, string>();
  for (const o of invoiced) if (byId.has(o.id)) for (const n of [o.galaxusOrderId, o.orderNumber]) if (n) names.set(n, o.id);
  const back = await prisma.marketplaceReturn.findMany({ where: { platform: "galaxus" }, select: { externalOrderId: true } });
  for (const r of back) {
    const id = names.get(r.externalOrderId);
    if (id) ids.add(id);
  }
  return Array.from(ids);
}

export function rowOf(f: GalaxusFile, waiting: boolean): CreditDueRow | null {
  const q = f.assessment.creditNote;
  if (!q) return null;
  const at = f.invoices.filter((i) => i.number && q.invoices.includes(i.number)).map((i) => i.at).sort()[0] ?? f.invoices.map((i) => i.at).sort()[0] ?? null;
  const delivered = f.lines.some((l) => l.shipped > 0) && !f.returns.length;
  return {
    galaxusOrderId: f.galaxusOrderId,
    orderNumber: f.orderNumber,
    customer: f.customer,
    gross: q.gross,
    invoices: q.invoices,
    invoicedAt: at,
    articles: q.lines.map((l) => `${l.quantity} × ${l.title}${l.size ? ` (${l.size})` : ""}`).join(", "),
    cameBack: f.returns.length > 0,
    partial: delivered,
    waiting,
  };
}

export async function listGalaxusCreditDue(opts: { fresh?: boolean } = {}): Promise<CreditDueList> {
  if (!opts.fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const [ids, journal, open] = await Promise.all([
    candidateIds(),
    prisma.savAction.findMany({ where: { action: CREDIT_NOTE_ACTION, status: "DONE" }, select: { mode: true, amount: true } }),
    prisma.savRequest.findMany({ where: { action: CREDIT_NOTE_ACTION, status: "APPROVED" }, select: { orderName: true } }),
  ]);
  const waitingNames = new Set(open.map((r) => r.orderName.replace(/^#/, "")));
  const files = await loadGalaxusFilesByIds(ids);
  const rows = files
    .map((f) => rowOf(f, waitingNames.has(f.galaxusOrderId) || waitingNames.has(f.orderNumber)))
    .filter((r): r is CreditDueRow => r !== null)
    .sort((a, b) => String(a.invoicedAt ?? "").localeCompare(String(b.invoicedAt ?? "")));
  const sum = (mode: (m: string | null) => boolean) => journal.filter((j) => mode(j.mode)).reduce((n, j) => n + Number(j.amount ?? 0), 0);
  const value: CreditDueList = {
    at: new Date().toISOString(),
    rows,
    total: Math.round(rows.reduce((n, r) => n + r.gross, 0) * 100) / 100,
    made: { count: journal.filter((j) => j.mode !== SETTLED_MODE).length, amount: Math.round(sum((m) => m !== SETTLED_MODE) * 100) / 100 },
    settled: { count: journal.filter((j) => j.mode === SETTLED_MODE).length, amount: Math.round(sum((m) => m === SETTLED_MODE) * 100) / 100 },
  };
  cache = { at: Date.now(), value };
  return value;
}

/** Forget the list (a credit note was just made or noted settled). */
export function forgetCreditDue() {
  cache = null;
}
