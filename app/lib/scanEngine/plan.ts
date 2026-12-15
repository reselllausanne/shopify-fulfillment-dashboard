import { isActiveStxInboundBuy, shouldAutoAddToPackingSession, shouldAutoGalaxusDirectLabelFor } from "@/app/scan/scanInboundGuards";
import type { ScanDirectOpenUnitPayload, ScanMatchPayload, ScanResult, ScanUnitSelectionPayload } from "./types";

/**
 * What /scan does with one answer of /api/scan-awb, as a list of actions (pure, no I/O).
 *
 * This is the decision of app/scan/page.tsx (handleSubmit + handleChannelActions), written down so the packing
 * desk takes exactly the same branches: inbound home return, Galaxus direct (scanned line only, picker when the
 * order has several open pairs), Galaxus/Decathlon warehouse fallbacks, Decathlon ship or reprint, the GTIN
 * fallback (oldest open order across channels, or a channel choice), Shopify fulfill from the AWB match, and the
 * Galaxus warehouse carton. The flags are /scan's NEXT_PUBLIC_SCAN_* switches.
 */

export type ScanFlags = {
  autoFulfillment: boolean;
  autoHomeReturn: boolean;
  autoGalaxusDirectLabel: boolean;
  autoGalaxusWarehouseLabel: boolean;
};

export const DEFAULT_SCAN_FLAGS: ScanFlags = { autoFulfillment: true, autoHomeReturn: true, autoGalaxusDirectLabel: true, autoGalaxusWarehouseLabel: true };

/** One order line the scan names, in the words of the order book (channel + line id), for the packing desk. */
export type LineTarget = { channel: "SHOPIFY" | "GALAXUS_DIRECT" | "DECATHLON"; orderKey: string | null; lineRef: string };

export type ScanAction =
  | { kind: "DEMO" }
  | { kind: "RETURN_HOME" }
  /** AWB of a Galaxus warehouse shipment already made: its label is shown again (when `reprint`). */
  | { kind: "GALAXUS_WAREHOUSE_SHIPMENT"; shipmentId: string | null; reprint: boolean }
  | {
      kind: "GALAXUS_DIRECT";
      source: "awb" | "inbound" | "gtin";
      orderDbId: string;
      lineId: string;
      orderLabel: string;
      requiresDeliveryNote: boolean;
      openUnits: ScanDirectOpenUnitPayload[];
      unitSelection: ScanUnitSelectionPayload | undefined;
      /** Units still open on the scanned line (GTIN path). */
      remaining: number;
      productName: string;
      target: LineTarget;
    }
  | { kind: "NOTICE"; tone: "info" | "warn"; text: string }
  | { kind: "DECATHLON_SHIP"; orderRef: string; orderState: string | null; lineId: string; quantity: number; trackingNumber: string; target: LineTarget | null }
  | { kind: "DECATHLON_REPRINT"; orderId: string; shipmentId: string | null }
  | { kind: "SHOPIFY_FULFILL"; source: "awb" | "gtin"; match: ScanMatchPayload; gtinFulfill: boolean; unitSelectionConfirmed: boolean; target: LineTarget }
  /** Same GTIN open in a Galaxus warehouse order and a direct one: one pair, the person chooses. */
  | { kind: "CHANNEL_CHOICE" }
  | { kind: "PACK_BOX"; mainScanHandled: boolean };

const CANCELED = new Set(["CANCELED", "CANCELLED", "ORDER_CANCELLED", "CLOSED"]);
const str = (v: unknown) => String(v ?? "").trim();
const galaxusRef = (g: NonNullable<ScanResult["galaxus"]>) => str(g.orderNumber || g.orderId || g.orderDbId) || "—";

