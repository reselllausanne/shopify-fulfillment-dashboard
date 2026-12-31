import { prisma } from "@/app/lib/prisma";
import { isWarehouseCarrierSupplierKey } from "@/galaxus/exports/warehouseCarrierKeys";
import { WAREHOUSE_SUPPLIER_VARIANT_PREFIX, warehouseSupplierVariantId } from "@/galaxus/exports/warehouseSupplier";
import { GALAXUS_DELIVERY_ROUTE_48H } from "@/galaxus/warehouse/delivery48h";

/**
 * Orders on an old record of another supplier that carried OUR pair (lib/warehouseCatalog: REI_ / WEL_ keys Galaxus
 * still has) ship from our shelf, never from that supplier.
 *
 * What was published decides: the stock file gives a ProviderKey the 2-day route only when our pair won the row
 * (feedRules.physicalAfterElection). Such a line gets our warehouse row (whs:<barcode>) as its supplier variant, so
 * every later step reads it as a shelf line (no supplier order, no StockX buy, the warehouse picks a pair); its
 * ProviderKey stays the one Galaxus sent (the EDI files answer with it). A line once given to our shelf keeps it when
 * Galaxus sends the order again, whatever the stock file says by then.
 */

export type CarrierLine = { lineNumber: number; providerKey: string | null; gtin: string | null; supplierVariantId: string | null };

const isWarehouseVariant = (id: string | null | undefined) => String(id ?? "").toLowerCase().startsWith(WAREHOUSE_SUPPLIER_VARIANT_PREFIX);
export const barcodeKey = (gtin: string | null | undefined) => String(gtin ?? "").replace(/\D/g, "").replace(/^0+/, "");

/** Every spelling our warehouse row id may use for this barcode (12, 13 and 14 digits). */
export function warehouseVariantIdsFor(gtin: string | null | undefined): string[] {
  const key = barcodeKey(gtin);
  if (key.length < 8) return [];
  const forms = new Set([key, ...[12, 13, 14].filter((n) => key.length <= n).map((n) => key.padStart(n, "0"))]);
  return [...forms].map(warehouseSupplierVariantId);
}

/** PURE: line number → our warehouse row id, for the lines that ship from our shelf. */
export function planWarehouseCarrierLines(
  lines: CarrierLine[],
  ctx: { routed48h: ReadonlySet<string>; warehouseIdByBarcode: ReadonlyMap<string, string>; previous: ReadonlyMap<number, string> }
): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of lines) {
    if (isWarehouseVariant(line.supplierVariantId)) continue;
    const kept = ctx.previous.get(line.lineNumber);
    if (kept) {
      out.set(line.lineNumber, kept);
      continue;
    }
    const key = String(line.providerKey ?? "").trim();
    if (!isWarehouseCarrierSupplierKey(key) || !ctx.routed48h.has(key)) continue;
    const id = ctx.warehouseIdByBarcode.get(barcodeKey(line.gtin));
    if (id) out.set(line.lineNumber, id);
  }
  return out;
}

/** Sets `supplierVariantId` on the incoming lines (in place) that ship from our shelf. Never blocks the intake. */
export async function routeWarehouseCarrierLines(galaxusOrderId: string, lines: CarrierLine[]): Promise<number> {
  const carried = lines.filter((l) => isWarehouseCarrierSupplierKey(l.providerKey) && !isWarehouseVariant(l.supplierVariantId));
  if (!carried.length) return 0;
  try {
    const prismaAny = prisma as any;
    const keys = [...new Set(carried.map((l) => String(l.providerKey).trim()))];
    const [before, snapshots, rows] = await Promise.all([
      prismaAny.galaxusOrderLine.findMany({
        where: { order: { galaxusOrderId }, supplierVariantId: { startsWith: WAREHOUSE_SUPPLIER_VARIANT_PREFIX } },
        select: { lineNumber: true, supplierVariantId: true },
      }),
      prismaAny.galaxusFeedStockSnapshot.findMany({ where: { providerKey: { in: keys } }, select: { providerKey: true, rowJson: true } }),
      prismaAny.supplierVariant.findMany({
        where: { supplierVariantId: { in: carried.flatMap((l) => warehouseVariantIdsFor(l.gtin)) } },
        select: { supplierVariantId: true },
      }),
    ]);
    const routed48h = new Set<string>(
      snapshots
        .filter((s: any) => String((s.rowJson as { DeliveryRouteId?: string } | null)?.DeliveryRouteId ?? "").trim() === GALAXUS_DELIVERY_ROUTE_48H)
        .map((s: any) => String(s.providerKey))
    );
    const warehouseIdByBarcode = new Map<string, string>(
      rows.map((r: any) => [barcodeKey(String(r.supplierVariantId).slice(WAREHOUSE_SUPPLIER_VARIANT_PREFIX.length)), String(r.supplierVariantId)])
    );
    const previous = new Map<number, string>(before.map((l: any) => [Number(l.lineNumber), String(l.supplierVariantId)]));
    const plan = planWarehouseCarrierLines(carried, { routed48h, warehouseIdByBarcode, previous });
    for (const line of carried) {
      const id = plan.get(line.lineNumber);
      if (id) line.supplierVariantId = id;
    }
    if (plan.size) console.info("[galaxus][ingest] lines on an old supplier record ship from our shelf", { galaxusOrderId, lines: [...plan.entries()] });
    return plan.size;
  } catch (err: any) {
    console.warn("[galaxus][ingest] warehouse carrier routing skipped", { galaxusOrderId, error: err?.message ?? err });
    return 0;
  }
}
