/**
 * Finds cancelled positions we had invoiced, writes the credit note PDF, mails it to Galaxus accounting and
 * records it on the order (status event CREDIT_NOTE), so a unit is credited once. Runs in worker-ops-background
 * only, when GALAXUS_CREDIT_NOTES=1. Cancellations older than GALAXUS_CREDIT_NOTES_SINCE are left to a person.
 */
import { prisma } from "@/app/lib/prisma";
import { GALAXUS_SUPPLIER_ADDRESS_LINES, GALAXUS_SUPPLIER_EMAIL, GALAXUS_SUPPLIER_NAME, GALAXUS_SUPPLIER_VAT_ID } from "@/galaxus/config";
import { renderPdfFromHtml } from "@/galaxus/documents/renderers/playwrightRenderer";
import { baseStyles } from "@/galaxus/documents/templates/styles";
import { computeShipmentCoverageForOrders, loadDelrShipmentIdsForOrders, loadShipmentItemsForOrders } from "@/galaxus/warehouse/shipmentLineCoverage";
import { creditDue, type CreditDue, type CreditLine, type SentInvoice } from "./creditNoteRules";

export const CREDIT_NOTE_EVENT = "CREDIT_NOTE";
const DEFAULT_SINCE = "2026-12-15T00:00:00Z";

type Recorded = { number?: string; items?: Array<{ orderLineId: string; quantity: number }> };

/** Orders where a position died since `since`. */
export async function deadOrderIds(since: Date): Promise<string[]> {
  const [lines, orders] = await Promise.all([
    prisma.galaxusOrderLine.findMany({ where: { closedAt: { gte: since } }, select: { orderId: true } }),
    prisma.galaxusOrder.findMany({ where: { cancelledAt: { gte: since } }, select: { id: true } }),
  ]);
  return [...new Set([...lines.map((l) => l.orderId), ...orders.map((o) => o.id)])];
}