export function planScan(scan: ScanResult, opts: { allowAutoActions: boolean; flags?: ScanFlags }): ScanAction[] {
  const flags = opts.flags ?? DEFAULT_SCAN_FLAGS;
  const auto = opts.allowAutoActions;
  const out: ScanAction[] = [];

  // ── handleChannelActions (only for a real scan) ──
  if (auto) channelActions(scan, flags, out);

  // ── GTIN fallback: AWB miss + product barcode hit, oldest open order across channels ──
  const blocked = Boolean(scan.galaxus) || Boolean(scan.inboundHome) || Boolean(scan.match) || Boolean(scan.stxInboundBuy) || Boolean(scan.decathlon);
  const requiresChoice = auto && !blocked && Boolean(scan.gtin?.requiresChannelChoice);
  const autoChannel = auto && !blocked ? scan.gtin?.autoChannel ?? null : null;
  const g = scan.gtin;
  if (autoChannel === "galaxus_direct" && g) {
    const orderDbId = g.autoDirectOrderDbId && (g.openDirect ?? 0) > 0 ? g.autoDirectOrderDbId : null;
    if (flags.autoGalaxusDirectLabel && orderDbId) {
      const row =
        g.orders?.find((o) => o.channel !== "shopify" && o.channel !== "decathlon" && str(o.galaxusOrderDbId) === orderDbId && o.isDirectDelivery && Math.max(0, Number(o.remaining ?? 0)) > 0) ?? null;
      const lineId = str(g.autoDirectLineId) || str(row?.lineId);
      const remaining = Math.max(0, Number(g.autoDirectRemaining ?? row?.remaining ?? 0));
      if (lineId && remaining > 0) {
        out.push({
          kind: "GALAXUS_DIRECT",
          source: "gtin",
          orderDbId,
          lineId,
          orderLabel: str(row?.galaxusOrderId ?? g.gtin) || orderDbId,
          requiresDeliveryNote: Boolean(row?.physicalDeliveryNoteRequired),
          openUnits: g.autoDirectOpenUnits ?? [],
          unitSelection: g.autoDirectUnitSelection,
          remaining,
          productName: str(row?.productName ?? g.productName) || "Item",
          target: { channel: "GALAXUS_DIRECT", orderKey: orderDbId, lineRef: lineId },
        });
      }
    }
  } else if (autoChannel === "shopify" && flags.autoFulfillment && g?.autoShopify) {
    const a = g.autoShopify;
    out.push({
      kind: "SHOPIFY_FULFILL",
      source: "gtin",
      match: { shopifyOrderId: a.shopifyOrderId, shopifyOrderName: a.shopifyOrderName ?? null, shopifyLineItemId: a.shopifyLineItemId, trackingUrl: null, unitSelection: a.unitSelection, openUnits: a.openUnits },
      gtinFulfill: true,
      unitSelectionConfirmed: !a.unitSelection?.requiresPopup,
      target: { channel: "SHOPIFY", orderKey: a.shopifyOrderId, lineRef: a.shopifyLineItemId },
    });
  } else if (autoChannel === "decathlon" && g?.autoDecathlon) {
    const a = g.autoDecathlon;
    // The product GTIN is never sent as the marketplace tracking: the route puts the Swiss Post number there.
    out.push({ kind: "DECATHLON_SHIP", orderRef: a.orderId || a.orderDbId, orderState: null, lineId: a.lineId, quantity: a.quantity, trackingNumber: "", target: { channel: "DECATHLON", orderKey: a.orderDbId, lineRef: a.lineId } });
  } else if (auto && !blocked && !autoChannel && g?.autoDecathlonReprint?.orderId) {
    out.push({ kind: "DECATHLON_REPRINT", orderId: g.autoDecathlonReprint.orderId, shipmentId: g.autoDecathlonReprint.shipmentId ?? null });
  }
  if (requiresChoice) out.push({ kind: "CHANNEL_CHOICE" });

  // ── Shopify fulfill from the AWB match ──
  if (auto && flags.autoFulfillment && scan.ok && scan.match && !scan.galaxus && !scan.inboundHome && !scan.stxInboundBuy) {
    const m = scan.match;
    out.push({
      kind: "SHOPIFY_FULFILL",
      source: "awb",
      match: m,
      gtinFulfill: false,
      unitSelectionConfirmed: false,
      target: { channel: "SHOPIFY", orderKey: str(m.shopifyOrderId) || null, lineRef: str(m.shopifyLineItemId) },
    });
  }

  // ── Galaxus warehouse carton (after the main scan, as on /scan) ──
  const mainScanHandled = Boolean(scan.ok || scan.fulfillmentDemo || scan.inboundHome || scan.galaxus || scan.decathlon || scan.match || scan.gtin);
  const inbound = scan.stxInboundBuy
    ? { orderCancelledAt: scan.stxInboundBuy.orderCancelledAt ?? null, isWarehouse: Boolean(scan.stxInboundBuy.isWarehouse), isDirectDelivery: Boolean(scan.stxInboundBuy.isDirectDelivery) }
    : null;
  if (auto && shouldAutoAddToPackingSession({ stxInboundBuy: inbound }, { gtinAutoChannel: autoChannel, gtinRequiresChannelChoice: requiresChoice })) {
    out.push({ kind: "PACK_BOX", mainScanHandled });
  }
  return out;
}

