/** Takes the units we do not have off an invoice about to be written (see invoiceHoldRules.ts). */
import type { GalaxusOrderLine } from "@prisma/client";
import { getInvoicedQuantitiesByOrderLineId, invoiceLineNetAmount, matchPayloadItemToOrderLineId, type CustomInvoiceLineLike } from "./invoiceCoverage";
import { loadInvoiceFacts } from "./invoiceHold";
import { invoicableQty, type HeldLine, type InvoiceLineFacts } from "./invoiceHoldRules";

/** Order lines of a standard invoice. `lines[].quantity` is the quantity about to be billed. */
export function holdOutgoingLines(
  lines: GalaxusOrderLine[],
  orderLines: GalaxusOrderLine[],
  invoiced: Map<string, number>,
  facts: Map<string, InvoiceLineFacts>
): { lines: GalaxusOrderLine[]; held: HeldLine[] } {
  const kept: GalaxusOrderLine[] = [];
  const held: HeldLine[] = [];
  for (const line of lines) {
    const asked = Number(line.quantity);
    const f = facts.get(line.id);
    const qty = invoicableQty(asked, invoiced.get(line.id) ?? 0, f);
    if (qty < asked) held.push({ productName: line.productName, size: line.size, quantity: asked - qty, blocker: f!.blocker! });
    if (qty === asked) kept.push(line);
    else if (qty > 0) {
      const original = orderLines.find((l) => l.id === line.id) ?? line;
      kept.push({ ...line, quantity: qty, lineNetAmount: invoiceLineNetAmount(original, qty) } as unknown as GalaxusOrderLine);
    }
  }
  return { lines: kept, held };
}

/**
 * Hand-typed lines of a custom invoice. A line that names no line of the order (wrong delivery, other article)
 * cannot be checked and goes as typed.
 */
export function holdCustomLines<T extends CustomInvoiceLineLike & { lineNetAmount?: number | null }>(
  lines: T[],
  orderLines: GalaxusOrderLine[],
  invoiced: Map<string, number>,
  facts: Map<string, InvoiceLineFacts>
): { lines: T[]; held: HeldLine[] } {
  const kept: T[] = [];
  const held: HeldLine[] = [];
  const used = new Map(invoiced);
  for (const line of lines) {
    const id = orderLines.some((l) => l.id === line.orderLineId) ? String(line.orderLineId) : matchPayloadItemToOrderLineId(line, orderLines);
    const order = orderLines.find((l) => l.id === id);
    if (!order) {
      kept.push(line);
      continue;
    }
    const asked = Number(line.quantity);
    const f = facts.get(order.id);
    const qty = invoicableQty(asked, used.get(order.id) ?? 0, f);
    used.set(order.id, (used.get(order.id) ?? 0) + qty);
    if (qty < asked) held.push({ productName: order.productName, size: order.size, quantity: asked - qty, blocker: f!.blocker! });
    if (qty === asked) kept.push(line);
    else if (qty > 0) kept.push({ ...line, quantity: qty, lineNetAmount: null });
  }
  return { lines: kept, held };
}

type Order = { id: string; lines: GalaxusOrderLine[] };

export async function holdForOrder(order: Order, lines: GalaxusOrderLine[]) {
  const [invoiced, facts] = await Promise.all([getInvoicedQuantitiesByOrderLineId(order.id, order.lines), loadInvoiceFacts(order.id)]);
  return holdOutgoingLines(lines, order.lines, invoiced, facts);
}

export async function holdCustomForOrder<T extends CustomInvoiceLineLike & { lineNetAmount?: number | null }>(order: Order, lines: T[]) {
  const [invoiced, facts] = await Promise.all([getInvoicedQuantitiesByOrderLineId(order.id, order.lines), loadInvoiceFacts(order.id)]);
  return holdCustomLines(lines, order.lines, invoiced, facts);
}
