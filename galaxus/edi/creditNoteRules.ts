/**
 * Credit notes (Théo 2026-12-15): a position cancelled after we invoiced it is credited back. Galaxus takes no
 * credit note through EDI: a PDF goes by mail to its accounting, deducted 35 days after its date
 * (Partner Help Center, « What is an Invoice or a Credit Note Request? »).
 */

export type CreditLine = {
  id: string;
  productName: string;
  sku: string | null;
  gtin: string | null;
  vatRate: number;
  unitNetPrice: number;
  /** The position no longer exists: line closed, or order cancelled. */
  dead: boolean;
  /** Units that left, or sit in a shipment: never credited here. */
  gone: number;
};

export type SentInvoice = { number: string; date: Date; deliveryCharge: number; items: Array<{ orderLineId: string; quantity: number }> };

export type CreditItem = { orderLineId: string; productName: string; sku: string | null; gtin: string | null; quantity: number; unitNetPrice: number; vatRate: number; net: number; vat: number; invoiceNumber: string; invoiceDate: Date };

export type CreditDue = { items: CreditItem[]; freight: Array<{ invoiceNumber: string; net: number; vat: number; vatRate: number }>; net: number; vat: number; gross: number };

const round = (n: number) => Math.round(n * 100) / 100;

/** What is owed back on one order, given what was already credited per line; null when nothing is. */
export function creditDue(lines: CreditLine[], invoices: SentInvoice[], credited: Map<string, number>): CreditDue | null {
  const items: CreditItem[] = [];
  const freight: CreditDue["freight"] = [];
  const oldestFirst = [...invoices].sort((a, b) => a.date.getTime() - b.date.getTime());
  // Units of a line that are billed and must stay billed, then units already credited, fill the oldest invoices first.
  const skip = new Map(lines.map((l) => [l.id, (l.dead ? l.gone : Number.POSITIVE_INFINITY) + (credited.get(l.id) ?? 0)]));
  for (const invoice of oldestFirst) {
    const billed = invoice.items.reduce((a, i) => a + i.quantity, 0);
    let back = 0;
    const own: CreditItem[] = [];
    for (const item of invoice.items) {
      const line = lines.find((l) => l.id === item.orderLineId);
      if (!line) continue;
      const kept = Math.min(item.quantity, skip.get(line.id) ?? 0);
      skip.set(line.id, (skip.get(line.id) ?? 0) - kept);
      const quantity = item.quantity - kept;
      if (quantity <= 0) continue;
      back += quantity;
      const net = round(quantity * line.unitNetPrice);
      own.push({ orderLineId: line.id, productName: line.productName, sku: line.sku, gtin: line.gtin, quantity, unitNetPrice: line.unitNetPrice, vatRate: line.vatRate, net, vat: round((net * line.vatRate) / 100), invoiceNumber: invoice.number, invoiceDate: invoice.date });
    }
    items.push(...own);
    // The freight goes back with the invoice only when nothing of that invoice stays billed.
    if (own.length && back === billed && invoice.deliveryCharge > 0) {
      const vatRate = own[0].vatRate;
      freight.push({ invoiceNumber: invoice.number, net: round(invoice.deliveryCharge), vat: round((invoice.deliveryCharge * vatRate) / 100), vatRate });
    }
  }
  if (!items.length) return null;
  const net = round([...items, ...freight].reduce((a, i) => a + i.net, 0));
  const vat = round([...items, ...freight].reduce((a, i) => a + i.vat, 0));
  return { items, freight, net, vat, gross: round(net + vat) };
}
