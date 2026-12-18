import type { ScanResult } from "@/app/lib/scanEngine/types";
import type { SurplusScanFacts } from "@/lib/warehouse/surplus";

/**
 * The scan engine's answer (`/api/scan-awb`), reduced to the channel-neutral facts the surplus judge reads
 * (lib/warehouse/surplus.ts knows no channel). Pure.
 */

const str = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

type GtinOrder = NonNullable<ScanResult["gtin"]>["orders"][number];
const orderRefOf = (o: GtinOrder): string | null => str(o.orderNumber) ?? str(o.shopifyOrderName) ?? str(o.decathlonOrderId) ?? str(o.galaxusOrderId) ?? null;
const orderOpen = (o: GtinOrder) => !o.cancelledAt && Math.max(0, Number(o.remaining ?? o.quantity - (o.shipped ?? 0))) > 0;

export function factsFromScan(scan: ScanResult | null): SurplusScanFacts {
  if (!scan) return { awb: null, buy: null, barcode: null, live: null, inbound: null };
  const buy = scan.stxInboundBuy ?? null;
  const g = scan.gtin ?? null;
  const live = scan.stockxLive ?? null;
  const fb = scan.shopifyAwbFallback ?? null;
  return {
    awb: str(scan.awb),
    buy: buy
      ? {
          orderRef: str(buy.galaxusOrderNumber) ?? str(buy.galaxusOrderId),
          orderKnown: Boolean(buy.galaxusOrderDbId),
          orderCancelled: Boolean(buy.orderCancelledAt),
          stockxOrderNumber: str(buy.stockxOrderNumber),
          awb: str(buy.awb),
          gtin: str(buy.gtin),
        }
      : null,
    barcode: g ? { gtin: str(g.gtin), productName: str(g.productName), orders: (g.orders ?? []).map((o) => ({ orderRef: orderRefOf(o), open: orderOpen(o), cancelled: Boolean(o.cancelledAt) })) } : null,
    live: live?.found ? { stockxOrderNumber: str(live.stockxOrderNumber), claimed: Boolean(live.galaxusLinked) } : null,
    inbound: fb?.package
      ? {
          awb: str(fb.package.awb),
          sku: str(fb.package.sku),
          size: str(fb.package.sizeEU),
          productName: str(fb.package.productName),
          stockxOrderNumber: str(fb.package.stockxOrderNumber),
          matched: fb.status === "exact" || fb.status === "ambiguous",
        }
      : null,
  };
}