export async function creditDueForOrder(orderId: string, since: Date): Promise<{ galaxusOrderId: string; orderNumber: string | null; due: CreditDue; notes: number } | null> {
  const invoiceFiles = await prisma.galaxusEdiFile.findMany({ where: { orderId, direction: "OUT", docType: "INVO", status: "uploaded" } });
  if (!invoiceFiles.length) return null;
  const order = await prisma.galaxusOrder.findUnique({ where: { id: orderId }, include: { lines: true } });
  if (!order) return null;
  const [delrIds, items, events] = await Promise.all([
    loadDelrShipmentIdsForOrders([order.id], [order.galaxusOrderId]),
    loadShipmentItemsForOrders([order.id]),
    prisma.orderStatusEvent.findMany({ where: { orderId, type: CREDIT_NOTE_EVENT } }),
  ]);
  const coverage = computeShipmentCoverageForOrders([{ id: order.id, galaxusOrderId: order.galaxusOrderId, lines: order.lines }] as never, items as never, delrIds);
  const lines: CreditLine[] = order.lines.map((l) => ({
    id: l.id,
    productName: l.productName,
    sku: l.supplierSku,
    gtin: l.gtin,
    vatRate: Number(l.vatRate),
    unitNetPrice: Number(l.unitNetPrice),
    // Only what died since `since`: an older cancellation in the same order may already be settled.
    dead: (l.closedAt ?? order.cancelledAt ?? new Date(0)) >= since,
    gone: l.warehouseMarkedShippedAt ? l.quantity : Number(coverage[l.id]?.shipped ?? 0) + Number(coverage[l.id]?.reserved ?? 0),
  }));
  const invoices: SentInvoice[] = invoiceFiles.map((f) => {
    const p = (f.payloadJson ?? {}) as { rawXml?: string; deliveryCharge?: number | null; items?: Array<{ orderLineId?: string | null; quantity?: unknown }> };
    return {
      number: p.rawXml?.match(/<INVOICE_ID>([^<]+)</)?.[1] ?? f.filename,
      date: f.createdAt,
      deliveryCharge: Number(p.deliveryCharge ?? 0),
      items: (p.items ?? []).filter((i) => i.orderLineId).map((i) => ({ orderLineId: String(i.orderLineId), quantity: Number(i.quantity ?? 0) })),
    };
  });
  const credited = new Map<string, number>();
  for (const e of events) for (const i of (e.payloadJson as Recorded | null)?.items ?? []) credited.set(i.orderLineId, (credited.get(i.orderLineId) ?? 0) + i.quantity);
  const due = creditDue(lines, invoices, credited);
  return due ? { galaxusOrderId: order.galaxusOrderId, orderNumber: order.orderNumber, due, notes: events.length } : null;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const money = (n: number) => new Intl.NumberFormat("de-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
const day = (d: Date) => d.toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Zurich" });

export function creditNoteHtml(number: string, date: Date, galaxusOrderId: string, orderNumber: string | null, due: CreditDue): string {
  const row = (article: string, text: string, qty: number, vatRate: number, vat: number, unit: number, net: number) =>
    `<tr><td class="nowrap">${article}</td><td>${text}</td><td class="right">-${qty}</td><td class="right">${vatRate.toFixed(1)}%</td><td class="right">-${money(vat)}</td><td class="right">-${money(unit)}</td><td class="right">-${money(net)}</td></tr>`;
  const rows = [
    ...due.items.map((i) => row(esc(i.sku ?? ""), `<strong>${esc(i.productName)}</strong><div class="small muted">GTIN: ${esc(i.gtin ?? "")}</div><div class="small muted">Ref. invoice: ${esc(i.invoiceNumber)} (${day(i.invoiceDate)})</div>`, i.quantity, i.vatRate, i.vat, i.unitNetPrice, i.net)),
    ...due.freight.map((f) => row("FREIGHT", `<strong>Freight</strong><div class="small muted">Ref. invoice: ${esc(f.invoiceNumber)}</div>`, 1, f.vatRate, f.vat, f.net, f.net)),
  ].join("");
  return `<!doctype html><html><head><meta charset="utf-8" /><style>${baseStyles}</style></head><body>
<div class="row mb16">
  <div class="col"><div class="muted small mb8"><strong>Invoice address</strong></div><div class="box"><div><strong>Digitec Galaxus AG</strong></div><div class="small">Accounting<br>Pfingstweidstrasse 60b<br>8005 Zürich<br>Switzerland</div><div class="small">VAT/UID: CHE-109.049.266 MWST</div></div></div>
  <div class="col"><div class="muted small mb8"><strong>Supplier</strong></div><div class="box"><div><strong>${esc(GALAXUS_SUPPLIER_NAME)}</strong></div><div class="small">${GALAXUS_SUPPLIER_ADDRESS_LINES.join("<br>")}</div><div class="small">${esc(GALAXUS_SUPPLIER_EMAIL ?? "")}<br>VAT/UID: ${esc(GALAXUS_SUPPLIER_VAT_ID ?? "")}</div></div></div>
</div>
<div class="row mb12">
  <div class="col"><div class="title">Credit note / Avoir</div><div class="small muted">Cancelled position, not delivered.</div></div>
  <div class="col right"><div><strong>Credit note no.:</strong> ${esc(number)}</div><div><strong>Date:</strong> ${day(date)}</div><div><strong>Currency:</strong> CHF</div><div><strong>Order:</strong> ${esc(galaxusOrderId)}</div>${orderNumber ? `<div><strong>Customer order:</strong> ${esc(orderNumber)}</div>` : ""}</div>
</div>
<table class="mb16"><thead><tr><th class="w-art">Article no.</th><th class="w-desc">Description</th><th class="w-qty right">Quantity</th><th class="w-vat right">VAT rate %</th><th class="w-vatamt right">VAT amount</th><th class="w-unit right">Net price</th><th class="w-line right">Net sum (CHF)</th></tr></thead><tbody>${rows}</tbody></table>
<table class="totals">
<tr><td class="label right"><strong>Subtotal credit (CHF):</strong></td><td class="right nowrap">-${money(due.net)}</td></tr>
<tr><td class="label right"><strong>VAT (CHF):</strong></td><td class="right nowrap">-${money(due.vat)}</td></tr>
<tr><td class="label right strong"><strong>Total gross credit (CHF):</strong></td><td class="right nowrap strong"><strong>-${money(due.gross)}</strong></td></tr>
</table>
<div class="footer">Please deduct CHF ${money(due.gross)} from the next payout.</div>
</body></html>`;
}

async function mail(number: string, galaxusOrderId: string, gross: number, pdf: Buffer): Promise<string> {
  const token = process.env.POSTMARK_SERVER_TOKEN?.trim();
  const from = process.env.POSTMARK_FROM_EMAIL?.trim();
  if (!token || !from) throw new Error("Postmark is not configured");
  const to = process.env.GALAXUS_CREDIT_NOTE_TO?.trim() || "accounting@digitecgalaxus.ch";
  const res = await fetch("https://api.postmarkapp.com/email", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "X-Postmark-Server-Token": token },
    body: JSON.stringify({
      From: from,
      To: to,
      // Our own copy of everything that leaves.
      Bcc: process.env.GALAXUS_CREDIT_NOTE_BCC?.trim() || from,
      Subject: `Credit note ${number} - order ${galaxusOrderId} - ${GALAXUS_SUPPLIER_NAME}`,
      TextBody: `Dear Galaxus accounting team,\n\nPlease find attached our credit note ${number} (CHF ${money(gross)}) for cancelled positions of order ${galaxusOrderId}.\n\nKind regards\n${GALAXUS_SUPPLIER_NAME}`,
      MessageStream: process.env.POSTMARK_MESSAGE_STREAM?.trim() || "outbound",
      Attachments: [{ Name: `${number}.pdf`, Content: pdf.toString("base64"), ContentType: "application/pdf" }],
    }),
  });
  if (!res.ok) throw new Error(`Postmark ${res.status}: ${(await res.text()).slice(0, 150)}`);
  return to;
}

