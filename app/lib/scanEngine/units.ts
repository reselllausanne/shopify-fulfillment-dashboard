import type { PackingSessionEntry } from "@/lib/packing/types";
import type { DirectOpenUnit, DirectShipSelection, PackingSessionApiResponse, ScanDirectOpenUnitPayload, ScanUnitSelectionPayload } from "./types";

/**
 * Pure pieces of the /scan engine, shared by /scan and the packing desk (app/warehouse/emballage).
 * Each one was cut out of app/scan/page.tsx as it was: same rule, same words, so both screens ship the same way.
 */

/** The carton of pairs stored before the cartons were split by warehouse. */
export const PACKING_BOX_LEGACY_KEY = "legacy";

const remainingOf = (u: { remainingQuantity: number }) => Math.max(0, Number(u.remainingQuantity));

/**
 * Multi-pair order: the operator picks which pairs go in THIS parcel (partial shipment) when the server says so,
 * or, without its word, when the order has several open lines or a line with several open units.
 */
export function directNeedsPopup(unitSelection: ScanUnitSelectionPayload | undefined, openUnits: Array<{ remainingQuantity: number }>, remaining = 0): boolean {
  const open = openUnits.filter((u) => remainingOf(u) > 0);
  return unitSelection?.requiresPopup === true || (!unitSelection && (open.length > 1 || remaining > 1 || open.some((u) => remainingOf(u) > 1)));
}

/** The open units of an order as the selection dialog lists them; the scanned line is marked and preselected. */
export function mapDirectOpenUnits(
  openUnits: ScanDirectOpenUnitPayload[],
  scannedLineId: string,
  fallback: { title: string; remainingQuantity: number },
  opts: { sizeFromVariantTitle?: boolean } = {}
): DirectOpenUnit[] {
  const mapped: DirectOpenUnit[] = openUnits
    .filter((u) => remainingOf(u) > 0)
    .map((u) => ({
      lineId: String(u.lineId || u.lineItemId || ""),
      title: String(u.title || "Item").trim() || "Item",
      remainingQuantity: Math.max(0, Number(u.remainingQuantity) || 0),
      isScannedLine: Boolean(u.isScannedLine) || String(u.lineId || u.lineItemId) === scannedLineId,
      size: opts.sizeFromVariantTitle ? u.size ?? u.variantTitle ?? null : u.size ?? null,
      procurement: u.procurement ?? [],
    }));
  // The API gave no open units: at least the scanned line.
  if (mapped.length === 0) mapped.push({ lineId: scannedLineId, title: fallback.title, remainingQuantity: fallback.remainingQuantity, isScannedLine: true });
  return mapped;
}

/** A selection as the Galaxus direct route takes it: whole positive quantities, a line id each. */
export function normalizeDirectSelection(selection: DirectShipSelection | { lineId: string; quantity: number } | undefined | null): DirectShipSelection {
  if (Array.isArray(selection)) {
    return selection
      .map((s) => ({ lineId: String(s.lineId || "").trim(), quantity: Math.max(0, Math.floor(Number(s.quantity) || 0)) }))
      .filter((s) => s.lineId && s.quantity > 0);
  }
  if (selection?.lineId) return [{ lineId: String(selection.lineId).trim(), quantity: Math.max(1, Math.floor(Number(selection.quantity) || 1)) }];
  return [];
}

/** The same scan, the same units: one Shopify fulfillment, however many times the request is sent. */
export function shopifyScanIdempotencyKey(awb: string, shopifyLineItemId: string | null | undefined, selectedUnits: Array<{ lineItemId: string; quantity: number }> = [], prefix = "scan"): string {
  return [
    prefix,
    String(awb).toUpperCase(),
    String(shopifyLineItemId ?? ""),
    selectedUnits.length > 0
      ? selectedUnits
          .map((u) => `${u.lineItemId}x${u.quantity}`)
          .sort()
          .join("+")
      : "1",
  ].join(":");
}

/** What the carton route is told is already packed: every pair of every open carton, of every station. */
export function packingSessionPayload(entries: Array<Pick<PackingSessionEntry, "galaxusOrderId" | "lineId" | "unitIndex" | "supplierPid" | "gtin" | "scanCode">>) {
  return entries.map((e) => ({ galaxusOrderId: e.galaxusOrderId, galaxusOrderLineId: e.lineId, unitIndex: e.unitIndex, supplierPid: e.supplierPid, gtin: e.gtin, scanCode: e.scanCode }));
}

type Matched = Extract<PackingSessionApiResponse, { ok: true }>["matched"];

/** The pair the carton route gave, as the shared packing session stores it. */
export function packingEntryFromMatch(scanCode: string, m: Partial<Matched> & Pick<Matched, "galaxusOrderId" | "galaxusOrderDbId" | "orderDate" | "lineId" | "lineNumber" | "unitIndex" | "supplierPid" | "resolvedVia">, scannedAt: string = new Date().toISOString()): PackingSessionEntry {
  return {
    scannedAt,
    scanCode,
    galaxusOrderId: m.galaxusOrderId,
    galaxusOrderDbId: m.galaxusOrderDbId,
    galaxusOrderNumber: m.galaxusOrderNumber ?? null,
    orderDate: m.orderDate,
    lineId: m.lineId,
    lineNumber: m.lineNumber,
    unitIndex: m.unitIndex,
    supplierPid: m.supplierPid,
    gtin: m.gtin ?? null,
    productName: m.productName ?? null,
    sizeEU: m.sizeEU ?? null,
    physicalDeliveryNoteRequired: Boolean(m.physicalDeliveryNoteRequired),
    shipToSummary: m.shipTo?.summary ?? null,
    shipToKnown: m.shipTo?.known ?? false,
    boxKey: m.shipTo?.boxKey ?? PACKING_BOX_LEGACY_KEY,
    boxLabel: m.shipTo?.label ?? "Unknown warehouse",
    resolvedVia: m.resolvedVia,
  };
}