function channelActions(scan: ScanResult, flags: ScanFlags, out: ScanAction[]): void {
  if (scan.fulfillmentDemo) {
    out.push({ kind: "DEMO" });
    return;
  }
  if (scan.inboundHome && flags.autoHomeReturn) {
    out.push({ kind: "RETURN_HOME" });
    return;
  }
  if (scan.galaxus) {
    const ref = galaxusRef(scan.galaxus);
    if (scan.galaxus.source === "galaxus_warehouse_shipment") {
      const shipmentId = scan.galaxus.warehouseShipment?.shipmentId ?? null;
      out.push({ kind: "GALAXUS_WAREHOUSE_SHIPMENT", shipmentId, reprint: Boolean(flags.autoGalaxusWarehouseLabel && shipmentId && !isActiveStxInboundBuy(scan)) });
    } else if (scan.galaxus.isDirectDelivery) {
      if (flags.autoGalaxusDirectLabel && shouldAutoGalaxusDirectLabelFor(scan)) {
        const orderDbId = str(scan.galaxus.orderDbId);
        const lineId = str(scan.galaxus.lineId ?? scan.stxInboundBuy?.lineId);
        if (!orderDbId) out.push({ kind: "NOTICE", tone: "warn", text: "Galaxus direct : aucune commande sur ce scan." });
        else
          out.push({
            kind: "GALAXUS_DIRECT",
            source: "awb",
            orderDbId,
            lineId,
            orderLabel: ref,
            requiresDeliveryNote: Boolean(scan.galaxus.physicalDeliveryNoteRequired),
            openUnits: scan.galaxus.openUnits ?? [],
            unitSelection: scan.galaxus.unitSelection ?? null,
            remaining: 0,
            productName: "Item",
            target: { channel: "GALAXUS_DIRECT", orderKey: orderDbId, lineRef: lineId },
          });
      } else if (!flags.autoGalaxusDirectLabel) {
        out.push({ kind: "NOTICE", tone: "info", text: `Galaxus direct ${ref} : étiquette automatique désactivée.` });
      }
    } else {
      out.push({ kind: "NOTICE", tone: "info", text: `Galaxus ${ref} : colis lié à une commande Galaxus (pas d'étiquette client ici).` });
    }
  } else if (flags.autoGalaxusDirectLabel && scan.stxInboundBuy?.isDirectDelivery && scan.stxInboundBuy.galaxusOrderDbId && !scan.stxInboundBuy.orderCancelledAt) {
    // AWB hit StxPurchaseUnit for a direct-delivery order without the galaxus payload: that pair only.
    const s = scan.stxInboundBuy;
    const lineId = str(s.lineId);
    const orderDbId = s.galaxusOrderDbId!;
    if (lineId)
      out.push({
        kind: "GALAXUS_DIRECT",
        source: "inbound",
        orderDbId,
        lineId,
        orderLabel: str(s.galaxusOrderNumber ?? s.galaxusOrderId) || orderDbId,
        requiresDeliveryNote: false,
        openUnits: s.openUnits ?? [],
        unitSelection: s.unitSelection ?? null,
        remaining: 0,
        productName: "Item",
        target: { channel: "GALAXUS_DIRECT", orderKey: orderDbId, lineRef: lineId },
      });
    else out.push({ kind: "NOTICE", tone: "warn", text: "Galaxus direct : colis reconnu mais sans ligne de commande." });
  }
  if (scan.decathlon) {
    const d = scan.decathlon;
    if (d.source === "decathlon_warehouse_shipment") {
      out.push({ kind: "NOTICE", tone: "info", text: `Decathlon ${d.orderNumber || d.orderId || d.orderDbId || "—"} : colis déjà expédié (suivi Decathlon).` });
    } else {
      const orderRef = d.orderId || d.orderDbId || "";
      if (!orderRef) return;
      const state = str(d.orderState).toUpperCase();
      const lineId = str(d.lineId);
      const quantity = Number(d.quantity ?? 0) || 0;
      if (state && CANCELED.has(state)) out.push({ kind: "NOTICE", tone: "warn", text: `Commande Decathlon ${orderRef} annulée : rien à expédier.` });
      else if (!lineId || quantity <= 0) out.push({ kind: "NOTICE", tone: "warn", text: `Decathlon : colis ${scan.awb || "(gtin)"} sans ligne de commande liée.` });
      else out.push({ kind: "DECATHLON_SHIP", orderRef, orderState: d.orderState ?? null, lineId, quantity, trackingNumber: scan.awb, target: { channel: "DECATHLON", orderKey: d.orderDbId, lineRef: lineId } });
    }
  }
}