/** The claim is written before the mail leaves: a crash in between costs a missing mail, never a double credit. */
export async function sendCreditNote(orderId: string, since: Date, now = new Date()): Promise<string | null> {
  const found = await creditDueForOrder(orderId, since);
  if (!found) return null;
  const { due, galaxusOrderId } = found;
  const number = `GCN-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${galaxusOrderId}${found.notes ? `-${found.notes + 1}` : ""}`;
  const pdf = await renderPdfFromHtml({ html: creditNoteHtml(number, now, galaxusOrderId, found.orderNumber, due), format: "A4" });
  const payload = { number, gross: due.gross, items: due.items.map((i) => ({ orderLineId: i.orderLineId, quantity: i.quantity })) };
  const claim = await prisma.orderStatusEvent.create({ data: { orderId, source: "galaxus-credit-note", type: CREDIT_NOTE_EVENT, payloadJson: { ...payload, status: "SENDING" } } });
  try {
    const to = await mail(number, galaxusOrderId, due.gross, pdf);
    await prisma.orderStatusEvent.update({ where: { id: claim.id }, data: { payloadJson: { ...payload, status: "SENT", to } } });
  } catch (err) {
    await prisma.orderStatusEvent.delete({ where: { id: claim.id } });
    throw err;
  }
  return number;
}

export function startCreditNoteLoop(): void {
  if (process.env.GALAXUS_CREDIT_NOTES !== "1") {
    console.info("[galaxus-credit] off (set GALAXUS_CREDIT_NOTES=1 to mail a credit note for cancelled, already invoiced positions)");
    return;
  }
  const since = new Date(process.env.GALAXUS_CREDIT_NOTES_SINCE || DEFAULT_SINCE);
  const tick = async () => {
    try {
      for (const orderId of await deadOrderIds(since)) {
        const number = await sendCreditNote(orderId, since).catch((err) => {
          console.error("[galaxus-credit] not sent", orderId, err instanceof Error ? err.message : String(err));
          return null;
        });
        if (number) console.info("[galaxus-credit] sent", number);
      }
    } catch (err) {
      console.error("[galaxus-credit] failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), 10 * 60_000).unref?.();
    }
  };
  setTimeout(() => void tick(), 2 * 60_000).unref?.();
}
