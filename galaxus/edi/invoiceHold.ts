/** Reads, for one Galaxus order, what invoiceHoldRules.ts needs. Read-only. */
import { prisma } from "@/app/lib/prisma";
import { computeShipmentCoverageForOrders, loadDelrShipmentIdsForOrders, loadShipmentItemsForOrders } from "@/galaxus/warehouse/shipmentLineCoverage";
import { isScrapedStockStale, supplierStockMaxAgeDaysFor } from "@/inventory/availableStock";
import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { SCRAPER_SUPPLIER_KEYS } from "@/inventory/supplierStock/types";
import { gtinCodeKey } from "@/lib/orderbook/rules";
import { gtinSpellings, stockxLanes } from "@/lib/orderbook/bestSource";
import { loadShelf } from "@/lib/orderbook/shelf";
import { supplierKeyOf } from "@/lib/profitability";
import { MAX_LOSS_PCT } from "@/lib/stockxAutoCheckout/types";
import { priceBlocker, type InvoiceBlocker, type InvoiceLineFacts } from "./invoiceHoldRules";

/** The buyer's own answer (live StockX price) beats the catalogue for this long. */
const VERDICT_FRESH_MS = 72 * 3_600_000;
const SECURED_STATES = ["BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED", "LABELLED", "HANDED_OVER", "CONFIRMED", "DELIVERED"];
const CANCELLED_BUY = /CANCEL|REFUND/i;

type Line = { id: string; gtin: string | null; supplierVariantId: string | null; unitNetPrice: unknown };

/** Cheapest price asked today by a supplier that has the article in stock. */
export async function cheapestOffer(line: Line): Promise<number | null> {
  const spellings = line.gtin ? gtinSpellings(line.gtin) : [];
  const where = [...(spellings.length ? [{ gtin: { in: spellings } }] : []), ...(line.supplierVariantId ? [{ supplierVariantId: line.supplierVariantId }] : [])];
  if (!where.length) return null;
  const rows = await prisma.supplierVariant.findMany({ where: { OR: where } });
  const now = new Date();
  const prices: number[] = [];
  for (const row of rows) {
    const key = supplierKeyOf(row.supplierVariantId, row.providerKey) ?? "?";
    const stockx = key === "stx";
    // A StockX row locked by hand has a frozen ask count and price: it says nothing about today.
    if (stockx && row.manualLock) continue;
    if (!row.manualLock && SCRAPER_SUPPLIER_KEYS.has(key) && isScrapedStockStale(row.lastSyncAt, now, supplierStockMaxAgeDaysFor(key))) continue;
    const stock = stockx ? row.stock : (resolveManualLockStock({ manualLock: row.manualLock, manualStock: row.manualStock, supplierVariantId: row.supplierVariantId, providerKey: row.providerKey }) ?? row.stock);
    if (!(Number(stock) > 0)) continue;
    const asked = stockx ? stockxLanes(row as never).map((l) => l.priceChf) : [Number(row.price)];
    prices.push(...asked.filter((p) => p > 0));
  }
  return prices.length ? Math.min(...prices) : null;
}

export async function loadInvoiceFacts(orderDbId: string): Promise<Map<string, InvoiceLineFacts>> {
  const order = await prisma.galaxusOrder.findUnique({
    where: { id: orderDbId },
    include: { lines: { include: { stockxMatches: true, externalBuys: { where: { cancelledAt: null } } } } },
  });
  const out = new Map<string, InvoiceLineFacts>();
  if (!order) return out;
  const lineIds = order.lines.map((l) => l.id);
  const [delrIds, items, booked, shelf, verdicts] = await Promise.all([
    loadDelrShipmentIdsForOrders([order.id], [order.galaxusOrderId]),
    loadShipmentItemsForOrders([order.id]),
    prisma.orderBookUnit.findMany({ where: { channel: { in: ["GALAXUS_DIRECT", "GALAXUS_WAREHOUSE"] }, lineRef: { in: lineIds }, state: { in: SECURED_STATES } }, select: { lineRef: true, unitIndex: true } }),
    loadShelf(prisma as never, order.lines.map((l) => ({ gtin: l.gtin }))),
    prisma.buyerLineVerdict.findMany({
      where: { lineKey: { in: order.lines.flatMap((l) => Array.from({ length: l.quantity }, (_, i) => `galaxus:${l.id}:${i}`)) }, decidedAt: { gte: new Date(Date.now() - VERDICT_FRESH_MS) } },
      orderBy: { decidedAt: "desc" },
      select: { lineKey: true, status: true },
    }),
  ]);
  const coverage = computeShipmentCoverageForOrders(
    [{ id: order.id, galaxusOrderId: order.galaxusOrderId, lines: order.lines }] as never,
    items as never,
    delrIds
  );
  const orderDead = Boolean(order.cancelledAt || (order as { cancelConfirmedAt?: Date | null }).cancelConfirmedAt);

  for (const line of order.lines) {
    const quantity = Number(line.quantity);
    const shipped = line.warehouseMarkedShippedAt ? quantity : Math.min(quantity, Number(coverage[line.id]?.shipped ?? 0));
    // A dead position is owed only for what left.
    if (orderDead || line.closedAt) {
      out.set(line.id, { secured: shipped, blocker: "CANCELLED" });
      continue;
    }
    const units = new Set<number>(booked.filter((u) => u.lineRef === line.id).map((u) => u.unitIndex));
    for (const m of line.stockxMatches) {
      if (CANCELLED_BUY.test(String(m.stockxStatus ?? ""))) units.delete(m.unitIndex);
      else units.add(m.unitIndex);
    }
    for (const b of line.externalBuys) units.add(b.unitIndex);
    const code = gtinCodeKey(line.gtin);
    const same = (shelf?.pairs ?? []).filter((p) => code && gtinCodeKey(p.gtin) === code);
    const reserved = same.filter((p) => p.heldBy?.endsWith(`:${line.id}`)).length;
    const free = same.filter((p) => !p.heldBy).length - (shelf?.gone ?? []).filter((g) => gtinCodeKey(g.gtin) === code).length;
    const secured = Math.min(quantity, Math.max(shipped, units.size, reserved));
    if (secured >= quantity || free > 0) {
      out.set(line.id, { secured: free > 0 ? quantity : secured, blocker: null });
      continue;
    }
    const verdict = verdicts.find((v) => v.lineKey.startsWith(`galaxus:${line.id}:`))?.status;
    const blocker: InvoiceBlocker | null =
      verdict === "no_sellers" ? "NO_SELLER" : verdict === "too_expensive" ? "TOO_EXPENSIVE" : priceBlocker(await cheapestOffer(line), Number(line.unitNetPrice), MAX_LOSS_PCT);
    out.set(line.id, { secured, blocker });
  }
  return out;
}
