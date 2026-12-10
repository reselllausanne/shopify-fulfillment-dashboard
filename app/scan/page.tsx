
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  isActiveStxInboundBuy,
  shouldAutoAddToPackingSession,
  shouldAutoGalaxusDirectLabelFor,
} from "./scanInboundGuards";
import {
  looksLikeManualQuery,
  shouldAllowScanAutoActions,
} from "./scanInputGuards";
import {
  activatePrintStation,
  deactivatePrintStation,
  probePrintStationStatus,
  tryStationAutoPrint,
  type PrintStationProbeStatus,
} from "@/app/lib/printStationClient";
import PrintStationWizard from "./PrintStationWizard";
import PrinterProfileSelect from "./PrinterProfileSelect";
import InStockShipPanel from "./InStockShipPanel";
import type { PrintStationConfig } from "@/lib/printStation";
import { usePackingSession } from "@/app/lib/usePackingSession";
import { conflictMessage, type PackingSessionEntry } from "@/lib/packing/types";

type ScanStatus = "FOUND" | "NOT_FOUND" | "UNMATCHED" | "ERROR";

type ScanShopifyOrderExtras = {
  name?: string;
  customerLocale?: string | null;
  paymentGatewayNames?: string[];
  shippingLines?: string[];
  lineItems?: Array<{
    id: string;
    title: string;
    name?: string | null;
    quantity: number;
    sku?: string | null;
    variantTitle?: string | null;
  }>;
};

type ScanMatchPayload = {
  shopifyOrderId?: string | null;
  shopifyOrderName?: string | null;
  shopifyLineItemId?: string | null;
  matchConfidence?: string | null;
  matchScore?: number | null;
  trackingUrl?: string | null;
  customer?: {
    name?: string | null;
    email?: string | null;
    phone?: string | null;
    shippingAddress?: {
      address1?: string | null;
      address2?: string | null;
      zip?: string | null;
      city?: string | null;
      province?: string | null;
      country?: string | null;
      company?: string | null;
      name?: string | null;
    } | null;
  };
  /** Checkout chose get-in-store → AWB label ships to store, not client. */
  shipToStore?: boolean;
  isStorePickup?: boolean;
  pickupLabel?: string | null;
  pickupLocation?: string | null;
  labelShippingAddress?: {
    address1?: string | null;
    address2?: string | null;
    zip?: string | null;
    city?: string | null;
    province?: string | null;
    country?: string | null;
    company?: string | null;
    name?: string | null;
  } | null;
  lineItem?: {
    title?: string | null;
    variantTitle?: string | null;
    sku?: string | null;
    quantity?: number | null;
  };
  shopifyOrder?: ScanShopifyOrderExtras;
  unitSelection?: {
    requiresPopup?: boolean;
    reason?: string;
    totalOpenUnits?: number;
    openLineCount?: number;
  } | null;
  openUnits?: Array<{
    lineItemId: string;
    title: string;
    remainingQuantity: number;
    isScannedLine?: boolean;
    size?: string | null;
    variantTitle?: string | null;
    procurement?: DirectProcurementInfo[];
  }>;
};

type ScanUnitSelectionPayload = {
  requiresPopup?: boolean;
  reason?: string;
  totalOpenUnits?: number;
  openLineCount?: number;
} | null;

type ScanDirectOpenUnitPayload = {
  lineItemId: string;
  lineId?: string;
  title: string;
  remainingQuantity: number;
  isScannedLine?: boolean;
  size?: string | null;
  variantTitle?: string | null;
  procurement?: DirectProcurementInfo[];
};

type ScanDemoChannel = "decathlon" | "galaxus";

type ScanDemoDocument = {
  parcelIndex: number;
  type: "label" | "packing_slip" | "delivery_note";
  base64: string;
  mimeType: string;
  filename: string;
};

type ScanResult = {
  ok: boolean;
  status: ScanStatus;
  awb: string;
  manualShopifySuggest?: boolean;
  /** Picked from typeahead — never auto-fulfill / auto-print. */
  manualSuggest?: boolean;
  fulfillmentDemo?: ScanDemoChannel | null;
  match: ScanMatchPayload | null;
  decathlon?: {
    matchId?: string | null;
    orderId: string | null;
    orderDbId: string | null;
    orderNumber?: string | null;
    orderState?: string | null;
    lineId?: string | null;
    miraklOrderLineId?: string | null;
    quantity?: number | null;
    source?: "decathlon_stockx_match" | "decathlon_warehouse_shipment" | null;
    warehouseShipment?: {
      shipmentId: string;
      trackingNumber?: string | null;
      carrierRaw?: string | null;
      carrierFinal?: string | null;
      shippedAt?: string | null;
      labelGeneratedAt?: string | null;
      partnerKey?: string | null;
    } | null;
  } | null;
  galaxus?: {
    matchId?: string | null;
    orderId: string | null;
    orderDbId: string | null;
    orderNumber?: string | null;
    /** Scanned AWB's Galaxus order line — required for partial ship. */
    lineId?: string | null;
    /** Every open pair on the order (direct delivery) + where each one is. */
    openUnits?: ScanDirectOpenUnitPayload[];
    unitSelection?: ScanUnitSelectionPayload;
    deliveryType?: string | null;
    isDirectDelivery?: boolean;
    physicalDeliveryNoteRequired?: boolean;
    allLinked?: boolean | null;
    alreadyFulfilled?: boolean;
    trackingNumber?: string | null;
    source?: "galaxus_stockx_match" | "galaxus_warehouse_shipment" | null;
    warehouseShipment?: {
      shipmentId: string;
      status?: string | null;
      packageType?: string | null;
      shipmentDeliveryType?: string | null;
      shippedAt?: string | null;
      delrStatus?: string | null;
      delrSentAt?: string | null;
      carrierFinal?: string | null;
      carrierRaw?: string | null;
      labelPdfUrl?: string | null;
      recipient?: {
        name?: string | null;
        city?: string | null;
        postalCode?: string | null;
        countryCode?: string | null;
      } | null;
    } | null;
  } | null;
  inboundHome?: {
    routeId: string;
    stockxOrderNumber: string;
    stockxAwb?: string | null;
    stockxTrackingUrl?: string | null;
  } | null;
  gtin?: {
    gtin: string;
    productName?: string | null;
    totalOpen: number;
    openDirect: number;
    openWarehouse: number;
    openShopify?: number;
    openDecathlon?: number;
    requiresChannelChoice?: boolean;
    autoDirectOrderDbId?: string | null;
    autoDirectLineId?: string | null;
    autoDirectRemaining?: number;
    autoDirectOpenUnits?: Array<{
      lineItemId: string;
      lineId?: string;
      title: string;
      remainingQuantity: number;
      isScannedLine?: boolean;
      size?: string | null;
      procurement?: DirectProcurementInfo[];
    }>;
    autoDirectUnitSelection?: {
      requiresPopup: boolean;
      totalOpenUnits: number;
      openLineCount: number;
      reason: string;
    } | null;
    autoShopify?: {
      shopifyOrderId: string;
      shopifyOrderName?: string | null;
      shopifyLineItemId: string;
      unitSelection?: {
        requiresPopup: boolean;
        totalOpenUnits: number;
        openLineCount: number;
        reason: string;
      } | null;
      openUnits?: Array<{
        lineItemId: string;
        title: string;
        remainingQuantity: number;
        isScannedLine?: boolean;
        size?: string | null;
        procurement?: DirectProcurementInfo[];
      }>;
    } | null;
    autoDecathlon?: {
      orderId: string;
      orderDbId: string;
      lineId: string;
      quantity: number;
    } | null;
    autoDecathlonReprint?: {
      orderId: string;
      orderDbId: string;
      shipmentId?: string | null;
    } | null;
    autoChannel?: "galaxus_direct" | "shopify" | "decathlon" | null;
    orders: Array<{
      channel?: "galaxus" | "shopify" | "decathlon";
      lineId: string;
      lineNumber?: number | null;
      productName?: string | null;
      quantity: number;
      ordered?: number;
      shipped?: number;
      reserved?: number;
      remaining?: number;
      warehouseMarkedShippedAt?: string | null;
      galaxusOrderDbId?: string;
      galaxusOrderId?: string;
      orderNumber?: string | null;
      orderDate: string;
      deliveryType?: string | null;
      isDirectDelivery?: boolean;
      physicalDeliveryNoteRequired?: boolean;
      ordrSentAt?: string | null;
      cancelledAt?: string | null;
      recipient: {
        name?: string | null;
        city?: string | null;
        postalCode?: string | null;
        countryCode?: string | null;
      };
      shipments?: Array<{
        id: string;
        trackingNumber?: string | null;
        status?: string | null;
        deliveryType?: string | null;
        packageType?: string | null;
        shippedAt?: string | null;
        delrStatus?: string | null;
      }>;
      stockxLinks?: Array<{
        stockxOrderNumber?: string | null;
        awb?: string | null;
        etaMin?: string | null;
        etaMax?: string | null;
        cancelledAt?: string | null;
      }>;
      hasAnyShipment?: boolean;
      hasStockxLink?: boolean;
      shopifyOrderId?: string;
      shopifyOrderName?: string | null;
      shopifyLineItemId?: string | null;
      shopifySku?: string | null;
      decathlonOrderDbId?: string;
      decathlonOrderId?: string;
      decathlonOrderState?: string | null;
    }>;
  } | null;
  stxInboundBuy?: {
    unitId: string;
    galaxusOrderDbId: string | null;
    galaxusOrderId: string | null;
    galaxusOrderNumber: string | null;
    stockxOrderNumber: string | null;
    awb: string | null;
    gtin?: string | null;
    lineId?: string | null;
    openUnits?: ScanDirectOpenUnitPayload[];
    unitSelection?: ScanUnitSelectionPayload;
    deliveryType: string | null;
    isDirectDelivery: boolean;
    isWarehouse: boolean;
    orderCancelledAt: string | null;
  } | null;
  shopifyMatchSuppressed?: boolean;
  error?: { message?: string; code?: string };
};

type HistoryItem = {
  ts: string;
  awb: string;
  status: ScanStatus;
  orderName?: string | null;
  durationMs?: number;
  gapMs?: number;
};

type AwbListItem = {
  awb: string;
  shopifyOrderName?: string | null;
  shopifyOrderId?: string | null;
  shopifyCreatedAt?: string | null;
  trackingUrl?: string | null;
};

type BrowserPrintConfig = {
  enabled?: boolean;
  widthMm?: number;
  heightMm?: number;
  marginMm?: number;
};

type LabelDataPayload = {
  base64?: string;
  mimeType?: string;
  extension?: string;
};

type PrintJobClientResult = {
  ok?: boolean;
  skipped?: boolean;
  message?: string;
  error?: string;
};

type FulfillResponse = {
  ok?: boolean;
  status?: string;
  error?: string;
  userErrors?: Array<{ message?: string }>;
  labelFilePath?: string | null;
  printJobResult?: PrintJobClientResult | null;
  deliveryNotePrintResult?: PrintJobClientResult | null;
  labelData?: LabelDataPayload | null;
  browserPrintConfig?: BrowserPrintConfig;
  orderNumber?: string | null;
  galaxusOrderId?: string | null;
  trackingNumber?: string | null;
  shipmentId?: string | null;
  physicalDeliveryNoteRequired?: boolean;
  deliveryNoteUrl?: string | null;
  deliveryNoteNotice?: string | null;
};

const resolveClientFlag = (value: string | undefined, fallback: boolean) => {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
};

const ENABLE_AUTO_FULFILLMENT = resolveClientFlag(
  process.env.NEXT_PUBLIC_SCAN_AUTO_FULFILLMENT,
  true
);
const ENABLE_AUTO_HOME_RETURN = resolveClientFlag(
  process.env.NEXT_PUBLIC_SCAN_AUTO_HOME_RETURN,
  true
);
const ENABLE_AUTO_GALAXUS_DIRECT_LABEL = resolveClientFlag(
  process.env.NEXT_PUBLIC_SCAN_AUTO_GALAXUS_DIRECT_LABEL,
  true
);
const ENABLE_AUTO_GALAXUS_WAREHOUSE_LABEL = resolveClientFlag(
  process.env.NEXT_PUBLIC_SCAN_AUTO_GALAXUS_WAREHOUSE_LABEL,
  true
);
const ENABLE_BROWSER_PRINT = resolveClientFlag(
  process.env.NEXT_PUBLIC_SCAN_BROWSER_PRINT,
  true
);
/** Packing Mac on localhost — hide QZ UI; labels go CUPS (`LOCAL_STATION=1`). */
const isLocalhostPackingBrowser = () => {
  if (typeof window === "undefined") return false;
  const host = String(window.location.hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
};
// Force fulfill is destructive — never surface unless explicitly enabled per station.
const ENABLE_FORCE_FULFILL = resolveClientFlag(
  process.env.NEXT_PUBLIC_SCAN_FORCE_FULFILL,
  false
);
const SCAN_SESSION_STORAGE_KEY = "scan.fulfillment.session.key.v1";
/** Boxes always shown (current Galaxus warehouses). No pair limit per box. */
const PACKING_BOXES_DEFAULT: Array<{ key: string; label: string }> = [
  { key: "wohlen", label: "Wohlen" },
  { key: "buelach", label: "Bülach" },
];
const PACKING_BOX_LEGACY_KEY = "legacy";

type DirectOpenUnit = {
  lineId: string;
  title: string;
  remainingQuantity: number;
  isScannedLine?: boolean;
  size?: string | null;
  procurement?: DirectProcurementInfo[];
};

type DirectProcurementInfo = {
  source: "stockx" | "external" | "local";
  supplier: string;
  unitIndex: number;
  reference: string | null;
  status: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  etaMin: string | null;
  etaMax: string | null;
};

type DirectShipPromptState = {
  /** galaxus = DELR partial label; shopify = partial fulfillment of selected lines. */
  channel: "galaxus" | "shopify";
  orderDbId: string;
  scannedLineId: string;
  orderLabel: string;
  requiresDeliveryNote: boolean;
  openUnits: DirectOpenUnit[];
  /** qty to ship per lineId — 0 / missing = not selected */
  selectedQtyByLineId: Record<string, number>;
};

type DirectShipSelection = Array<{ lineId: string; quantity: number }>;

type DirectRescanHint = {
  gtin: string;
  productName: string;
  orderLabel: string;
  shippedNow: number;
  remaining: number;
};

const formatProcurementDate = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("fr-CH", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
};

type PackingSessionApiResponse =
  | {
      ok: true;
      matched: {
        galaxusOrderId: string;
        galaxusOrderDbId: string;
        galaxusOrderNumber: string | null;
        orderDate: string;
        orderCreatedAt: string;
        lineId: string;
        lineNumber: number;
        unitIndex: number;
        supplierPid: string;
        gtin: string | null;
        productName: string | null;
        sizeEU: string | null;
        physicalDeliveryNoteRequired: boolean;
        shipTo?: {
          boxKey?: string;
          label: string;
          known: boolean;
          summary: string;
        };
        remainingBefore: number;
        resolvedVia: string;
        notes?: string[];
      };
    }
  | {
      ok: false;
      rejected: { reason: string; scanCode: string };
    };

type SuggestKind = "galaxus_direct" | "galaxus_warehouse" | "decathlon" | "shopify";

type SuggestItem = {
  id: string;
  kind: SuggestKind;
  orderId: string;
  orderDbId: string;
  orderNumber: string | null;
  orderDate: string;
  lineId: string;
  supplierPid: string;
  buyerPid?: string | null;
  styleSku?: string | null;
  gtin: string | null;
  productName: string;
  sizeEU?: string | null;
  deliveryType?: string | null;
  customerCity?: string | null;
};

const SUGGEST_LIMIT = 8;
/** Stale suggest must not keep fulfilled orders after a ship. */
const SUGGEST_CACHE_TTL_MS = 5_000;
const SUGGEST_DEBOUNCE_MS = 150;
const SCANNER_BURST_THRESHOLD_MS = 120;

const ensureScanSessionKey = () => {
  if (typeof window === "undefined") return null;
  try {
    const existing = String(window.localStorage.getItem(SCAN_SESSION_STORAGE_KEY) || "").trim();
    if (existing) return existing;
    const next =
      typeof window.crypto?.randomUUID === "function"
        ? window.crypto.randomUUID()
        : `scan-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(SCAN_SESSION_STORAGE_KEY, next);
    return next;
  } catch {
    return null;
  }
};

const toBlobFromBase64 = (base64: string, mimeType: string) => {
  const cleaned = String(base64 || "").replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
};

const openLabelPrintDialog = (
  payload: LabelDataPayload,
  config?: BrowserPrintConfig
) => {
  const base64 = String(payload?.base64 || "").trim();
  if (!base64) return false;
  const mimeType = String(payload?.mimeType || "application/pdf");
  const labelBlob = toBlobFromBase64(base64, mimeType);
  const labelUrl = URL.createObjectURL(labelBlob);

  const widthMm =
    Number.isFinite(Number(config?.widthMm)) && Number(config?.widthMm) > 0
      ? Number(config?.widthMm)
      : 62;
  const heightMm =
    Number.isFinite(Number(config?.heightMm)) && Number(config?.heightMm) > 0
      ? Number(config?.heightMm)
      : 100;
  const marginMm =
    Number.isFinite(Number(config?.marginMm)) && Number(config?.marginMm) >= 0
      ? Number(config?.marginMm)
      : 0;

  const popup = window.open("", "_blank", "width=540,height=760");
  if (!popup) {
    URL.revokeObjectURL(labelUrl);
    return false;
  }

  const mediaNode = mimeType.startsWith("image/")
    ? `<img src="${labelUrl}" alt="Shipping label" style="width:100%;height:100%;object-fit:contain;display:block;" />`
    : `<iframe src="${labelUrl}" title="Shipping label" style="width:100%;height:100%;border:0;" />`;

  popup.document.open();
  popup.document.write(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Shipping label</title>
    <style>
      @page { size: ${widthMm}mm ${heightMm}mm; margin: ${marginMm}mm; }
      html, body { width: 100%; height: 100%; margin: 0; padding: 0; background: #fff; overflow: hidden; }
      .page { width: 100%; height: 100%; }
    </style>
  </head>
  <body>
    <div class="page">${mediaNode}</div>
    <script>
      window.addEventListener("load", function () {
        setTimeout(function () {
          window.focus();
          window.print();
        }, 180);
      });
      window.addEventListener("afterprint", function () {
        setTimeout(function () { window.close(); }, 200);
      });
    </script>
  </body>
</html>`);
  popup.document.close();
  setTimeout(() => URL.revokeObjectURL(labelUrl), 120000);
  return true;
};

const alertOnServerPrintFailure = (
  result: PrintJobClientResult | undefined | null,
  label = "Print"
) => {
  if (!result) return;
  if (result.ok) return;
  if (result.skipped) return;
  const detail = result.error || result.message || "unknown";
  window.alert(`${label} error: ${detail}`);
};

const openLabelPreview = (payload: LabelDataPayload) => {
  const base64 = String(payload?.base64 || "").trim();
  if (!base64) return false;
  const mimeType = String(payload?.mimeType || "application/pdf");
  const labelBlob = toBlobFromBase64(base64, mimeType);
  const labelUrl = URL.createObjectURL(labelBlob);
  const popup = window.open(labelUrl, "_blank");
  if (!popup) {
    URL.revokeObjectURL(labelUrl);
    return false;
  }
  setTimeout(() => URL.revokeObjectURL(labelUrl), 120000);
  return true;
};

/**
 * Show label to operator.
 * 1) Real CUPS success (LOCAL_STATION packing Mac) → silent, no popup
 * 2) QZ silent if Activate'd (remote / VPS browser stations)
 * 3) Else browser print dialog
 */
const presentScanLabel = async (options: {
  labelData?: LabelDataPayload | null;
  browserPrintConfig?: BrowserPrintConfig | null;
  printJobResult?: PrintJobClientResult | null;
  deliveryNotePrintResult?: PrintJobClientResult | null;
  blockedMessage: string;
}): Promise<boolean> => {
  const cupsPrinted =
    options.printJobResult?.ok === true &&
    options.printJobResult?.skipped !== true;

  if (cupsPrinted) {
    alertOnServerPrintFailure(options.deliveryNotePrintResult, "Delivery note print");
    return true;
  }
  if (!options.labelData?.base64) return false;

  const ext = String(options.labelData.mimeType || "").includes("png") ? "png" : "pdf";
  try {
    const qz = await tryStationAutoPrint({
      matchCertainty: "certain",
      job: {
        base64: options.labelData.base64,
        extension: ext === "png" ? "png" : "pdf",
        jobName: "scan-label",
        copies: 1,
      },
    });
    if (qz.ok) {
      alertOnServerPrintFailure(options.deliveryNotePrintResult, "Delivery note print");
      return true;
    }
  } catch {
    // QZ optional — fall through to browser print.
  }

  const opened = ENABLE_BROWSER_PRINT
    ? openLabelPrintDialog(options.labelData, options.browserPrintConfig ?? undefined)
    : openLabelPreview(options.labelData);
  if (!opened) {
    window.alert(options.blockedMessage);
  }
  return opened;
};

/** Open Galaxus physical delivery note alongside Swiss Post label (popup-safe). */
const presentDirectDeliveryNote = (options: {
  required?: boolean;
  url?: string | null;
  preOpenedWin?: Window | null;
  orderRef?: string;
}): { opened: boolean; message: string | null } => {
  const required = Boolean(options.required);
  const url = String(options.url ?? "").trim();
  const orderRef = options.orderRef || "order";
  const closePreOpened = () => {
    try {
      options.preOpenedWin?.close();
    } catch {
      // ignore
    }
  };
  if (!required) {
    closePreOpened();
    return { opened: false, message: null };
  }
  if (url && options.preOpenedWin && !options.preOpenedWin.closed) {
    try {
      options.preOpenedWin.location.href = url;
      return {
        opened: true,
        message: `Delivery note required — opened with Swiss Post label for ${orderRef}. Put both in the parcel.`,
      };
    } catch {
      closePreOpened();
    }
  }
  if (url) {
    closePreOpened();
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    if (!opened) {
      return {
        opened: false,
        message: `Delivery note required for ${orderRef} — popup blocked. Allow popups, then open: ${url}`,
      };
    }
    return {
      opened: true,
      message: `Delivery note required — opened with Swiss Post label for ${orderRef}. Put both in the parcel.`,
    };
  }
  closePreOpened();
  return {
    opened: false,
    message: `Delivery note required for ${orderRef} — PDF not ready. Reprint from direct delivery.`,
  };
};

export default function ScanPage() {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [fulfillLoading, setFulfillLoading] = useState(false);
  const [fulfillResult, setFulfillResult] = useState<FulfillResponse | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [scanSessionKey, setScanSessionKey] = useState<string | null>(null);
  const [awbList, setAwbList] = useState<AwbListItem[]>([]);
  const [awbListOpen, setAwbListOpen] = useState(false);
  const [awbListLoading, setAwbListLoading] = useState(false);
  const [awbListError, setAwbListError] = useState(false);
  const [awbFilter, setAwbFilter] = useState("");
  const [suggestions, setSuggestions] = useState<SuggestItem[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [suggestFocusIdx, setSuggestFocusIdx] = useState<number>(-1);
  const suggestCacheRef = useRef<Map<string, SuggestItem[]>>(new Map());
  const suggestCacheAtRef = useRef<Map<string, number>>(new Map());
  const suggestReqIdRef = useRef(0);
  const suggestDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstKeystrokeAtRef = useRef<number | null>(null);
  // Open cartons: kept on the server and shared by every station (lib/packing). This browser keeps a copy
  // (same localStorage key as before) and falls back to it alone when the server is out of reach.
  const packing = usePackingSession();
  const packingSession = packing.snapshot.mine;
  const packingOthers = packing.snapshot.others;
  const [packingReject, setPackingReject] = useState<{ scanCode: string; reason: string } | null>(null);
  const [directShipPrompt, setDirectShipPrompt] = useState<DirectShipPromptState | null>(null);
  const directShipPromptResolver = useRef<((selection: DirectShipSelection | null) => void) | null>(
    null
  );
  const pendingDirectDeliveryNoteWinRef = useRef<Window | null>(null);
  const [directRescanHint, setDirectRescanHint] = useState<DirectRescanHint | null>(null);
  const [printStationStatus, setPrintStationStatus] =
    useState<PrintStationProbeStatus | null>(null);
  const [printStationWizardOpen, setPrintStationWizardOpen] = useState(false);
  const [qzBusy, setQzBusy] = useState(false);
  const [qzPrinterPick, setQzPrinterPick] = useState<{
    printers: string[];
    filter: string;
  } | null>(null);
  /** pending until mount — avoids SSR/client QZ flash mismatch */
  const [packingHost, setPackingHost] = useState<"pending" | "local" | "remote">(
    "pending"
  );
  const showQzControls = packingHost === "remote";
  const showLocalCupsBadge = packingHost === "local";

  const refreshPrintStation = async (connect = false) => {
    try {
      const status = await probePrintStationStatus(undefined, { connect });
      setPrintStationStatus(status);
      return status;
    } catch {
      setPrintStationStatus(null);
      return null;
    }
  };
  useEffect(() => {
    setPackingHost(isLocalhostPackingBrowser() ? "local" : "remote");
  }, []);
  useEffect(() => {
    if (!showQzControls) {
      setPrintStationStatus(null);
      return;
    }
    let cancelled = false;
    // Inactive: probe without connect (no QZ Allow spam on page load).
    probePrintStationStatus(undefined, { connect: false })
      .then((status) => {
        if (!cancelled) setPrintStationStatus(status);
      })
      .catch(() => {
        if (!cancelled) setPrintStationStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [showQzControls]);

  const finishQzActivateWithPrinter = async (printerName: string) => {
    setQzBusy(true);
    try {
      const result = await activatePrintStation({ printerName });
      setPrintStationStatus(result.status);
      setQzPrinterPick(null);
      if (!result.ok) {
        window.alert(result.error || "QZ activate failed.");
        return;
      }
      window.alert(`QZ Tray active → ${result.status.printerName || printerName}.`);
    } finally {
      setQzBusy(false);
    }
  };

  const handleActivateQz = async () => {
    setQzBusy(true);
    try {
      const result = await activatePrintStation();
      setPrintStationStatus(result.status);
      if (result.printers && result.printers.length > 1 && result.error === "Pick a printer") {
        setQzPrinterPick({ printers: result.printers, filter: "" });
        return;
      }
      if (!result.ok) {
        window.alert(
          result.error ||
            "QZ activate failed. Install/start QZ Tray, Allow this site, then retry."
        );
        return;
      }
      window.alert(
        `QZ Tray active → ${result.status.printerName || "printer"}. Labels print silently on scan.`
      );
    } finally {
      setQzBusy(false);
    }
  };

  const handleDeactivateQz = async () => {
    deactivatePrintStation();
    setQzPrinterPick(null);
    await refreshPrintStation(false);
  };
  const [finalizeBusy, setFinalizeBusy] = useState(false);
  const [shipmentVersion, setShipmentVersion] = useState(0);
  const [finalizeStatus, setFinalizeStatus] = useState<
    { tone: "ok" | "error"; text: string } | null
  >(null);
  // Serialize packing-session scans. They are fired `void` (not awaited), and the server derives
  // each unit's unitIndex from the session we send. If two scans of the SAME size overlap (hardware
  // scanner fires fast), both read a session that misses the other, both get unitIndex 0, and the
  // client dedup (lineId+unitIndex) drops the second — so scanning a duplicate size added only one.
  const packingScanChainRef = useRef<Promise<void>>(Promise.resolve());
  const canceledStates = useMemo(
    () => new Set(["CANCELED", "CANCELLED", "ORDER_CANCELLED", "CLOSED"]),
    []
  );

  const deliveryNoteRequiredOrders = useMemo(() => {
    const byOrder = new Map<string, {
      galaxusOrderDbId: string;
      galaxusOrderId: string;
      galaxusOrderNumber: string | null;
    }>();
    for (const entry of packingSession) {
      if (!entry.physicalDeliveryNoteRequired) continue;
      byOrder.set(entry.galaxusOrderDbId, {
        galaxusOrderDbId: entry.galaxusOrderDbId,
        galaxusOrderId: entry.galaxusOrderId,
        galaxusOrderNumber: entry.galaxusOrderNumber ?? null,
      });
    }
    return Array.from(byOrder.values());
  }, [packingSession]);

  const hasDeliveryNoteRequirement = deliveryNoteRequiredOrders.length > 0;

  useEffect(() => {
    focusInput();
  }, []);

  useEffect(() => {
    setScanSessionKey(ensureScanSessionKey());
  }, []);

  useEffect(() => {
    const reqId = ++suggestReqIdRef.current;
    if (suggestDebounceRef.current) {
      clearTimeout(suggestDebounceRef.current);
      suggestDebounceRef.current = null;
    }
    const q = code.trim();
    if (q.length < 2 || !looksLikeManualQuery(q)) {
      setSuggestions([]);
      setSuggestOpen(false);
      setSuggestLoading(false);
      setSuggestFocusIdx(-1);
      return;
    }
    const cached = suggestCacheRef.current.get(q.toLowerCase());
    const cacheAt = suggestCacheAtRef.current.get(q.toLowerCase()) ?? 0;
    if (cached && Date.now() - cacheAt < SUGGEST_CACHE_TTL_MS) {
      setSuggestions(cached);
      setSuggestOpen(cached.length > 0);
      setSuggestLoading(false);
      setSuggestFocusIdx(-1);
      return;
    }
    setSuggestLoading(true);
    const controller = new AbortController();
    suggestDebounceRef.current = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/scan-awb/suggest?q=${encodeURIComponent(q)}&limit=${SUGGEST_LIMIT}`,
          { cache: "no-store", signal: controller.signal }
        );
        const data = await res.json();
        if (reqId !== suggestReqIdRef.current) return;
        if (data?.ok && Array.isArray(data.items)) {
          const items: SuggestItem[] = data.items;
          suggestCacheRef.current.set(q.toLowerCase(), items);
          suggestCacheAtRef.current.set(q.toLowerCase(), Date.now());
          setSuggestions(items);
          setSuggestOpen(items.length > 0);
        } else {
          setSuggestions([]);
          setSuggestOpen(false);
        }
      } catch {
        if (reqId === suggestReqIdRef.current) {
          setSuggestions([]);
          setSuggestOpen(false);
        }
      } finally {
        if (reqId === suggestReqIdRef.current) {
          setSuggestLoading(false);
          setSuggestFocusIdx(-1);
        }
      }
    }, SUGGEST_DEBOUNCE_MS);
    return () => {
      controller.abort();
      ++suggestReqIdRef.current;
      if (suggestDebounceRef.current) {
        clearTimeout(suggestDebounceRef.current);
        suggestDebounceRef.current = null;
      }
    };
  }, [code]);

  useEffect(() => {
    if (!awbListOpen) return;
    const controller = new AbortController();
    setAwbListLoading(true);
    setAwbListError(false);
    const loadAwbList = async () => {
      try {
        const res = await fetch("/api/scan-awb?list=1&limit=500", { signal: controller.signal });
        const data = await res.json();
        if (!res.ok || !Array.isArray(data?.items)) throw new Error("AWB list unavailable");
        setAwbList(data.items);
      } catch {
        if (!controller.signal.aborted) setAwbListError(true);
      } finally {
        if (!controller.signal.aborted) setAwbListLoading(false);
      }
    };
    void loadAwbList();
    return () => controller.abort();
  }, [awbListOpen]);

  const downloadPdf = async (url: string, fallbackName: string) => {
    const res = await fetch(url, { method: "GET", cache: "no-store" });
    const ct = res.headers.get("content-type") ?? "";
    if (!res.ok) {
      const data = ct.includes("application/json") ? await res.json().catch(() => ({})) : {};
      throw new Error((data as any).error ?? `Download failed (${res.status})`);
    }
    const blob = await res.blob();
    const dispo = res.headers.get("Content-Disposition") ?? "";
    const match = /filename\*?=(?:UTF-8''|)([^";\n]+)|filename="([^"]+)"/i.exec(dispo);
    const rawName = (match?.[1] || match?.[2] || "").trim();
    const filename = rawName.replace(/^["']|["']$/g, "") || fallbackName;
    const urlObj = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = urlObj;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(urlObj);
    return filename;
  };

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const isPackingSlipPendingError = (error: any) => {
    const message = String(error?.message ?? error ?? "").toLowerCase();
    return (
      message.includes("packing slip") ||
      message.includes("delivery bill") ||
      message.includes("delivery slip") ||
      message.includes("or72") ||
      message.includes("no packing slip")
    );
  };

  const downloadPackingSlipWithRetry = async (url: string, fallbackName: string) => {
    let lastError: any = null;
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await downloadPdf(url, fallbackName);
      } catch (err: any) {
        lastError = err;
        if (!isPackingSlipPendingError(err)) {
          break;
        }
        if (attempt < maxAttempts - 1) {
          const delay = Math.min(2000 * 1.6 ** attempt, 25000);
          await sleep(delay);
        }
      }
    }
    throw lastError;
  };

  const buildChannelAlert = (scan: ScanResult) => {
    const parts: string[] = [];
    if (scan.decathlon) {
      const ref = scan.decathlon.orderNumber || scan.decathlon.orderId || scan.decathlon.orderDbId || "—";
      parts.push(`Decathlon ${ref}`);
    }
    if (scan.galaxus) {
      const ref = scan.galaxus.orderNumber || scan.galaxus.orderId || scan.galaxus.orderDbId || "—";
      parts.push(`Galaxus ${ref}`);
    }
    if (parts.length === 0) return null;
    return `AWB ${scan.awb} → ${parts.join(" | ")}`;
  };

  const galaxusOrderRef = (g: NonNullable<ScanResult["galaxus"]>) =>
    String(g.orderNumber || g.orderId || g.orderDbId || "").trim() || "—";

  const shouldAutoGalaxusDirectLabel = (scan: ScanResult) =>
    shouldAutoGalaxusDirectLabelFor(scan);

  const runGalaxusDirectLabelFromScan = async (scan: ScanResult) => {
    const orderDbId = String(scan.galaxus?.orderDbId ?? "").trim();
    if (!orderDbId) {
      window.alert("Galaxus direct: no order id on scan.");
      return;
    }
    const lineId = String(
      scan.galaxus?.lineId ?? scan.stxInboundBuy?.lineId ?? ""
    ).trim();
    // Never call the whole-order path from AWB scan — that ships sibling pairs.
    if (!lineId) {
      window.alert(
        "Galaxus direct: scanned AWB has no line id — open Direct Delivery and ship selected pair."
      );
      return;
    }
    const requiresDeliveryNote = Boolean(scan.galaxus?.physicalDeliveryNoteRequired);
    await shipDirectOrderWithPicker({
      orderDbId,
      lineId,
      orderLabel: galaxusOrderRef(scan.galaxus!),
      requiresDeliveryNote,
      openUnits: scan.galaxus?.openUnits ?? [],
      unitSelection: scan.galaxus?.unitSelection ?? null,
    });
  };

  /**
   * Galaxus direct, AWB path: one open pair → label straight away; several open pairs
   * (or qty > 1) → picker with the other pairs' procurement / ETA, then partial DELR.
   */
  const shipDirectOrderWithPicker = async (params: {
    orderDbId: string;
    lineId: string;
    orderLabel: string;
    requiresDeliveryNote: boolean;
    openUnits: ScanDirectOpenUnitPayload[];
    unitSelection: ScanUnitSelectionPayload;
  }) => {
    const openUnits = params.openUnits.filter(
      (u) => Math.max(0, Number(u.remainingQuantity)) > 0
    );
    const needsPopup =
      params.unitSelection?.requiresPopup === true ||
      (!params.unitSelection &&
        (openUnits.length > 1 ||
          openUnits.some((u) => Math.max(0, Number(u.remainingQuantity)) > 1)));
    if (!needsPopup) {
      await runDirectLabelForOrder(
        params.orderDbId,
        { lineId: params.lineId, quantity: 1 },
        { requiresDeliveryNote: params.requiresDeliveryNote }
      );
      return;
    }
    const mappedUnits: DirectOpenUnit[] = openUnits.map((u) => ({
      lineId: String(u.lineId || u.lineItemId || ""),
      title: String(u.title || "Item").trim() || "Item",
      remainingQuantity: Math.max(0, Number(u.remainingQuantity) || 0),
      isScannedLine:
        Boolean(u.isScannedLine) || String(u.lineId || u.lineItemId) === params.lineId,
      size: u.size ?? u.variantTitle ?? null,
      procurement: u.procurement ?? [],
    }));
    if (mappedUnits.length === 0) {
      mappedUnits.push({
        lineId: params.lineId,
        title: "Item",
        remainingQuantity: 1,
        isScannedLine: true,
      });
    }
    const selection = await promptDirectShipSelection({
      channel: "galaxus",
      orderDbId: params.orderDbId,
      scannedLineId: params.lineId,
      orderLabel: params.orderLabel,
      requiresDeliveryNote: params.requiresDeliveryNote,
      openUnits: mappedUnits,
    });
    if (!selection || selection.length === 0) return;
    await runDirectLabelForOrder(params.orderDbId, selection, {
      requiresDeliveryNote: params.requiresDeliveryNote,
    });
  };

  const closeDirectShipPrompt = (selection: DirectShipSelection | null) => {
    if (selection == null) {
      try {
        pendingDirectDeliveryNoteWinRef.current?.close();
      } catch {
        // ignore
      }
      pendingDirectDeliveryNoteWinRef.current = null;
    }
    directShipPromptResolver.current?.(selection);
    directShipPromptResolver.current = null;
    setDirectShipPrompt(null);
  };

  /**
   * Multi-line / multi-qty direct: pick which pairs go in THIS parcel
   * (partial DELR), same idea as Direct Delivery / warehouse packing.
   */
  const promptDirectShipSelection = (params: {
    channel?: "galaxus" | "shopify";
    orderDbId: string;
    scannedLineId: string;
    orderLabel: string;
    requiresDeliveryNote?: boolean;
    openUnits: DirectOpenUnit[];
  }): Promise<DirectShipSelection | null> =>
    new Promise((resolve) => {
      const units = params.openUnits.filter((u) => u.remainingQuantity > 0);
      const selectedQtyByLineId: Record<string, number> = {};
      const scanned =
        units.find((u) => u.isScannedLine || u.lineId === params.scannedLineId) ??
        null;
      if (scanned) {
        selectedQtyByLineId[scanned.lineId] = 1;
      } else if (params.scannedLineId) {
        selectedQtyByLineId[params.scannedLineId] = 1;
      }
      directShipPromptResolver.current = resolve;
      setDirectShipPrompt({
        channel: params.channel ?? "galaxus",
        orderDbId: params.orderDbId,
        scannedLineId: params.scannedLineId,
        orderLabel: params.orderLabel,
        requiresDeliveryNote: Boolean(params.requiresDeliveryNote),
        openUnits: units,
        selectedQtyByLineId,
      });
    });

  const toggleDirectShipUnit = (lineId: string, checked: boolean, maxQty: number) => {
    setDirectShipPrompt((prev) => {
      if (!prev) return prev;
      const next = { ...prev.selectedQtyByLineId };
      if (checked) next[lineId] = Math.max(1, Math.min(maxQty, next[lineId] || 1));
      else delete next[lineId];
      return { ...prev, selectedQtyByLineId: next };
    });
  };

  const setDirectShipUnitQty = (lineId: string, qty: number, maxQty: number) => {
    const clamped = Math.min(maxQty, Math.max(1, Math.floor(Number(qty) || 1)));
    setDirectShipPrompt((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        selectedQtyByLineId: { ...prev.selectedQtyByLineId, [lineId]: clamped },
      };
    });
  };

  const submitDirectShipSelection = () => {
    if (!directShipPrompt) return;
    const selection: DirectShipSelection = Object.entries(
      directShipPrompt.selectedQtyByLineId
    )
      .map(([lineId, quantity]) => ({
        lineId,
        quantity: Math.max(0, Math.floor(Number(quantity) || 0)),
      }))
      .filter((x) => x.lineId && x.quantity > 0);
    if (selection.length === 0) {
      window.alert("Coche au moins une paire à mettre dans ce colis.");
      return;
    }
    // Pre-open DN tab inside the click gesture (before async label fetch).
    if (directShipPrompt.requiresDeliveryNote && typeof window !== "undefined") {
      try {
        pendingDirectDeliveryNoteWinRef.current?.close();
      } catch {
        // ignore
      }
      pendingDirectDeliveryNoteWinRef.current = window.open(
        "",
        "_blank",
        "noopener,noreferrer"
      );
    }
    closeDirectShipPrompt(selection);
  };

  // Auto-fire direct-delivery Swiss Post label for the oldest open direct
  // order matched by GTIN when nothing matched by AWB. Same print handling as
  // runGalaxusDirectLabelFromScan (server print or browser popup). Silently
  // swallows 409 (order not fully linked / already finalized) so the operator
  // still sees the GTIN fallback panel and can pick manually.
  const runDirectLabelForOrder = async (
    orderDbId: string,
    selection?: DirectShipSelection | { lineId: string; quantity: number },
    options?: { requiresDeliveryNote?: boolean }
  ) => {
    if (!orderDbId) return;
    const selectionList: DirectShipSelection = Array.isArray(selection)
      ? selection
          .map((s) => ({
            lineId: String(s.lineId || "").trim(),
            quantity: Math.max(0, Math.floor(Number(s.quantity) || 0)),
          }))
          .filter((s) => s.lineId && s.quantity > 0)
      : selection?.lineId
        ? [
            {
              lineId: String(selection.lineId).trim(),
              quantity: Math.max(1, Math.floor(Number(selection.quantity) || 1)),
            },
          ]
        : [];
    const shippedQtyTotal = selectionList.reduce((n, s) => n + s.quantity, 0);
    setFulfillLoading(true);
    setFulfillResult(null);
    const requiresDeliveryNoteHint = Boolean(options?.requiresDeliveryNote);
    const deliveryNoteWin =
      pendingDirectDeliveryNoteWinRef.current ??
      (requiresDeliveryNoteHint && typeof window !== "undefined"
        ? window.open("", "_blank", "noopener,noreferrer")
        : null);
    pendingDirectDeliveryNoteWinRef.current = null;
    try {
      const res = await fetch("/api/scan-galaxus-direct-label", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          orderDbId,
          includeLabelData: true,
          allowReprint: false,
          ...(selectionList.length > 0 ? { selection: selectionList } : {}),
        }),
      });
      const data: FulfillResponse & { error?: string; orderNumber?: string | null; galaxusOrderId?: string | null } =
        await res.json();
      if (res.status === 409) {
        try {
          deliveryNoteWin?.close();
        } catch {
          // ignore
        }
        setFulfillResult(data);
        return;
      }
      const orderRef = String(data.galaxusOrderId || data.orderNumber || "").trim() || "—";
      if (res.ok && data.ok && ["CREATED", "REPRINT", "ALREADY_FULFILLED"].includes(data.status ?? "")) {
        setShipmentVersion((version) => version + 1);
      }
      if (res.ok && data.ok && data.status === "ALREADY_FULFILLED") {
        try {
          deliveryNoteWin?.close();
        } catch {
          // ignore
        }
        setFulfillResult(data);
        window.alert(`Galaxus direct ${orderRef}: already fulfilled — no reprint.`);
        return;
      }
      if (res.ok && data.ok && (data.status === "CREATED" || data.status === "REPRINT")) {
        // Drop stale typeahead so fulfilled lines vanish immediately.
        suggestCacheRef.current.clear();
        suggestCacheAtRef.current.clear();
        // Mark selected lines done in the GTIN panel.
        let leftAfterShip = 0;
        let rescanMeta: DirectRescanHint | null = null;
        const qtyByLine = new Map(selectionList.map((s) => [s.lineId, s.quantity]));
        setResult((prev) => {
          if (!prev?.gtin?.orders?.length) return prev;
          const orders = prev.gtin.orders.map((c) => {
            const sameOrder =
              String(c.galaxusOrderDbId ?? "") === orderDbId ||
              (orderRef && String(c.galaxusOrderId ?? "") === orderRef) ||
              (data.orderNumber && String(c.orderNumber ?? "") === String(data.orderNumber));
            if (!sameOrder) return c;
            const lineKey = String(c.lineId ?? "").trim();
            const shippedThis = qtyByLine.get(lineKey);
            if (shippedThis == null) return c;
            const prevRemaining = Math.max(0, Number(c.remaining ?? 0));
            const nextRemaining = Math.max(0, prevRemaining - shippedThis);
            leftAfterShip += nextRemaining;
            if (nextRemaining > 0 && !rescanMeta) {
              rescanMeta = {
                gtin: String(prev.gtin?.gtin ?? "").trim(),
                productName: String(c.productName ?? prev.gtin?.productName ?? "").trim() || "Item",
                orderLabel: orderRef || orderDbId,
                shippedNow: shippedQtyTotal,
                remaining: nextRemaining,
              };
            }
            return {
              ...c,
              remaining: nextRemaining,
              shipped: Number(c.shipped ?? 0) + shippedThis,
            };
          });
          const openDirect = orders.filter(
            (c) =>
              (c.channel ?? "galaxus") === "galaxus" &&
              (c.isDirectDelivery || String(c.deliveryType ?? "").includes("direct")) &&
              Number(c.remaining ?? 0) > 0
          ).length;
          const totalOpen = orders.reduce((n, c) => n + Math.max(0, Number(c.remaining ?? 0)), 0);
          return {
            ...prev,
            gtin: {
              ...prev.gtin,
              orders,
              openDirect,
              totalOpen,
            },
          };
        });
        if (rescanMeta && leftAfterShip > 0) {
          setDirectRescanHint(rescanMeta);
          setCode("");
          requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
          });
        } else {
          setDirectRescanHint(null);
        }
      }
      const dn = presentDirectDeliveryNote({
        required:
          Boolean(data.physicalDeliveryNoteRequired) || requiresDeliveryNoteHint,
        url: data.deliveryNoteUrl,
        preOpenedWin: deliveryNoteWin,
        orderRef,
      });
      setFulfillResult({
        ...data,
        deliveryNoteNotice: dn.message,
      });
      if (res.ok && data.ok && data.labelData?.base64) {
        await presentScanLabel({
          labelData: data.labelData,
          browserPrintConfig: data.browserPrintConfig,
          printJobResult: data.printJobResult,
          deliveryNotePrintResult: data.deliveryNotePrintResult,
          blockedMessage:
            "Swiss Post label generated but popup blocked. Allow popups, then scan again.",
        });
      } else if (!res.ok || !data.ok) {
        window.alert(data.error || "Galaxus Swiss Post label failed");
      } else if (dn.message && !dn.opened) {
        window.alert(dn.message);
      }
    } catch (err: any) {
      try {
        deliveryNoteWin?.close();
      } catch {
        // ignore
      }
      setFulfillResult({ ok: false, error: err?.message || "Network error" });
      window.alert(err?.message || "Galaxus label network error");
    } finally {
      setFulfillLoading(false);
    }
  };

  const runGalaxusWarehouseLabelFromScan = async (scan: ScanResult) => {
    if (scan.galaxus?.source !== "galaxus_warehouse_shipment") return;
    const shipmentId = scan.galaxus.warehouseShipment?.shipmentId;
    if (!shipmentId) return;
    setFulfillLoading(true);
    setFulfillResult(null);
    try {
      const res = await fetch(
        `/api/galaxus/warehouse-shipments/${encodeURIComponent(shipmentId)}/label`,
        { method: "GET", cache: "no-store" }
      );
      const data: FulfillResponse & {
        source?: "swiss_post_document" | "sscc_label";
        trackingNumber?: string | null;
      } = await res.json();
      setFulfillResult(data);
      if (res.ok && data.ok && data.labelData?.base64) {
        await presentScanLabel({
          labelData: data.labelData,
          browserPrintConfig: data.browserPrintConfig,
          printJobResult: data.printJobResult,
          blockedMessage:
            "Warehouse label loaded but popup blocked. Allow popups, then scan again.",
        });
      } else if (res.status === 404) {
        window.alert(
          "Warehouse shipment has no label attached yet — open warehouse page to generate it."
        );
      } else {
        window.alert(data.error || "Warehouse label fetch failed");
      }
    } catch (err: any) {
      setFulfillResult({ ok: false, error: err?.message || "Network error" });
      window.alert(err?.message || "Warehouse label network error");
    } finally {
      setFulfillLoading(false);
    }
  };

  const resolveDecathlonOrderRef = (match: ScanResult["decathlon"]) =>
    match?.orderId || match?.orderDbId || "";

  const runFulfillmentDemoFromScan = async (scan: ScanResult) => {
    if (!scan.fulfillmentDemo || !scan.awb) return;
    setFulfillLoading(true);
    setFulfillResult(null);
    try {
      const res = await fetch("/api/scan-fulfillment-demo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: scan.awb }),
      });
      const data: {
        ok?: boolean;
        error?: string;
        channel?: ScanDemoChannel;
        documents?: ScanDemoDocument[];
        browserPrintConfig?: BrowserPrintConfig;
      } = await res.json();
      if (!res.ok || !data.ok || !data.documents?.length) {
        throw new Error(data.error || "Demo document generation failed");
      }

      const browserPrintEnabled = ENABLE_BROWSER_PRINT && (data.browserPrintConfig?.enabled ?? true);
      let openedLabels = 0;
      for (const doc of data.documents) {
        if (doc.type === "label") {
          const opened = browserPrintEnabled
            ? openLabelPrintDialog(
                { base64: doc.base64, mimeType: doc.mimeType },
                data.browserPrintConfig
              )
            : openLabelPreview({ base64: doc.base64, mimeType: doc.mimeType });
          if (opened) openedLabels += 1;
        } else {
          await downloadPdfFromBase64(doc.base64, doc.mimeType, doc.filename);
        }
      }

      const labelCount = data.documents.filter((doc) => doc.type === "label").length;
      const slipCount = data.documents.filter(
        (doc) => doc.type === "packing_slip" || doc.type === "delivery_note"
      ).length;
      const channelLabel = data.channel === "decathlon" ? "Decathlon (T4 long)" : "Galaxus direct";
      window.alert(
        `${channelLabel} demo ${scan.awb}\n` +
          `${openedLabels}/${labelCount} label print dialog(s) opened.\n` +
          `${slipCount} packing/delivery PDF(s) downloaded.\n` +
          `No Mirakl, Galaxus EDI, or Swiss Post API calls were made.`
      );
      setFulfillResult({ ok: true, status: "DEMO" });
    } catch (error: any) {
      setFulfillResult({ ok: false, error: error?.message || "Demo failed" });
      window.alert(error?.message || "Demo document generation failed");
    } finally {
      setFulfillLoading(false);
    }
  };

  const downloadPdfFromBase64 = async (base64: string, mimeType: string, filename: string) => {
    const blob = toBlobFromBase64(base64, mimeType || "application/pdf");
    const urlObj = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = urlObj;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(urlObj);
  };

  const printDecathlonLabelForOrder = async (orderRef: string) => {
    try {
      // CUPS reprint (uses SWISS_POST_PRINTER_MEDIA = 62x100mm).
      void fetch(`/api/decathlon/orders/${encodeURIComponent(orderRef)}/documents/label`, {
        method: "POST",
      }).catch(() => null);

      const res = await fetch(
        `/api/decathlon/orders/${encodeURIComponent(orderRef)}/documents/label`
      );
      if (!res.ok) return false;
      const blob = await res.blob();
      const buffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      const base64 = btoa(binary);
      if (ENABLE_BROWSER_PRINT) {
        openLabelPrintDialog(
          { base64, mimeType: "application/pdf", extension: "pdf" },
          { enabled: true, widthMm: 62, heightMm: 100, marginMm: 0 }
        );
      }
      return true;
    } catch {
      return false;
    }
  };

  const reprintDecathlonDocs = async (options: {
    orderId: string;
    shipmentId?: string | null;
  }) => {
    const orderRef = options.orderId;
    if (!orderRef) return;
    const shipmentId = String(options.shipmentId ?? "").trim();
    const slipUrl = shipmentId
      ? `/api/decathlon/orders/${orderRef}/documents/packing-slip?shipmentId=${encodeURIComponent(shipmentId)}`
      : `/api/decathlon/orders/${orderRef}/documents/packing-slip`;
    const slipName = shipmentId
      ? `decathlon-delivery_${orderRef}_${shipmentId}.pdf`
      : `decathlon-delivery_${orderRef}.pdf`;
    try {
      await downloadPackingSlipWithRetry(slipUrl, slipName);
    } catch {
      // OR72 may still be generating.
    }
    const printed = await printDecathlonLabelForOrder(orderRef);
    window.alert(
      printed
        ? `Decathlon ${orderRef}: packing slip + Swiss Post label reprinted.`
        : `Decathlon ${orderRef}: packing slip requested; label reprint failed (no stored PDF?).`
    );
  };

  const autoHandleDecathlon = async (match: ScanResult["decathlon"], awb: string) => {
    const orderRef = resolveDecathlonOrderRef(match);
    if (!orderRef) return;
    const state = String(match?.orderState ?? "").trim().toUpperCase();
    if (state && canceledStates.has(state)) {
      window.alert(`Decathlon order ${orderRef} is canceled; skipping fulfillment.`);
      return;
    }
    const lineId = String(match?.lineId ?? "").trim();
    const qty = Number(match?.quantity ?? 0) || 0;
    if (!lineId || qty <= 0) {
      window.alert(
        `Decathlon auto-fulfill skipped: missing line match for AWB ${awb || "(gtin)"}. Link AWB to line first.`
      );
      return;
    }
    try {
      const shipRes = await fetch(`/api/decathlon/orders/${orderRef}/ship`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          trackingNumber: awb,
          items: [{ lineId, quantity: qty }],
        }),
      });
      const shipData = await shipRes.json().catch(() => ({}));
      if (!shipRes.ok || !shipData.ok) {
        // Already shipped on Mirakl/DB → fall back to reprint docs.
        const msg = String(shipData.error ?? "").toLowerCase();
        if (
          msg.includes("already shipped") ||
          msg.includes("already ship") ||
          shipRes.status === 400
        ) {
          await reprintDecathlonDocs({ orderId: orderRef, shipmentId: null });
          return;
        }
        throw new Error(shipData.error ?? "Decathlon ship failed");
      }
      const shipmentId = String(shipData?.shipmentId ?? "").trim();
      const slipUrl = shipmentId
        ? `/api/decathlon/orders/${orderRef}/documents/packing-slip?shipmentId=${encodeURIComponent(shipmentId)}`
        : `/api/decathlon/orders/${orderRef}/documents/packing-slip`;
      const slipName = shipmentId
        ? `decathlon-delivery_${orderRef}_${shipmentId}.pdf`
        : `decathlon-delivery_${orderRef}.pdf`;
      let slipNote = "Packing slip not ready yet (OR72). Try again later.";
      try {
        const fn = await downloadPackingSlipWithRetry(slipUrl, slipName);
        slipNote = `Packing slip downloaded (${fn}).`;
      } catch {
        // Non-blocking: shipping can be ok while OR72 is still generating.
      }
      const labelPrinted = await printDecathlonLabelForOrder(orderRef);
      const labelNote = labelPrinted
        ? "Swiss Post label sent to printer / print dialog."
        : "Label stored but browser print failed.";
      if (shipData.reconciled) {
        window.alert(
          `Decathlon order ${orderRef}: Mirakl was already shipped; your dashboard DB is now synced. ${slipNote} ${labelNote}`
        );
      } else {
        window.alert(`Decathlon order ${orderRef} shipped. ${slipNote} ${labelNote}`);
      }
    } catch (error: any) {
      window.alert(
        `Decathlon auto-fulfill failed for AWB ${awb || "(gtin)"}: ${error?.message ?? "Unknown error"}`
      );
    }
  };

  const handleChannelActions = async (scan: ScanResult) => {
    if (scan.fulfillmentDemo) {
      await runFulfillmentDemoFromScan(scan);
      return;
    }
    if (scan.inboundHome && ENABLE_AUTO_HOME_RETURN) {
      await runReturnToHomeFromScan(scan);
      return;
    }
    if (scan.galaxus) {
      const ref = galaxusOrderRef(scan.galaxus);
      const isWarehouseFallback = scan.galaxus.source === "galaxus_warehouse_shipment";
      if (isWarehouseFallback) {
        const ws = scan.galaxus.warehouseShipment;
        const recipient = ws?.recipient
          ? [ws.recipient.name, ws.recipient.postalCode, ws.recipient.city, ws.recipient.countryCode]
              .filter(Boolean)
              .join(" · ")
          : "";
        const shippedAt = ws?.shippedAt ? new Date(ws.shippedAt).toLocaleString("de-CH") : "—";
        window.alert(
          `Galaxus warehouse order ${ref}\nAWB matched on Shipment.trackingNumber (no direct-delivery match).\n` +
            `Shipment: ${ws?.packageType ?? "PARCEL"} · ${ws?.shipmentDeliveryType ?? "warehouse"} · shipped ${shippedAt}\n` +
            `Carrier: ${ws?.carrierFinal ?? ws?.carrierRaw ?? "—"}\n` +
            `DELR: ${ws?.delrStatus ?? "—"}${ws?.delrSentAt ? ` (sent ${new Date(ws.delrSentAt).toLocaleString("de-CH")})` : ""}\n` +
            (recipient ? `Recipient: ${recipient}` : "")
        );
        if (
          ENABLE_AUTO_GALAXUS_WAREHOUSE_LABEL &&
          ws?.shipmentId &&
          !isActiveStxInboundBuy(scan)
        ) {
          await runGalaxusWarehouseLabelFromScan(scan);
        }
      } else if (scan.galaxus.isDirectDelivery) {
        if (ENABLE_AUTO_GALAXUS_DIRECT_LABEL && shouldAutoGalaxusDirectLabel(scan)) {
          await runGalaxusDirectLabelFromScan(scan);
        } else if (!ENABLE_AUTO_GALAXUS_DIRECT_LABEL) {
          window.alert(`Galaxus direct delivery ${ref}\nAuto label disabled — use Direct Delivery page.`);
        }
      } else {
        window.alert(
          `Galaxus — order ${ref}\nAWB is stored on GalaxusStockxMatch (marketplace).\nNo Shopify label / fulfill on this page.`
        );
      }
    } else if (
      ENABLE_AUTO_GALAXUS_DIRECT_LABEL &&
      scan.stxInboundBuy?.isDirectDelivery &&
      scan.stxInboundBuy.galaxusOrderDbId &&
      !scan.stxInboundBuy.orderCancelledAt
    ) {
      // AWB hit StxPurchaseUnit for a direct-delivery order but galaxusMatch
      // payload was missing — still auto-print Swiss Post label for THAT pair only.
      const lineId = String(scan.stxInboundBuy.lineId ?? "").trim();
      if (lineId) {
        await shipDirectOrderWithPicker({
          orderDbId: scan.stxInboundBuy.galaxusOrderDbId,
          lineId,
          orderLabel:
            String(
              scan.stxInboundBuy.galaxusOrderNumber ?? scan.stxInboundBuy.galaxusOrderId ?? ""
            ).trim() || scan.stxInboundBuy.galaxusOrderDbId,
          requiresDeliveryNote: false,
          openUnits: scan.stxInboundBuy.openUnits ?? [],
          unitSelection: scan.stxInboundBuy.unitSelection ?? null,
        });
      } else {
        window.alert(
          "Galaxus direct: inbound AWB matched order but no line id — use Direct Delivery Ship selected."
        );
      }
    }
    if (scan.decathlon) {
      const isDecWarehouseFallback = scan.decathlon.source === "decathlon_warehouse_shipment";
      if (isDecWarehouseFallback) {
        const ws = scan.decathlon.warehouseShipment;
        const ref =
          scan.decathlon.orderNumber ||
          scan.decathlon.orderId ||
          scan.decathlon.orderDbId ||
          "—";
        window.alert(
          `Decathlon warehouse order ${ref}\nAWB matched on DecathlonShipment.trackingNumber.\n` +
            `Carrier: ${ws?.carrierFinal ?? ws?.carrierRaw ?? "—"}\n` +
            `Shipped: ${ws?.shippedAt ? new Date(ws.shippedAt).toLocaleString("de-CH") : "—"}`
        );
      } else {
        if (!scan.galaxus) {
          const alertText = buildChannelAlert(scan);
          if (alertText) window.alert(alertText);
        }
        await autoHandleDecathlon(scan.decathlon, scan.awb);
      }
    } else if (!scan.galaxus) {
      const alertText = buildChannelAlert(scan);
      if (alertText) window.alert(alertText);
    }
  };

  const focusInput = () => {
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  /**
   * Best-effort packing-session resolver. Runs after the main scan.
   * - If scan resolves to a pending warehouse pair, appends to the local box.
   * - Silently no-ops on non-warehouse scans that were handled by other channels
   *   (direct delivery, home return, decathlon warehouse fallback) so the box
   *   isn't polluted.
   * - When mainScanHandled is false and no pair matches, surfaces reject reason
   *   as red text on the panel (never as an alert).
   */
  const tryAddScanToPackingSession = (
    scanCode: string,
    opts: { mainScanHandled: boolean }
  ): Promise<void> => {
    // Chain so each packing scan sees the previous one's committed unit before building its
    // request — prevents two scans of the same size from both claiming unitIndex 0.
    const run = packingScanChainRef.current.then(() =>
      doAddScanToPackingSession(scanCode, opts)
    );
    packingScanChainRef.current = run.catch(() => undefined);
    return run;
  };

  const doAddScanToPackingSession = async (
    scanCode: string,
    opts: { mainScanHandled: boolean }
  ) => {
    if (!scanCode.trim()) return;
    try {
      // Two rounds at most: when another station took the unit the route chose meanwhile (its carton is not in
      // the session we sent), the session is read again and the route is asked once more.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        // The route is told every pair of every open carton, of every station.
        const current = attempt === 0 ? packing.store.getSnapshot().all : (await packing.store.refresh()).all;
        const res = await fetch("/api/scan-awb/packing-session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            scanCode,
            scanSessionKey,
            session: current.map((e) => ({
              galaxusOrderId: e.galaxusOrderId,
              galaxusOrderLineId: e.lineId,
              unitIndex: e.unitIndex,
              supplierPid: e.supplierPid,
              gtin: e.gtin,
              scanCode: e.scanCode,
            })),
          }),
        });
        const data: PackingSessionApiResponse = await res.json();
        if (data.ok) {
          const entry: PackingSessionEntry = {
            scannedAt: new Date().toISOString(),
            scanCode,
            galaxusOrderId: data.matched.galaxusOrderId,
            galaxusOrderDbId: data.matched.galaxusOrderDbId,
            galaxusOrderNumber: data.matched.galaxusOrderNumber,
            orderDate: data.matched.orderDate,
            lineId: data.matched.lineId,
            lineNumber: data.matched.lineNumber,
            unitIndex: data.matched.unitIndex,
            supplierPid: data.matched.supplierPid,
            gtin: data.matched.gtin,
            productName: data.matched.productName,
            sizeEU: data.matched.sizeEU,
            physicalDeliveryNoteRequired: Boolean(data.matched.physicalDeliveryNoteRequired),
            shipToSummary: data.matched.shipTo?.summary ?? null,
            shipToKnown: data.matched.shipTo?.known ?? false,
            boxKey: data.matched.shipTo?.boxKey ?? PACKING_BOX_LEGACY_KEY,
            boxLabel: data.matched.shipTo?.label ?? "Unknown warehouse",
            resolvedVia: data.matched.resolvedVia,
          };
          // The server decides: the same unit of a line must never be in two open cartons, on any station.
          // Added one at a time (the scans are chained) so the next scan sees this unit before it asks the route.
          const outcome = await packing.store.add(entry);
          if (outcome.ok) {
            setPackingReject(null);
            // Stale success/error line invalid once box changes.
            setFinalizeStatus(null);
            return;
          }
          if (outcome.reason === "CONFLICT" && outcome.conflict.kind === "LINE_UNIT" && attempt === 0) continue;
          // Server returned a unit already in a box. Tell the operator instead of silently dropping it —
          // otherwise a duplicate-size scan looks like nothing happened.
          setPackingReject({
            scanCode,
            reason:
              outcome.reason === "CONFLICT"
                ? `${conflictMessage(outcome.conflict, "en")} (${entry.productName ?? entry.supplierPid ?? "pair"}${
                    entry.sizeEU ? ` ${entry.sizeEU}` : ""
                  }, unit ${entry.unitIndex + 1}) — no remaining unit to add.`
                : `Already in the box (${entry.productName ?? entry.supplierPid ?? "pair"}${
                    entry.sizeEU ? ` ${entry.sizeEU}` : ""
                  }, unit ${entry.unitIndex + 1}) — no remaining unit to add.`,
          });
          return;
        }
        // A warehouse pair that could not be assigned (all units already packed / no remaining)
        // must be surfaced even when another channel handled the main scan — the whole symptom
        // the operator sees is "I scan the 2nd pair and nothing happens".
        const reason = data.rejected?.reason || "Rejected";
        // Surface only "can't add another unit" conflicts when another channel handled the scan;
        // stay quiet for "not a warehouse pair" rejects (those fire on every non-warehouse scan).
        const isPackConflict = /already|assigned|packed|remaining/i.test(reason);
        if (!opts.mainScanHandled || isPackConflict) {
          setPackingReject({ scanCode, reason });
        }
        return;
      }
    } catch (err: any) {
      if (!opts.mainScanHandled) {
        setPackingReject({
          scanCode,
          reason: err?.message || "Network error",
        });
      }
    }
  };

  const closeSuggestions = () => {
    setSuggestOpen(false);
    setSuggestFocusIdx(-1);
    firstKeystrokeAtRef.current = null;
  };

  /** Pack ONE box (one warehouse). Other boxes stay open. */
  const handleFinalizeSession = async (boxKey: string) => {
    if (finalizeBusy) return;
    const snapshot = packing.store
      .getSnapshot()
      .mine.filter((e) => (e.boxKey ?? PACKING_BOX_LEGACY_KEY) === boxKey);
    if (snapshot.length === 0) return;
    const entries = snapshot.map((e) => ({
      galaxusOrderDbId: e.galaxusOrderDbId,
      galaxusOrderLineId: e.lineId,
      unitIndex: e.unitIndex,
      supplierPid: e.supplierPid,
      gtin: e.gtin,
      productName: e.productName,
    }));
    // Pre-open exactly 3 tabs in the click handler (popup-blocker safe).
    // Do NOT pass "noopener" — that makes window.open return null while still
    // leaving orphan about:blank tabs (user saw ~5 blank pages).
    const DOC_URLS_PER_SHIPMENT = 3; // packing slip, Swiss Post label, SSCC
    const preOpened: Window[] = [];
    for (let i = 0; i < DOC_URLS_PER_SHIPMENT; i += 1) {
      try {
        const win = window.open("about:blank", "_blank");
        if (win) {
          try {
            win.opener = null;
          } catch {
            // ignore
          }
          preOpened.push(win);
        }
      } catch {
        // ignore
      }
    }
    const consumeTab = (url: string) => {
      const tab = preOpened.shift();
      if (tab && !tab.closed) {
        try {
          tab.location.href = url;
          return;
        } catch {
          try {
            tab.close();
          } catch {
            // ignore
          }
        }
      }
      try {
        window.open(url, "_blank");
      } catch {
        // ignore
      }
    };
    const closeLeftoverTabs = () => {
      while (preOpened.length > 0) {
        const leftover = preOpened.shift();
        try {
          leftover?.close();
        } catch {
          // ignore
        }
      }
    };

    setFinalizeBusy(true);
    setFinalizeStatus(null);
    try {
      const res = await fetch("/api/scan-awb/packing-session/finalize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          entries,
          scanSessionKey,
        }),
      });
      const data = await res.json().catch(() => ({}));
      const results: Array<{
        ok?: boolean;
        error?: string;
        ssccUrl?: string | null;
        packingSlipUrl?: string | null;
        labelUrl?: string | null;
      }> = Array.isArray(data?.results) ? data.results : [];

      // Open SSCC → packing slip → Swiss Post label (warehouse UI order).
      for (const r of results) {
        if (!r?.ok) continue;
        if (r.ssccUrl) consumeTab(r.ssccUrl);
        if (r.packingSlipUrl) consumeTab(r.packingSlipUrl);
        if (r.labelUrl) consumeTab(r.labelUrl);
      }
      closeLeftoverTabs();

      const total = results.length || 0;
      if (results.some((r) => r?.ok)) setShipmentVersion((version) => version + 1);
      const failCount = Number(data?.errorCount ?? results.filter((r) => !r?.ok).length);
      if (res.ok && data?.ok && total > 0 && failCount === 0) {
        setFinalizeStatus({
          tone: "ok",
          text:
            total === 1
              ? `1 composite warehouse shipment done (${entries.length} pairs) — same as warehouse builder`
              : `${total} composite shipments done (${entries.length} pairs)`,
        });
        // Auto-clear: only on full success. Partial failures keep entries so
        // operator can retry. The carton is closed on the server (its pairs are free of every open
        // carton) and the browser copy (localStorage `scan.packingSession.entries.v1`) follows.
        await packing.store.close(snapshot, boxKey);
      } else if (total > 0) {
        const firstError =
          results.find((r) => !r?.ok)?.error || data?.error || "unknown error";
        setFinalizeStatus({
          tone: "error",
          text: `${failCount}/${total} failed: ${firstError}`,
        });
      } else {
        setFinalizeStatus({
          tone: "error",
          text: `${entries.length}/${entries.length} failed: ${
            data?.error || `HTTP ${res.status}`
          }`,
        });
      }
    } catch (err: any) {
      closeLeftoverTabs();
      setFinalizeStatus({
        tone: "error",
        text: `${entries.length}/${entries.length} failed: ${err?.message || "Network error"}`,
      });
    } finally {
      setFinalizeBusy(false);
    }
  };

  const handleSuggestionSelect = (item: SuggestItem) => {
    const canonical =
      item.gtin || item.supplierPid || item.buyerPid || item.orderNumber || item.orderId || "";
    setCode(canonical);
    setFulfillResult(null);
    closeSuggestions();

    // Preview only — NEVER auto-submit / auto-print / auto-pack from typeahead.
    if (item.kind === "shopify") {
      const synthetic: ScanResult = {
        ok: true,
        status: "FOUND",
        awb: canonical || item.lineId || item.orderId,
        manualShopifySuggest: true,
        manualSuggest: true,
        match: {
          shopifyOrderId: item.orderId,
          shopifyOrderName: item.orderNumber ?? null,
          shopifyLineItemId: item.lineId,
          lineItem: {
            title: item.productName,
            variantTitle: item.sizeEU ?? null,
            sku: item.supplierPid ?? null,
            quantity: 1,
          },
          trackingUrl: null,
        },
        decathlon: null,
        galaxus: null,
        inboundHome: null,
        gtin: null,
        stxInboundBuy: null,
      };
      setResult(synthetic);
      focusInput();
      return;
    }

    if (item.kind === "decathlon") {
      setResult({
        ok: true,
        status: "FOUND",
        awb: canonical || item.orderId,
        manualSuggest: true,
        match: null,
        decathlon: {
          orderId: item.orderId,
          orderDbId: item.orderDbId,
          orderNumber: item.orderNumber,
          lineId: item.lineId,
          quantity: 1,
          source: "decathlon_stockx_match",
        },
        galaxus: null,
        inboundHome: null,
        gtin: null,
        stxInboundBuy: null,
      });
      focusInput();
      return;
    }

    // galaxus_direct | galaxus_warehouse
    setResult({
      ok: true,
      status: "FOUND",
      awb: canonical || item.orderId,
      manualSuggest: true,
      match: null,
      decathlon: null,
      galaxus: {
        orderId: item.orderId,
        orderDbId: item.orderDbId,
        orderNumber: item.orderNumber,
        lineId: item.lineId,
        deliveryType: item.deliveryType ?? null,
        isDirectDelivery: item.kind === "galaxus_direct",
        allLinked: true,
        source: "galaxus_stockx_match",
      },
      inboundHome: null,
      gtin: null,
      stxInboundBuy: null,
    });
    focusInput();
  };

  const handleSubmit = async (
    overrideCode?: string,
    opts?: { fromScannerBurst?: boolean; fromSuggestion?: boolean }
  ) => {
    const startedAt = Date.now();
    const rawCode = overrideCode !== undefined ? overrideCode : code;
    const scanCodeForPacking = String(rawCode ?? "").trim();
    const allowAutoActions = shouldAllowScanAutoActions({
      code: scanCodeForPacking,
      fromScannerBurst: opts?.fromScannerBurst,
      fromSuggestion: opts?.fromSuggestion,
    });
    if (!scanCodeForPacking) {
      setResult({
        ok: false,
        status: "UNMATCHED",
        awb: "",
      } as ScanResult);
      focusInput();
      return;
    }
    // Typed junk ("allo") with no barcode shape: refuse to run scan pipeline.
    if (!allowAutoActions && looksLikeManualQuery(scanCodeForPacking) && !opts?.fromSuggestion) {
      // Keep suggestions open; do not fulfill anything.
      if (suggestions.length > 0) setSuggestOpen(true);
      focusInput();
      return;
    }
    setDirectRescanHint(null);
    setLoading(true);
    let mainScanHandled = false;
    let hasActiveStxInboundBuy = false;
    let inboundBuyForPacking: {
      orderCancelledAt: string | null;
      isWarehouse: boolean;
      isDirectDelivery: boolean;
    } | null = null;
    let gtinAutoChannelForPacking:
      | "galaxus_direct"
      | "shopify"
      | "decathlon"
      | null = null;
    let gtinRequiresChannelChoice = false;
    try {
      const res = await fetch("/api/scan-awb", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: rawCode, scanSessionKey }),
      });
      const data: ScanResult = await res.json();
      // Preserve manualSuggest if we ever route suggestion through submit.
      if (opts?.fromSuggestion) data.manualSuggest = true;
      const finishedAt = Date.now();
      setResult(data);
      setHistory((prev) => {
        const prevTs = prev[0]?.ts ? new Date(prev[0].ts).getTime() : null;
        const entry: HistoryItem = {
          ts: new Date().toISOString(),
          awb: data.awb,
          status: data.status,
          orderName: data.match?.shopifyOrderName,
          durationMs: finishedAt - startedAt,
          gapMs: prevTs ? startedAt - prevTs : undefined,
        };
        return [entry, ...prev].slice(0, 20);
      });

      hasActiveStxInboundBuy = isActiveStxInboundBuy(data);
      if (data.stxInboundBuy) {
        inboundBuyForPacking = {
          orderCancelledAt: data.stxInboundBuy.orderCancelledAt ?? null,
          isWarehouse: Boolean(data.stxInboundBuy.isWarehouse),
          isDirectDelivery: Boolean(data.stxInboundBuy.isDirectDelivery),
        };
      }

      // "Handled" means some channel took ownership. Used to silence packing
      // reject noise when the scan was legitimately a non-warehouse-pair path.
      mainScanHandled = Boolean(
        data.ok ||
          data.fulfillmentDemo ||
          data.inboundHome ||
          data.galaxus ||
          data.decathlon ||
          data.match ||
          data.gtin
      );

      // Autos only for real scanner / barcode input — never typed search / suggest.
      if (allowAutoActions) {
        await handleChannelActions(data);
      }

      // GTIN fallback auto-fulfill: AWB miss + product barcode hit.
      // Oldest open across Galaxus direct / Shopify / Decathlon (server picks
      // via `gtin.autoChannel`). Skip when any other channel already claimed.
      // Never auto when input came from typeahead / typed search.
      const gtinBlockedByOtherChannel =
        Boolean(data.galaxus) ||
        Boolean(data.inboundHome) ||
        Boolean(data.match) ||
        Boolean(data.stxInboundBuy) ||
        Boolean(data.decathlon);
      gtinRequiresChannelChoice =
        allowAutoActions &&
        !gtinBlockedByOtherChannel &&
        Boolean(data.gtin?.requiresChannelChoice);
      const gtinAutoChannel =
        allowAutoActions && !gtinBlockedByOtherChannel
          ? data.gtin?.autoChannel ?? null
          : null;
      gtinAutoChannelForPacking = gtinAutoChannel;

      if (gtinAutoChannel === "galaxus_direct") {
        const gtinAutoDirectOrderDbId =
          data.gtin?.autoDirectOrderDbId && (data.gtin.openDirect ?? 0) > 0
            ? data.gtin.autoDirectOrderDbId
            : null;
        if (ENABLE_AUTO_GALAXUS_DIRECT_LABEL && gtinAutoDirectOrderDbId) {
          const autoLineId = String(data.gtin?.autoDirectLineId ?? "").trim();
          const autoRow =
            data.gtin?.orders?.find(
              (o) =>
                o.channel !== "shopify" &&
                o.channel !== "decathlon" &&
                String(o.galaxusOrderDbId ?? "") === gtinAutoDirectOrderDbId &&
                o.isDirectDelivery &&
                Math.max(0, Number(o.remaining ?? 0)) > 0
            ) ?? null;
          const lineId = autoLineId || String(autoRow?.lineId ?? "").trim();
          const remaining = Math.max(
            0,
            Number(data.gtin?.autoDirectRemaining ?? autoRow?.remaining ?? 0)
          );
          if (lineId && remaining > 0) {
            const orderLabel =
              String(autoRow?.galaxusOrderId ?? data.gtin?.gtin ?? "").trim() ||
              gtinAutoDirectOrderDbId;
            const productName =
              String(autoRow?.productName ?? data.gtin?.productName ?? "").trim() || "Item";
            const requiresDeliveryNote = Boolean(autoRow?.physicalDeliveryNoteRequired);
            const unitSelection = data.gtin?.autoDirectUnitSelection;
            const openUnits = (data.gtin?.autoDirectOpenUnits ?? []).filter(
              (u) => Math.max(0, Number(u.remainingQuantity)) > 0
            );
            // Order-scoped: popup only when multi_line or multi_qty. Single unit → auto ship.
            const needsPopup =
              unitSelection?.requiresPopup === true ||
              (!unitSelection &&
                (openUnits.length > 1 ||
                  remaining > 1 ||
                  (openUnits.length === 1 &&
                    Math.max(0, Number(openUnits[0]?.remainingQuantity)) > 1)));

            if (!needsPopup) {
              await runDirectLabelForOrder(
                gtinAutoDirectOrderDbId,
                [{ lineId, quantity: 1 }],
                { requiresDeliveryNote }
              );
            } else {
              const mappedUnits: DirectOpenUnit[] = openUnits.map((u) => ({
                lineId: String(u.lineId || u.lineItemId || ""),
                title: String(u.title || "Item").trim() || "Item",
                remainingQuantity: Math.max(0, Number(u.remainingQuantity) || 0),
                isScannedLine:
                  Boolean(u.isScannedLine) ||
                  String(u.lineId || u.lineItemId) === lineId,
                size: u.size ?? null,
                procurement: u.procurement ?? [],
              }));
              // Fallback: if API didn't return openUnits, at least show scanned line.
              if (mappedUnits.length === 0) {
                mappedUnits.push({
                  lineId,
                  title: productName,
                  remainingQuantity: remaining,
                  isScannedLine: true,
                });
              }
              const selection = await promptDirectShipSelection({
                orderDbId: gtinAutoDirectOrderDbId,
                scannedLineId: lineId,
                orderLabel,
                requiresDeliveryNote,
                openUnits: mappedUnits,
              });
              if (selection && selection.length > 0) {
                await runDirectLabelForOrder(
                  gtinAutoDirectOrderDbId,
                  selection,
                  { requiresDeliveryNote }
                );
              }
            }
          }
        }
      } else if (gtinAutoChannel === "shopify" && ENABLE_AUTO_FULFILLMENT && data.gtin?.autoShopify) {
        const auto = data.gtin.autoShopify;
        const unitSelection = auto.unitSelection;
        const openUnits = auto.openUnits ?? [];
        const needsUnitAck = Boolean(unitSelection?.requiresPopup);
        await runFulfillFromScan(
          {
            ...data,
            ok: true,
            status: "FOUND",
            match: {
              shopifyOrderId: auto.shopifyOrderId,
              shopifyOrderName: auto.shopifyOrderName ?? null,
              shopifyLineItemId: auto.shopifyLineItemId,
              trackingUrl: null,
              unitSelection,
              openUnits,
            },
          },
          {
            scanStartedAt: new Date(startedAt).toISOString(),
            scanCompletedAt: new Date(finishedAt).toISOString(),
            gtinFulfill: true,
            unitSelectionConfirmed: !needsUnitAck,
          }
        );
      } else if (gtinAutoChannel === "decathlon" && data.gtin?.autoDecathlon) {
        const auto = data.gtin.autoDecathlon;
        // Do not pass product GTIN as Mirakl tracking — ship route falls back to
        // orderId then replaces with Swiss Post barcode after label generation.
        await autoHandleDecathlon(
          {
            orderId: auto.orderId,
            orderDbId: auto.orderDbId,
            orderNumber: null,
            orderState: null,
            lineId: auto.lineId,
            quantity: auto.quantity,
            source: null,
          },
          ""
        );
      } else if (
        allowAutoActions &&
        !gtinBlockedByOtherChannel &&
        !gtinAutoChannel &&
        data.gtin?.autoDecathlonReprint?.orderId
      ) {
        // GTIN hit an already-shipped Decathlon line — reprint packing slip + label.
        await reprintDecathlonDocs({
          orderId: data.gtin.autoDecathlonReprint.orderId,
          shipmentId: data.gtin.autoDecathlonReprint.shipmentId,
        });
      }

      if (
        allowAutoActions &&
        ENABLE_AUTO_FULFILLMENT &&
        data.ok &&
        data.match &&
        !data.galaxus &&
        !data.inboundHome &&
        !data.stxInboundBuy
      ) {
        await runFulfillFromScan(data, {
          scanStartedAt: new Date(startedAt).toISOString(),
          scanCompletedAt: new Date(finishedAt).toISOString(),
        });
      }
    } catch (err: any) {
      setResult({
        ok: false,
        status: "ERROR",
        awb: "",
        match: null,
        error: { message: err?.message || "Network error" },
      });
    } finally {
      setLoading(false);
      // Non-blocking: resolve packing-session assignment in the background so
      // scanner focus returns immediately. Warehouse inbound StockX buys MUST
      // be added to the box. Direct-delivery inbounds / GTIN channel claims skip.
      const scanShapeForGuard = {
        stxInboundBuy: inboundBuyForPacking,
      };
      if (
        allowAutoActions &&
        shouldAutoAddToPackingSession(scanShapeForGuard, {
          gtinAutoChannel: gtinAutoChannelForPacking,
          gtinRequiresChannelChoice,
        })
      ) {
        void tryAddScanToPackingSession(scanCodeForPacking, { mainScanHandled });
      }
      focusInput();
    }
  };

  const formatDuration = (ms?: number) => {
    if (ms == null) return "—";
    if (ms < 1000) return `${ms}ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${min}m ${rem.toFixed(0)}s`;
  };

  const formatFulfillErrorMessage = (data: { ok?: boolean; status?: string; error?: string } | null) => {
    if (!data || data.ok) return "";
    const err = String(data.error || "").toLowerCase();
    const st = String(data.status || "");
    if (st === "SHOPIFY_ERROR" && err.includes("order not found")) {
      return "login to shopify order not found, manual search";
    }
    return String(data.error || "");
  };

  const runReturnToHomeFromScan = async (scan: ScanResult) => {
    if (!scan?.inboundHome) return;
    const code = scan.awb || scan.inboundHome.stockxAwb || scan.inboundHome.stockxOrderNumber;
    if (!code) return;
    setFulfillLoading(true);
    setFulfillResult(null);
    try {
      const res = await fetch("/api/scan-return-to-home", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, includeLabelData: true }),
      });
      const data: FulfillResponse = await res.json();
      setFulfillResult(data);
      if (res.ok && data.ok && data.labelData?.base64) {
        await presentScanLabel({
          labelData: data.labelData,
          browserPrintConfig: data.browserPrintConfig,
          printJobResult: data.printJobResult,
          blockedMessage:
            "Home label generated but popup blocked. Allow popups, then scan again.",
        });
      } else if (!res.ok || !data.ok) {
        window.alert(data.error || "Home label generation failed");
      }
    } catch (err: any) {
      setFulfillResult({ ok: false, error: err?.message || "Network error" });
      window.alert(err?.message || "Home label network error");
    } finally {
      setFulfillLoading(false);
    }
  };

  const runFulfillFromScan = async (
    scan: ScanResult,
    options?: {
      allowAlreadyFulfilled?: boolean;
      scanStartedAt?: string;
      scanCompletedAt?: string;
      gtinFulfill?: boolean;
      unitSelectionConfirmed?: boolean;
      selectedUnits?: Array<{ lineItemId: string; quantity: number }>;
    }
  ) => {
    if (!scan?.awb || !scan?.match || scan.galaxus || scan.inboundHome || scan.stxInboundBuy) return;
    const allowAlreadyFulfilled = Boolean(options?.allowAlreadyFulfilled);
    const gtinFulfill = Boolean(options?.gtinFulfill);
    const unitSelection = (scan.match as any)?.unitSelection as
      | { requiresPopup?: boolean; reason?: string; totalOpenUnits?: number }
      | undefined;
    const openUnits = (scan.match?.openUnits ?? []) as NonNullable<ScanMatchPayload["openUnits"]>;

    // Multi-product / qty>1: operator picks exactly which items go in THIS parcel.
    // Unselected items stay open on Shopify (partial fulfillment).
    if (
      unitSelection?.requiresPopup &&
      !options?.unitSelectionConfirmed &&
      !(options?.selectedUnits && options.selectedUnits.length > 0)
    ) {
      const scannedId =
        openUnits.find((u) => u.isScannedLine)?.lineItemId ||
        openUnits.find((u) => u.lineItemId === scan.match?.shopifyLineItemId)?.lineItemId ||
        scan.match?.shopifyLineItemId ||
        openUnits[0]?.lineItemId ||
        "";
      const shopifyUnits: DirectOpenUnit[] = openUnits.map((u) => ({
        lineId: u.lineItemId,
        title: u.title,
        remainingQuantity: Math.max(0, Number(u.remainingQuantity) || 0),
        isScannedLine: u.lineItemId === scannedId,
        size: u.size ?? u.variantTitle ?? null,
        procurement: u.procurement ?? [],
      }));
      const selection = await promptDirectShipSelection({
        channel: "shopify",
        orderDbId: String(scan.match?.shopifyOrderId ?? ""),
        scannedLineId: scannedId,
        orderLabel:
          String(scan.match?.shopifyOrderName ?? scan.match?.shopifyOrderId ?? "").trim() ||
          "Shopify",
        requiresDeliveryNote: false,
        openUnits: shopifyUnits,
      });
      if (!selection || selection.length === 0) return;
      options = {
        ...options,
        unitSelectionConfirmed: true,
        selectedUnits: selection.map((row) => ({
          lineItemId: row.lineId,
          quantity: row.quantity,
        })),
      };
    }

    setFulfillLoading(true);
    setFulfillResult(null);
    const idempotencyKey = [
      "scan",
      String(scan.awb).toUpperCase(),
      String(scan.match?.shopifyLineItemId ?? ""),
      (options?.selectedUnits ?? []).length > 0
        ? (options?.selectedUnits ?? [])
            .map((u) => `${u.lineItemId}x${u.quantity}`)
            .sort()
            .join("+")
        : "1",
    ].join(":");
    try {
      const res = await fetch("/api/fulfill-from-awb", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          awb: scan.awb,
          trackingUrl: scan.match?.trackingUrl || null,
          shopifyOrderId: scan.match?.shopifyOrderId || null,
          // Keep the AWB-matched line: the server resolves the order from it; the exact
          // lines to ship travel in selectedUnits (may exclude the scanned line).
          shopifyLineItemId:
            scan.match?.shopifyLineItemId || options?.selectedUnits?.[0]?.lineItemId || null,
          selectedUnits: options?.selectedUnits ?? [],
          unitSelectionConfirmed: Boolean(options?.unitSelectionConfirmed),
          idempotencyKey,
          includeLabelData: true,
          allowAlreadyFulfilled,
          gtinFulfill,
          // Clients need the Shopify shipping email with Swiss Post tracking.
          notifyCustomer: true,
          scanSessionKey,
          scanStartedAt: options?.scanStartedAt ?? null,
          scanCompletedAt: options?.scanCompletedAt ?? null,
        }),
      });
      const data: FulfillResponse = await res.json();
      setFulfillResult(data);
      if (res.ok && data.ok && ["FULFILLED", "ALREADY_FULFILLED"].includes(data.status ?? "")) {
        setShipmentVersion((version) => version + 1);
      }
      if (data.status === "NEEDS_UNIT_SELECTION") {
        window.alert(
          data.error ||
            "Select exact units in the confirmation dialog — whole-order fulfill blocked."
        );
        return;
      }
      if (res.ok && data.ok && data.labelData?.base64) {
        await presentScanLabel({
          labelData: data.labelData,
          browserPrintConfig: data.browserPrintConfig,
          printJobResult: data.printJobResult,
          blockedMessage:
            "Label generated but popup blocked. Allow popups for this page, then scan again.",
        });
      } else if (!res.ok || !data.ok) {
        window.alert(
          formatFulfillErrorMessage(data) ||
            data.error ||
            data.userErrors?.[0]?.message ||
            `Label/fulfill failed (${data.status || res.status})`
        );
      } else if (!data.labelData?.base64) {
        window.alert(
          data.status === "ALREADY_FULFILLED"
            ? "Order already fulfilled — no new Swiss Post label was generated."
            : "Match OK but Swiss Post label missing from response — retry or open the order manually."
        );
      }
    } catch (err: any) {
      setFulfillResult({ ok: false, error: err?.message || "Network error" });
      window.alert(err?.message || "Fulfill network error");
    } finally {
      setFulfillLoading(false);
    }
  };

  const handleFulfill = async () => {
    if (!result?.awb || !result?.match || result.galaxus || result.stxInboundBuy) return;
    await runFulfillFromScan(result, {
      gtinFulfill: Boolean(result.manualShopifySuggest),
    });
  };

  const handleForceFulfill = async () => {
    if (!ENABLE_FORCE_FULFILL) return;
    if (!result?.awb || !result?.match || result.galaxus || result.stxInboundBuy) return;
    const openUnits =
      ((result.match as any)?.openUnits as Array<{
        lineItemId: string;
        title: string;
        remainingQuantity: number;
      }>) || [];
    const openSummary = openUnits.length
      ? openUnits
          .map((u) => `• ${u.title} ×${u.remainingQuantity}`)
          .join("\n")
      : "(no open units detected — order appears fully fulfilled)";
    const ok = window.confirm(
      `Force Fulfill will mark EVERY remaining open unit on this order as ` +
        `fulfilled AND print a Swiss Post label even if Shopify already has ` +
        `tracking.\n\nOpen units on this order:\n${openSummary}\n\n` +
        `Continue?`
    );
    if (!ok) return;
    await runFulfillFromScan(result, {
      allowAlreadyFulfilled: true,
      gtinFulfill: Boolean(result.manualShopifySuggest),
    });
  };


  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  };

  const statusColor = useMemo(() => {
    const s = result?.status;
    if (s === "FOUND") return "bg-green-50 border-green-200 text-green-800";
    if (s === "NOT_FOUND" || s === "UNMATCHED") return "bg-yellow-50 border-yellow-200 text-yellow-800";
    if (s === "ERROR") return "bg-red-50 border-red-200 text-red-800";
    return "bg-gray-50 border-gray-200 text-gray-800";
  }, [result?.status]);

  const pickInStockGtin = (gtin: string) => {
    const next = String(gtin ?? "").trim();
    if (!next) return;
    setCode(next);
    setFulfillResult(null);
    closeSuggestions();
    // Preview only — same as typeahead. Operator confirms / scans physical unit.
    void handleSubmit(next, { fromSuggestion: true });
  };

  // Opened from the shipping screen (/scan?code=…): show what the code answers. Nothing prints by itself.
  const openedWithCodeRef = useRef(false);
  useEffect(() => {
    if (openedWithCodeRef.current || !scanSessionKey) return;
    openedWithCodeRef.current = true;
    pickInStockGtin(new URLSearchParams(window.location.search).get("code") ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanSessionKey]);

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col items-center p-6">
      <InStockShipPanel onPickGtin={pickInStockGtin} shipmentVersion={shipmentVersion} />
      <div className="w-full max-w-3xl relative">
        <div className="mb-3 flex items-center gap-2 flex-wrap justify-end">
          <a
            href="/api/qz/override.crt"
            download="override.crt"
            className="px-3 py-1 text-sm rounded border border-amber-400 bg-amber-50 text-amber-950 hover:bg-amber-100 font-medium"
            title="Fichier public pour QZ Tray — coller dans le dossier QZ de ce Mac/PC"
          >
            Télécharger override.crt
          </a>
          {showQzControls ? (
          <div className="flex flex-col items-end gap-0.5">
            <div className="flex items-center gap-1 flex-wrap justify-end">
              <span
                title={
                  printStationStatus
                    ? `QZ: ${printStationStatus.reason} · printer=${printStationStatus.printerName || "—"} · format=${printStationStatus.labelFormat} · sign=${printStationStatus.qzSigningConfigured ? "ok" : "off"} · validated=${printStationStatus.silentPrintValidated}`
                    : "QZ Tray off"
                }
                className={
                  "px-2 py-0.5 text-xs rounded border " +
                  (printStationStatus?.readyForSilentPrint
                    ? "bg-emerald-50 border-emerald-300 text-emerald-800"
                    : "bg-gray-100 border-gray-300 text-gray-700")
                }
              >
                QZ:{" "}
                {printStationStatus?.readyForSilentPrint
                  ? `on · ${printStationStatus.labelFormat}`
                  : printStationStatus?.reason === "off" || !printStationStatus
                    ? "off"
                    : printStationStatus.reason}
              </span>
              <PrinterProfileSelect
                refreshKey={printStationStatus?.printerName}
                onChanged={() => void refreshPrintStation(false)}
              />
              <button
                type="button"
                onClick={() => setPrintStationWizardOpen(true)}
                className="px-2 py-0.5 text-xs rounded border border-violet-300 bg-violet-50 text-violet-900 hover:bg-violet-100"
              >
                Configurer ce poste
              </button>
              {printStationStatus?.readyForSilentPrint ? (
                <button
                  type="button"
                  onClick={() => void handleDeactivateQz()}
                  disabled={qzBusy}
                  className="px-2 py-0.5 text-xs rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                >
                  Off
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleActivateQz()}
                  disabled={qzBusy}
                  className="px-2 py-0.5 text-xs rounded border border-indigo-300 bg-indigo-50 text-indigo-900 hover:bg-indigo-100 disabled:opacity-50"
                >
                  {qzBusy ? "…" : "Activate"}
                </button>
              )}
            </div>
            <p className="max-w-[18rem] text-right text-[10px] leading-snug text-gray-500">
              Site VPS + QZ Tray sur cet ordi. Configurer = taille papier / test.
              Activate = auto-print.
            </p>
          </div>
          ) : null}
          {showLocalCupsBadge ? (
            <span
              title="Localhost: labels auto-print via CUPS (LOCAL_STATION) to Brother. No QZ, no browser dialog."
              className="px-2 py-0.5 text-xs rounded border bg-emerald-50 border-emerald-300 text-emerald-900"
            >
              Print: CUPS
            </span>
          ) : null}
          <a
            href="/scan/stats"
            className="px-3 py-1 text-sm bg-emerald-100 text-emerald-900 rounded hover:bg-emerald-200 transition-colors"
          >
            Timing
          </a>
          <a
            href="https://admin.shopify.com/store/resell-lausanne"
            target="_blank"
            rel="noopener noreferrer"
            className="px-3 py-1 text-sm bg-blue-100 text-blue-800 rounded hover:bg-blue-200 transition-colors"
          >
            Shopify Login
          </a>
          <button
            onClick={handleLogout}
            className="px-3 py-1 text-sm bg-gray-200 text-gray-700 rounded hover:bg-gray-300 transition-colors"
          >
            Logout
          </button>
        </div>
        <h1 className="text-3xl font-bold text-gray-900 mb-4 text-center">📦 Scan AWB / Barcode</h1>

        <div className="bg-white rounded-lg shadow p-6 flex flex-col items-center gap-4">
          {directRescanHint ? (
            <div className="w-full rounded-lg border-2 border-amber-400 bg-amber-50 px-4 py-3 text-amber-950">
              <div className="font-semibold">Rescan GTIN for the next unit</div>
              <p className="mt-1 text-sm">
                Shipped {directRescanHint.shippedNow} ·{" "}
                <span className="font-semibold">{directRescanHint.remaining} left</span> on order{" "}
                <span className="font-mono">{directRescanHint.orderLabel}</span>
                {directRescanHint.productName ? ` — ${directRescanHint.productName}` : ""}
              </p>
              <p className="mt-1 text-xs text-amber-900">
                Scan barcode <span className="font-mono font-semibold">{directRescanHint.gtin}</span>{" "}
                again when the next physical item is packed (or change qty in the popup to ship
                several at once).
              </p>
            </div>
          ) : null}
          <div className="relative w-full">
            <input
              ref={inputRef}
              value={code}
              onChange={(e) => {
                const next = e.target.value;
                const prevEmpty = code.length === 0;
                if (prevEmpty && next.length > 0) {
                  firstKeystrokeAtRef.current = Date.now();
                } else if (next.length === 0) {
                  firstKeystrokeAtRef.current = null;
                }
                setCode(next);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  if (suggestOpen && suggestions.length > 0) {
                    e.preventDefault();
                    setSuggestFocusIdx((i) => (i + 1) % suggestions.length);
                  }
                  return;
                }
                if (e.key === "ArrowUp") {
                  if (suggestOpen && suggestions.length > 0) {
                    e.preventDefault();
                    setSuggestFocusIdx((i) =>
                      i <= 0 ? suggestions.length - 1 : i - 1
                    );
                  }
                  return;
                }
                if (e.key === "Escape") {
                  if (suggestOpen) {
                    e.preventDefault();
                    closeSuggestions();
                  }
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  const startedAt = firstKeystrokeAtRef.current;
                  const isScannerBurst =
                    startedAt !== null &&
                    Date.now() - startedAt < SCANNER_BURST_THRESHOLD_MS;
                  if (
                    !isScannerBurst &&
                    suggestOpen &&
                    suggestFocusIdx >= 0 &&
                    suggestions[suggestFocusIdx]
                  ) {
                    // Preview only — never auto-fulfill from typeahead.
                    handleSuggestionSelect(suggestions[suggestFocusIdx]);
                    return;
                  }
                  closeSuggestions();
                  void handleSubmit(undefined, { fromScannerBurst: isScannerBurst });
                }
              }}
              onBlur={() => {
                // Delay so mousedown on a row still fires selection.
                setTimeout(() => setSuggestOpen(false), 120);
              }}
              onFocus={() => {
                if (suggestions.length > 0 && looksLikeManualQuery(code)) {
                  setSuggestOpen(true);
                }
              }}
              placeholder="Scan AWB / barcode (GTIN / SKU auto-adds to packing box)"
              className="w-full text-center text-xl px-4 py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
            />
            {suggestOpen && (suggestLoading || suggestions.length > 0) && (
              <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-white border border-gray-300 rounded-lg shadow-lg max-h-96 overflow-y-auto text-left">
                {suggestLoading && suggestions.length === 0 ? (
                  <div className="px-3 py-2 text-sm text-gray-500 flex items-center gap-2">
                    <span className="inline-block w-3 h-3 border-2 border-gray-300 border-t-indigo-500 rounded-full animate-spin" />
                    Searching…
                  </div>
                ) : null}
                {(() => {
                  const rows: JSX.Element[] = [];
                  let lastGroup: string | null = null;
                  suggestions.forEach((item, idx) => {
                    const groupKey =
                      (item.gtin || "").trim() ||
                      item.productName.trim().toLowerCase();
                    if (lastGroup !== null && groupKey !== lastGroup) {
                      rows.push(
                        <div
                          key={`div-${idx}`}
                          className="h-px bg-gray-200 mx-2"
                        />
                      );
                    }
                    lastGroup = groupKey;
                    const isFocus = idx === suggestFocusIdx;
                    const kindLabel =
                      item.kind === "galaxus_direct"
                        ? "Direct"
                        : item.kind === "galaxus_warehouse"
                          ? "Warehouse"
                          : item.kind === "shopify"
                            ? "Shopify"
                            : "Decathlon";
                    const kindClass =
                      item.kind === "galaxus_direct"
                        ? "bg-teal-100 text-teal-900"
                        : item.kind === "galaxus_warehouse"
                          ? "bg-sky-100 text-sky-900"
                          : item.kind === "shopify"
                            ? "bg-emerald-100 text-emerald-900"
                            : "bg-amber-100 text-amber-900";
                    rows.push(
                      <button
                        type="button"
                        key={item.id}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSuggestionSelect(item);
                        }}
                        onMouseEnter={() => setSuggestFocusIdx(idx)}
                        className={`w-full text-left px-3 py-2 text-sm border-b border-gray-100 last:border-b-0 ${
                          isFocus ? "bg-indigo-50" : "bg-white hover:bg-gray-50"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-medium text-gray-900 truncate">
                            {item.productName}
                          </div>
                          <span
                            className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold ${kindClass}`}
                          >
                            {kindLabel}
                          </span>
                        </div>
                        <div className="text-[11px] text-gray-600 mt-0.5 flex flex-wrap gap-x-2">
                          <span>Size {item.sizeEU || "—"}</span>
                          <span className="font-mono">
                            SKU {item.styleSku || item.supplierPid || "—"}
                          </span>
                          <span className="font-mono">
                            GTIN {item.gtin || "—"}
                          </span>
                        </div>
                        <div className="text-[11px] text-gray-500 mt-0.5 flex flex-wrap gap-x-2">
                          <span className="font-mono">
                            {item.orderNumber || item.orderId}
                          </span>
                          <span>
                            {new Date(item.orderDate).toLocaleDateString("de-CH")}
                          </span>
                          {item.customerCity ? <span>{item.customerCity}</span> : null}
                        </div>
                      </button>
                    );
                  });
                  return rows;
                })()}
              </div>
            )}
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => handleSubmit()}
              disabled={loading}
              className="px-4 py-2 bg-indigo-600 text-white rounded-md hover:bg-indigo-700 disabled:bg-gray-400"
            >
              {loading ? "Searching..." : "Search"}
            </button>
            <button
              onClick={() => {
                setCode("");
                setResult(null);
                closeSuggestions();
                focusInput();
              }}
              className="px-4 py-2 bg-gray-100 text-gray-800 rounded-md hover:bg-gray-200"
            >
              Clear
            </button>
          </div>
        </div>

        {/* Packing boxes — one open box per Galaxus warehouse, no pair limit. */}
        <div className="mt-6 border rounded-lg bg-white shadow p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="text-base font-semibold text-gray-900">
              Packing boxes · {packingSession.length} pair{packingSession.length === 1 ? "" : "s"}
              <span
                className={`ml-2 rounded px-1.5 py-0.5 align-middle text-[10px] font-medium ${
                  packing.snapshot.shared
                    ? "bg-green-100 text-green-800"
                    : "bg-amber-100 text-amber-900"
                }`}
                title={
                  packing.snapshot.shared
                    ? "Open boxes are kept on the server and seen by every station."
                    : "Server out of reach (or shared boxes not installed): boxes stay in this browser and are sent when it answers."
                }
              >
                {packing.snapshot.shared
                  ? `shared · ${packing.station?.label ?? "this station"}`
                  : "offline · this browser only"}
              </span>
            </div>
            {packingSession.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  void packing.store.remove(packingSession);
                  setPackingReject(null);
                  setFinalizeStatus(null);
                  setFinalizeBusy(false);
                }}
                className="px-3 py-1.5 text-sm rounded bg-gray-200 text-gray-800 hover:bg-gray-300"
              >
                Clear all boxes
              </button>
            )}
          </div>

          {packing.snapshot.notice && (
            <div className="mb-3 flex items-start justify-between gap-2 rounded border border-amber-400 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span>{packing.snapshot.notice}</span>
              <button
                type="button"
                onClick={() => packing.store.dismissNotice()}
                className="text-[11px] underline"
              >
                dismiss
              </button>
            </div>
          )}
          {packingReject && (
            <div className="mb-3 rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
              <span className="font-mono">{packingReject.scanCode || "(empty)"}</span> —{" "}
              {packingReject.reason}
            </div>
          )}
          {finalizeStatus && (
            <div
              className={`mb-3 rounded border px-3 py-2 text-sm font-medium ${
                finalizeStatus.tone === "ok"
                  ? "border-green-500 bg-green-50 text-green-900"
                  : "border-red-500 bg-red-50 text-red-800"
              }`}
            >
              {finalizeStatus.text}
            </div>
          )}
          <p className="text-xs text-gray-600 mb-3">
            Scan an AWB / GTIN / SKU per pair. Each pair goes to the box of the Galaxus warehouse its
            order ships to. No limit per box. Pack each box when full.
          </p>

          <div className="grid gap-4 md:grid-cols-2">
            {(() => {
              const boxes: Array<{ key: string; label: string; entries: PackingSessionEntry[] }> =
                PACKING_BOXES_DEFAULT.map((b) => ({ ...b, entries: [] }));
              for (const e of packingSession) {
                const key = e.boxKey ?? PACKING_BOX_LEGACY_KEY;
                let box = boxes.find((b) => b.key === key);
                if (!box) {
                  box = {
                    key,
                    label:
                      key === PACKING_BOX_LEGACY_KEY
                        ? "Older scans (address-grouped)"
                        : e.boxLabel || "Other address",
                    entries: [],
                  };
                  boxes.push(box);
                }
                box.entries.push(e);
              }
              return boxes.map((box) => {
                const orderCount = new Set(box.entries.map((e) => e.galaxusOrderDbId)).size;
                const shipSummary = box.entries.find((e) => e.shipToSummary)?.shipToSummary;
                const needsNote = box.entries.some((e) => e.physicalDeliveryNoteRequired);
                return (
                  <div
                    key={box.key}
                    className={`rounded-lg border p-3 ${
                      box.entries.length > 0 ? "border-green-400 bg-green-50/40" : "border-gray-200"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-semibold text-gray-900">
                        {box.label} · {box.entries.length} pair{box.entries.length === 1 ? "" : "s"}
                      </div>
                      {box.entries.length > 0 && (
                        <button
                          type="button"
                          onClick={() => void packing.store.remove(box.entries)}
                          className="text-[11px] text-gray-600 hover:underline"
                        >
                          clear box
                        </button>
                      )}
                    </div>
                    {shipSummary && <div className="text-xs text-gray-600 mt-0.5">{shipSummary}</div>}
                    {box.entries.length === 0 ? (
                      <p className="text-xs text-gray-500 mt-2">Empty.</p>
                    ) : (
                      <>
                        <div className="overflow-x-auto mt-2">
                          <table className="w-full text-xs border-collapse">
                            <thead>
                              <tr className="border-b text-gray-600 text-left">
                                <th className="py-1 pr-2">#</th>
                                <th className="py-1 pr-2">Shoe</th>
                                <th className="py-1 pr-2">Size</th>
                                <th className="py-1 pr-2">Order</th>
                                <th className="py-1"></th>
                              </tr>
                            </thead>
                            <tbody>
                              {box.entries.map((e, idx) => (
                                <tr
                                  key={`${e.lineId}-${e.unitIndex}-${idx}`}
                                  className="border-b align-top"
                                >
                                  <td className="py-1 pr-2 font-mono">{idx + 1}</td>
                                  <td className="py-1 pr-2">
                                    {e.productName || "—"}
                                    <div className="text-[10px] text-gray-500 font-mono">
                                      {e.gtin || e.supplierPid || "—"} · unit #{e.unitIndex + 1}
                                    </div>
                                  </td>
                                  <td className="py-1 pr-2">{e.sizeEU || "—"}</td>
                                  <td className="py-1 pr-2 font-mono">
                                    {e.galaxusOrderId}
                                    {e.galaxusOrderNumber ? ` (${e.galaxusOrderNumber})` : ""}
                                    <div className="text-[10px] text-gray-500">
                                      {new Date(e.orderDate).toLocaleDateString("de-CH")}
                                    </div>
                                  </td>
                                  <td className="py-1 text-right">
                                    <button
                                      type="button"
                                      onClick={() => void packing.store.remove([e])}
                                      className="text-red-700 hover:underline text-[11px]"
                                    >
                                      remove
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {needsNote && (
                          <div className="mt-2 rounded border-2 border-red-500 bg-red-50 px-2 py-1.5 text-xs text-red-900">
                            Delivery note required before sealing this box. Finalize opens delivery
                            note + label.
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleFinalizeSession(box.key)}
                          disabled={finalizeBusy}
                          className="w-full mt-2 px-3 py-2 rounded bg-green-700 text-white text-sm font-semibold hover:bg-green-800 disabled:opacity-50"
                        >
                          {finalizeBusy
                            ? "Creating shipment…"
                            : `Pack ${box.label} box — ${box.entries.length} pair${
                                box.entries.length === 1 ? "" : "s"
                              } · ${orderCount} order${orderCount === 1 ? "" : "s"}`}
                        </button>
                      </>
                    )}
                  </div>
                );
              });
            })()}
          </div>

          {packingOthers.length > 0 && (
            <div className="mt-4 rounded-lg border border-gray-300 bg-gray-50 p-3">
              <div className="text-sm font-semibold text-gray-800">
                Open on other stations · {packingOthers.length} pair
                {packingOthers.length === 1 ? "" : "s"}
              </div>
              <p className="mt-0.5 text-xs text-gray-600">
                These pairs are already in a box on another station: they cannot be added here. Taking one out
                frees it (only for a box that was left open).
              </p>
              <ul className="mt-2 divide-y text-xs">
                {packingOthers.map((e) => (
                  <li
                    key={e.serverId ?? `${e.station}-${e.lineId}-${e.unitIndex}`}
                    className="flex items-center justify-between gap-2 py-1"
                  >
                    <span>
                      <span className="font-semibold">{e.boxLabel || "Box"}</span> ·{" "}
                      <span className="font-mono">{e.stationLabel}</span> — {e.productName || "—"}
                      {e.sizeEU ? ` ${e.sizeEU}` : ""} · {e.galaxusOrderId}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (
                          window.confirm(
                            `This pair is in the box "${e.boxLabel || "Box"}" of station "${
                              e.stationLabel
                            }". Take it out of that box?`
                          )
                        ) {
                          void packing.store.remove([e]);
                        }
                      }}
                      className="text-[11px] text-red-700 hover:underline"
                    >
                      take out
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Result */}
        {result && (
          <div className={`mt-6 border rounded-lg p-4 ${statusColor}`}>
            <div className="flex items-center justify-between">
              <div className="text-lg font-semibold">Status: {result.status}</div>
              <div className="text-sm text-gray-600">AWB: {result.awb || "—"}</div>
            </div>
            {result.stxInboundBuy && (
              <div className="mt-4 rounded-lg border border-fuchsia-300 bg-fuchsia-50 p-4 text-fuchsia-950">
                <div className="font-semibold text-fuchsia-900">
                  Inbound StockX buy → Galaxus{" "}
                  {result.stxInboundBuy.isDirectDelivery ? "direct-delivery" : "warehouse"} order
                </div>
                <p className="text-sm mt-1">
                  Galaxus order:{" "}
                  <span className="font-mono">
                    {result.stxInboundBuy.galaxusOrderNumber ||
                      result.stxInboundBuy.galaxusOrderId ||
                      "—"}
                  </span>
                  {result.stxInboundBuy.stockxOrderNumber ? (
                    <>
                      {" "}
                      · StockX{" "}
                      <span className="font-mono">{result.stxInboundBuy.stockxOrderNumber}</span>
                    </>
                  ) : null}
                  {result.stxInboundBuy.awb ? (
                    <>
                      {" "}
                      · AWB <span className="font-mono">{result.stxInboundBuy.awb}</span>
                    </>
                  ) : null}
                </p>
                <p className="text-xs mt-1 text-fuchsia-800">
                  {result.stxInboundBuy.isDirectDelivery
                    ? "Shopify auto-fulfill blocked (stale OrderMatch). Galaxus Swiss Post label auto-prints for this direct-delivery inbound."
                    : "Shopify auto-fulfill blocked. Warehouse inbound — pair goes to packing session, not a Shopify customer label."}
                  {result.shopifyMatchSuppressed ? " (Stale OrderMatch with same AWB suppressed.)" : ""}
                </p>
                {result.stxInboundBuy.isDirectDelivery && result.stxInboundBuy.galaxusOrderDbId ? (
                  <a
                    href={`/galaxus/direct-delivery`}
                    className="mt-2 inline-block text-sm font-medium text-fuchsia-800 underline hover:text-fuchsia-950"
                  >
                    Open Direct Delivery →
                  </a>
                ) : result.stxInboundBuy.galaxusOrderDbId ? (
                  <a
                    href={`/galaxus/warehouse?orderId=${encodeURIComponent(result.stxInboundBuy.galaxusOrderDbId)}`}
                    className="mt-2 inline-block text-sm font-medium text-fuchsia-800 underline hover:text-fuchsia-950"
                  >
                    Open Galaxus warehouse for this order →
                  </a>
                ) : null}
              </div>
            )}
            {result.inboundHome && (
              <div className="mt-4 rounded-lg border border-violet-300 bg-violet-50 p-4 text-violet-950">
                <div className="font-semibold text-violet-900">Inbound StockX → home</div>
                <p className="text-sm mt-1">
                  Order <span className="font-mono">{result.inboundHome.stockxOrderNumber}</span>
                  {result.inboundHome.stockxAwb ? (
                    <>
                      {" "}
                      · AWB <span className="font-mono">{result.inboundHome.stockxAwb}</span>
                    </>
                  ) : null}
                </p>
                <p className="text-sm mt-1 text-violet-800">
                  Scan generates Swiss Post label to Solutions Manzinali, Chemin de bas de plan 6, 1030 Bussigny.
                </p>
                <button
                  type="button"
                  onClick={() => void runReturnToHomeFromScan(result)}
                  disabled={fulfillLoading}
                  className="mt-2 px-3 py-1.5 rounded bg-violet-800 text-white text-sm disabled:opacity-50"
                >
                  {fulfillLoading ? "Generating…" : "Print home label"}
                </button>
              </div>
            )}
            {result.fulfillmentDemo && (
              <div className="mt-4 rounded-lg border border-indigo-300 bg-indigo-50 p-4 text-indigo-950">
                <div className="font-semibold text-indigo-900">Fulfillment demo mode</div>
                <p className="text-sm mt-1">
                  Code <span className="font-mono">{result.awb}</span> ·{" "}
                  {result.fulfillmentDemo === "decathlon"
                    ? "Decathlon T4 long (2 parcels: label + packing slip each)"
                    : "Galaxus direct delivery (label + delivery note)"}
                </p>
                <p className="text-xs mt-1 text-indigo-800">
                  Offline demo — no Mirakl, Galaxus EDI, or live Swiss Post calls.
                </p>
                <button
                  type="button"
                  onClick={() => void runFulfillmentDemoFromScan(result)}
                  disabled={fulfillLoading}
                  className="mt-2 px-3 py-1.5 rounded bg-indigo-800 text-white text-sm disabled:opacity-50"
                >
                  {fulfillLoading ? "Generating…" : "Run demo documents again"}
                </button>
              </div>
            )}
            {result.galaxus?.source === "galaxus_warehouse_shipment" && (
              <div className="mt-4 rounded-lg border border-sky-300 bg-sky-50 p-4 text-sky-950">
                <div className="font-semibold text-sky-900">
                  Galaxus warehouse shipment (fallback)
                </div>
                <p className="text-sm mt-1">
                  Order:{" "}
                  <span className="font-mono">{galaxusOrderRef(result.galaxus)}</span>
                  {result.galaxus.warehouseShipment?.packageType ? (
                    <> · {result.galaxus.warehouseShipment.packageType}</>
                  ) : null}
                  {result.galaxus.warehouseShipment?.shipmentDeliveryType ? (
                    <> · {result.galaxus.warehouseShipment.shipmentDeliveryType}</>
                  ) : null}
                </p>
                <p className="text-sm mt-1">
                  AWB matched on{" "}
                  <code className="text-xs bg-sky-100 px-1 rounded">Shipment.trackingNumber</code>{" "}
                  — no direct-delivery match, order is a warehouse shipment.
                </p>
                <div className="text-sm mt-2 grid grid-cols-1 md:grid-cols-2 gap-1">
                  <div>
                    Carrier:{" "}
                    {result.galaxus.warehouseShipment?.carrierFinal ??
                      result.galaxus.warehouseShipment?.carrierRaw ??
                      "—"}
                  </div>
                  <div>
                    Shipped:{" "}
                    {result.galaxus.warehouseShipment?.shippedAt
                      ? new Date(result.galaxus.warehouseShipment.shippedAt).toLocaleString("de-CH")
                      : "—"}
                  </div>
                  <div>
                    DELR: {result.galaxus.warehouseShipment?.delrStatus ?? "—"}
                    {result.galaxus.warehouseShipment?.delrSentAt
                      ? ` (${new Date(result.galaxus.warehouseShipment.delrSentAt).toLocaleString("de-CH")})`
                      : ""}
                  </div>
                  <div>
                    Recipient:{" "}
                    {[
                      result.galaxus.warehouseShipment?.recipient?.name,
                      result.galaxus.warehouseShipment?.recipient?.postalCode,
                      result.galaxus.warehouseShipment?.recipient?.city,
                      result.galaxus.warehouseShipment?.recipient?.countryCode,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </div>
                </div>
                <a
                  href="/galaxus/warehouse"
                  className="mt-2 inline-block text-sm font-medium text-sky-800 underline hover:text-sky-950"
                >
                  Open Galaxus warehouse →
                </a>
              </div>
            )}
            {result.decathlon?.source === "decathlon_warehouse_shipment" && (
              <div className="mt-4 rounded-lg border border-sky-300 bg-sky-50 p-4 text-sky-950">
                <div className="font-semibold text-sky-900">
                  Decathlon warehouse shipment (fallback)
                </div>
                <p className="text-sm mt-1">
                  Order:{" "}
                  <span className="font-mono">
                    {result.decathlon.orderNumber ||
                      result.decathlon.orderId ||
                      result.decathlon.orderDbId ||
                      "—"}
                  </span>
                </p>
                <p className="text-sm mt-1">
                  AWB matched on{" "}
                  <code className="text-xs bg-sky-100 px-1 rounded">
                    DecathlonShipment.trackingNumber
                  </code>
                  .
                </p>
                <div className="text-sm mt-2 grid grid-cols-1 md:grid-cols-2 gap-1">
                  <div>
                    Carrier:{" "}
                    {result.decathlon.warehouseShipment?.carrierFinal ??
                      result.decathlon.warehouseShipment?.carrierRaw ??
                      "—"}
                  </div>
                  <div>
                    Shipped:{" "}
                    {result.decathlon.warehouseShipment?.shippedAt
                      ? new Date(result.decathlon.warehouseShipment.shippedAt).toLocaleString("de-CH")
                      : "—"}
                  </div>
                </div>
              </div>
            )}
            {result.galaxus && !result.fulfillmentDemo && result.galaxus.source !== "galaxus_warehouse_shipment" && (
              <div className="mt-4 rounded-lg border border-teal-300 bg-teal-50 p-4 text-teal-950">
                <div className="font-semibold text-teal-900">
                  Galaxus {result.galaxus.isDirectDelivery ? "direct delivery" : "marketplace"}
                </div>
                {result.manualSuggest ? (
                  <div className="mt-2 rounded border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                    Recherche manuelle — <strong>aucune action auto</strong>. Clique le bouton
                    ci-dessous pour ship / pack.
                  </div>
                ) : null}
                <p className="text-sm mt-1">
                  Order ref: <span className="font-mono">{galaxusOrderRef(result.galaxus)}</span>
                  {result.galaxus.isDirectDelivery ? (
                    <>
                      {" "}
                      ·{" "}
                      {result.galaxus.allLinked === false
                        ? "StockX not linked (print OK)"
                        : result.galaxus.alreadyFulfilled
                          ? "Fulfilled"
                          : "Linked"}
                      {result.galaxus.trackingNumber ? (
                        <>
                          {" "}
                          · Post <span className="font-mono">{result.galaxus.trackingNumber}</span>
                        </>
                      ) : null}
                    </>
                  ) : (
                    <> — AWB linked on <code className="text-xs bg-teal-100 px-1 rounded">GalaxusStockxMatch</code>. No Shopify label step here.</>
                  )}
                </p>
                {result.galaxus.isDirectDelivery && result.galaxus.physicalDeliveryNoteRequired ? (
                  <div className="mt-2 rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-950">
                    <span className="font-semibold">Delivery note required.</span> Generating the
                    Swiss Post label also opens the delivery note — put both in the parcel.
                  </div>
                ) : null}
                {result.galaxus.isDirectDelivery ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void runGalaxusDirectLabelFromScan(result)}
                      disabled={fulfillLoading}
                      className="px-3 py-1.5 rounded bg-teal-800 text-white text-sm disabled:opacity-50"
                    >
                      {fulfillLoading ? "Generating…" : "Generate Swiss Post label"}
                    </button>
                    <a
                      href="/galaxus/direct-delivery"
                      className="px-3 py-1.5 rounded bg-teal-100 text-teal-900 text-sm font-medium hover:bg-teal-200"
                    >
                      Open Direct Delivery →
                    </a>
                  </div>
                ) : (
                  <div className="mt-2 flex flex-wrap gap-2 items-center">
                    {result.manualSuggest ? (
                      <button
                        type="button"
                        onClick={() =>
                          void tryAddScanToPackingSession(
                            String(result.awb || code || "").trim(),
                            { mainScanHandled: true }
                          )
                        }
                        className="px-3 py-1.5 rounded bg-indigo-700 text-white text-sm"
                      >
                        Add to packing box
                      </button>
                    ) : null}
                    <a
                      href="/galaxus/warehouse"
                      className="inline-block text-sm font-medium text-teal-800 underline hover:text-teal-950"
                    >
                      Open Galaxus warehouse →
                    </a>
                  </div>
                )}
              </div>
            )}
            {result.gtin && (
              <div className="mt-4 rounded-lg border border-fuchsia-300 bg-fuchsia-50 p-4 text-fuchsia-950">
                <div className="font-semibold text-fuchsia-900">
                  Product GTIN {result.gtin.gtin}
                  {result.gtin.productName ? ` — ${result.gtin.productName}` : ""}
                </div>
                <p className="text-sm mt-1">
                  {result.gtin.totalOpen} open · {result.gtin.openDirect} Galaxus direct ·{" "}
                  {result.gtin.openWarehouse} Galaxus warehouse · {result.gtin.openShopify ?? 0}{" "}
                  Shopify · {result.gtin.openDecathlon ?? 0} Decathlon (of{" "}
                  {result.gtin.orders.length} recent lines).
                </p>
                {result.gtin.requiresChannelChoice ? (
                  <div className="mt-3 rounded-md border border-amber-500 bg-amber-50 px-3 py-3 text-amber-950">
                    <div className="font-semibold text-sm">
                      Même GTIN ouvert en warehouse ET direct — une seule paire physique
                    </div>
                    <p className="mt-1 text-xs">
                      Auto désactivé. Choisis où va <strong>cette</strong> unité (pas les deux).
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={fulfillLoading}
                        onClick={() => {
                          void tryAddScanToPackingSession(
                            String(result.gtin?.gtin || code || "").trim(),
                            { mainScanHandled: true }
                          );
                        }}
                        className="rounded bg-indigo-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                      >
                        Pack warehouse box
                      </button>
                      <button
                        type="button"
                        disabled={
                          fulfillLoading ||
                          !result.gtin.autoDirectOrderDbId ||
                          !result.gtin.autoDirectLineId
                        }
                        onClick={() => {
                          const orderDbId = String(result.gtin?.autoDirectOrderDbId ?? "").trim();
                          const lineId = String(result.gtin?.autoDirectLineId ?? "").trim();
                          if (!orderDbId || !lineId) return;
                          const autoRow =
                            result.gtin?.orders?.find(
                              (o) =>
                                String(o.galaxusOrderDbId ?? "") === orderDbId &&
                                o.isDirectDelivery
                            ) ?? null;
                          void runDirectLabelForOrder(
                            orderDbId,
                            { lineId, quantity: 1 },
                            {
                              requiresDeliveryNote: Boolean(
                                autoRow?.physicalDeliveryNoteRequired
                              ),
                            }
                          );
                        }}
                        className="rounded bg-teal-800 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                      >
                        Ship Galaxus direct + label
                      </button>
                    </div>
                  </div>
                ) : null}
                <p className="text-xs mt-1 text-fuchsia-800">
                  No shipping AWB matched this code; treating it as a product GTIN. Galaxus direct
                  asks how many to ship only when the order has multiple open units;
                  a single remaining unit ships and prints immediately. When Galaxus
                  requires a physical delivery note, that warning shows before ship and the note
                  opens with the Post label.
                </p>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-fuchsia-300 text-fuchsia-900 text-left">
                        <th className="py-1 pr-2">Channel</th>
                        <th className="py-1 pr-2">Order</th>
                        <th className="py-1 pr-2">Type</th>
                        <th className="py-1 pr-2">Ordered</th>
                        <th className="py-1 pr-2">Recipient</th>
                        <th className="py-1 pr-2">Qty</th>
                        <th className="py-1 pr-2">Remaining</th>
                        <th className="py-1 pr-2">Shipped/Reserved</th>
                        <th className="py-1">Ref</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.gtin.orders.map((o) => {
                        const remaining = Number(o.remaining ?? 0);
                        const closed = remaining <= 0 || Boolean(o.cancelledAt);
                        const channel = o.channel ?? "galaxus";
                        const orderLabel =
                          channel === "shopify"
                            ? o.shopifyOrderName || o.shopifyOrderId || o.orderNumber || "—"
                            : channel === "decathlon"
                              ? o.decathlonOrderId || o.orderNumber || "—"
                              : `${o.galaxusOrderId ?? ""}${o.orderNumber ? ` (${o.orderNumber})` : ""}`;
                        const typeLabel =
                          channel === "shopify"
                            ? "shopify"
                            : channel === "decathlon"
                              ? "decathlon"
                              : o.isDirectDelivery
                                ? o.physicalDeliveryNoteRequired
                                  ? "direct · DN required"
                                  : "direct"
                                : o.deliveryType || "warehouse";
                        const refLabel =
                          channel === "shopify"
                            ? o.shopifySku || o.shopifyLineItemId || "—"
                            : channel === "decathlon"
                              ? o.decathlonOrderState || "—"
                              : (o.stockxLinks ?? [])
                                  .map((l) => l.stockxOrderNumber || l.awb)
                                  .filter(Boolean)
                                  .join(", ") || "—";
                        return (
                          <tr
                            key={`${channel}:${o.lineId}`}
                            className={
                              "border-b border-fuchsia-200 align-top " +
                              (closed ? "opacity-60" : "")
                            }
                          >
                            <td className="py-1 pr-2">
                              <span className="inline-block px-1.5 py-0.5 rounded bg-fuchsia-100 text-fuchsia-900">
                                {channel}
                              </span>
                            </td>
                            <td className="py-1 pr-2 font-mono">{orderLabel}</td>
                            <td className="py-1 pr-2">
                              <span
                                className={
                                  "inline-block px-1.5 py-0.5 rounded " +
                                  (typeLabel === "direct"
                                    ? "bg-teal-100 text-teal-900"
                                    : typeLabel === "shopify"
                                      ? "bg-emerald-100 text-emerald-900"
                                      : typeLabel === "decathlon"
                                        ? "bg-orange-100 text-orange-900"
                                        : "bg-sky-100 text-sky-900")
                                }
                              >
                                {typeLabel}
                              </span>
                            </td>
                            <td className="py-1 pr-2 whitespace-nowrap">
                              {new Date(o.orderDate).toLocaleDateString("de-CH")}
                            </td>
                            <td className="py-1 pr-2">
                              {[
                                o.recipient?.name,
                                o.recipient?.postalCode,
                                o.recipient?.city,
                                o.recipient?.countryCode,
                              ]
                                .filter(Boolean)
                                .join(" · ") || "—"}
                            </td>
                            <td className="py-1 pr-2">{o.quantity}</td>
                            <td className="py-1 pr-2">
                              {closed ? (
                                <span className="inline-block px-1.5 py-0.5 rounded bg-gray-200 text-gray-700">
                                  {o.cancelledAt ? "cancelled" : "closed"}
                                </span>
                              ) : (
                                <span className="inline-block px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 font-semibold">
                                  {remaining} left
                                </span>
                              )}
                            </td>
                            <td className="py-1 pr-2 whitespace-nowrap">
                              {(o.shipped ?? 0)}/{(o.reserved ?? 0)}
                              {o.warehouseMarkedShippedAt ? " · marked" : ""}
                            </td>
                            <td className="py-1 font-mono text-[10px]">{refLabel}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {result.error && (
              <p className="text-sm mt-2 text-red-700">
                {result.error.message || "Error"} {result.error.code ? `(${result.error.code})` : ""}
              </p>
            )}

            {result.match && (
              <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
                <div className="bg-white bg-opacity-80 p-3 rounded border">
                  <h3 className="font-semibold text-gray-800 mb-1">Order</h3>
                  <div>Order #: {result.match.shopifyOrderName || "—"}</div>
                  <div>Order ID: {result.match.shopifyOrderId || "—"}</div>
                  <div>Line Item ID: {result.match.shopifyLineItemId || "—"}</div>
                  <div>Match: {result.match.matchConfidence || "—"} ({result.match.matchScore ?? "—"})</div>
                </div>
                <div className="bg-white bg-opacity-80 p-3 rounded border">
                  <h3 className="font-semibold text-gray-800 mb-1">Customer</h3>
                  <div>Name: {result.match.customer?.name || "—"}</div>
                  <div>Email: {result.match.customer?.email || "—"}</div>
                  <div>Phone: {result.match.customer?.phone || "—"}</div>
                  {result.match.shipToStore || result.match.isStorePickup ? (
                    <div className="mt-2 p-2 rounded border border-amber-300 bg-amber-50 text-amber-950">
                      <div className="font-semibold">
                        Ship to store · {result.match.pickupLabel || result.match.pickupLocation || "Store pickup"}
                      </div>
                      <div className="text-sm mt-1">
                        Label address:{" "}
                        {result.match.labelShippingAddress
                          ? [
                              result.match.labelShippingAddress.company,
                              result.match.labelShippingAddress.name
                                ? `(${result.match.labelShippingAddress.name})`
                                : null,
                              result.match.labelShippingAddress.address1,
                              result.match.labelShippingAddress.address2,
                              result.match.labelShippingAddress.zip,
                              result.match.labelShippingAddress.city,
                              result.match.labelShippingAddress.country,
                            ]
                              .filter(Boolean)
                              .join(", ")
                          : "—"}
                      </div>
                    </div>
                  ) : (
                    <div>
                      Address:{" "}
                      {result.match.customer?.shippingAddress
                        ? [
                            result.match.customer.shippingAddress.company,
                            result.match.customer.shippingAddress.address1,
                            result.match.customer.shippingAddress.address2,
                            result.match.customer.shippingAddress.zip,
                            result.match.customer.shippingAddress.city,
                            result.match.customer.shippingAddress.country,
                          ]
                            .filter(Boolean)
                            .join(", ")
                        : "—"}
                    </div>
                  )}
                </div>
                <div className="bg-white bg-opacity-80 p-3 rounded border md:col-span-2">
                  <h3 className="font-semibold text-gray-800 mb-1">Item</h3>
                  <div>Title: {result.match.lineItem?.title || "—"}</div>
                  <div>Variant/Size: {result.match.lineItem?.variantTitle || "—"}</div>
                  <div>SKU: {result.match.lineItem?.sku || "—"}</div>
                  <div>Qty: {result.match.lineItem?.quantity ?? "—"}</div>
                  <div>Tracking URL: {result.match.trackingUrl || "—"}</div>
                </div>
                {result.match.shopifyOrder && (
                  <div className="bg-white bg-opacity-80 p-3 rounded border md:col-span-2 text-xs space-y-1">
                    <h3 className="font-semibold text-gray-800 text-sm mb-1">Shopify order</h3>
                    <div>Name: {result.match.shopifyOrder.name || "—"}</div>
                    <div>Locale: {result.match.shopifyOrder.customerLocale || "—"}</div>
                    <div>
                      Payment:{" "}
                      {(result.match.shopifyOrder.paymentGatewayNames || []).join(", ") || "—"}
                    </div>
                    <div>
                      Shipping lines:{" "}
                      {(result.match.shopifyOrder.shippingLines || []).join(" · ") || "—"}
                    </div>
                    {(result.match.shopifyOrder.lineItems || []).length > 0 && (
                      <div className="mt-2 overflow-x-auto">
                        <div className="font-medium text-gray-700 mb-0.5">All line items</div>
                        <table className="w-full border-collapse text-left">
                          <thead>
                            <tr className="border-b text-gray-600">
                              <th className="py-0.5 pr-2">Qty</th>
                              <th className="py-0.5 pr-2">Title</th>
                              <th className="py-0.5 pr-2">Variant</th>
                              <th className="py-0.5">SKU</th>
                            </tr>
                          </thead>
                          <tbody>
                            {result.match.shopifyOrder.lineItems!.map((li) => (
                              <tr key={li.id} className="border-b border-gray-100">
                                <td className="py-0.5 pr-2">{li.quantity}</td>
                                <td className="py-0.5 pr-2">{li.title}</td>
                                <td className="py-0.5 pr-2">{li.variantTitle || "—"}</td>
                                <td className="py-0.5 font-mono">{li.sku || "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {ENABLE_AUTO_FULFILLMENT && (
              <div className="mt-4">
                <div className="flex flex-wrap gap-2">
                  <button
                    disabled={fulfillLoading || Boolean(result?.galaxus) || Boolean(result?.stxInboundBuy) || Boolean(result?.inboundHome)}
                    onClick={handleFulfill}
                    className="px-3 py-2 bg-purple-600 text-white rounded hover:bg-purple-700 disabled:bg-gray-400"
                    title={
                      result?.inboundHome
                        ? "StockX direct-delivery route: use return-to-home flow, never Shopify warehouse fulfill"
                        : result?.stxInboundBuy
                          ? "AWB is inbound StockX parcel for a Galaxus buy — do not print customer label"
                          : result?.galaxus
                            ? "Galaxus orders: no Shopify label on this page"
                            : undefined
                    }
                  >
                    {fulfillLoading ? "Processing..." : "Fulfill + Print Label"}
                  </button>
                  {ENABLE_FORCE_FULFILL ? (
                    <button
                      disabled={fulfillLoading || Boolean(result?.galaxus) || Boolean(result?.stxInboundBuy) || Boolean(result?.inboundHome)}
                      onClick={handleForceFulfill}
                      className="px-3 py-2 bg-amber-600 text-white rounded hover:bg-amber-700 disabled:bg-gray-400"
                      title={
                        result?.inboundHome
                          ? "StockX direct-delivery route: use return-to-home flow, never Shopify warehouse fulfill"
                          : result?.stxInboundBuy
                            ? "AWB is inbound StockX parcel for a Galaxus buy — do not print customer label"
                            : result?.galaxus
                              ? "Galaxus orders: no Shopify label on this page"
                              : "Force Fulfill: confirm every open unit before proceeding"
                      }
                    >
                      {fulfillLoading ? "Processing..." : "Force Fulfill"}
                    </button>
                  ) : null}
                </div>
                {result?.inboundHome ? (
                  <p className="text-xs text-gray-600 mt-1">
                    Disabled: StockX direct-delivery route detected for <span className="font-mono">{result.inboundHome.stockxOrderNumber}</span>. Use return-to-home flow; never warehouse fulfill.
                  </p>
                ) : result?.stxInboundBuy ? (
                  <p className="text-xs text-gray-600 mt-1">
                    Disabled: AWB is an inbound StockX parcel for Galaxus{" "}
                    {result.stxInboundBuy.isDirectDelivery ? "direct-delivery" : "warehouse"} order{" "}
                    <span className="font-mono">{result.stxInboundBuy.galaxusOrderNumber || result.stxInboundBuy.galaxusOrderId}</span>.
                    Old OrderMatch row with the same AWB was suppressed.
                  </p>
                ) : result?.galaxus ? (
                  <p className="text-xs text-gray-600 mt-1">Disabled: scan matched GalaxusStockxMatch (marketplace).</p>
                ) : null}
                {ENABLE_FORCE_FULFILL ? (
                  <p className="text-xs text-gray-600 mt-1">
                    Force Fulfill is destructive — a confirmation dialog lists every
                    open unit on this order before the request is sent. Never runs
                    automatically.
                  </p>
                ) : null}
                {fulfillResult && (
                  <div className="mt-3 text-sm">
                    {fulfillResult.ok ? (
                      <div className="text-green-700 space-y-0.5">
                        <div>
                          ✅ {fulfillResult.status}
                          {fulfillResult.galaxusOrderId || fulfillResult.orderNumber
                            ? ` · order ${fulfillResult.galaxusOrderId || fulfillResult.orderNumber}`
                            : ""}
                        </div>
                        {fulfillResult.trackingNumber ? (
                          <div className="text-xs font-mono text-green-800">
                            Tracking {fulfillResult.trackingNumber}
                          </div>
                        ) : null}
                        {fulfillResult.deliveryNoteNotice ? (
                          <div
                            className={`mt-1 rounded border px-2 py-1 text-xs ${
                              fulfillResult.deliveryNoteUrl
                                ? "border-amber-300 bg-amber-50 text-amber-950"
                                : "border-red-200 bg-red-50 text-red-800"
                            }`}
                          >
                            {fulfillResult.deliveryNoteNotice}
                            {fulfillResult.deliveryNoteUrl ? (
                              <>
                                {" "}
                                <a
                                  href={fulfillResult.deliveryNoteUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-semibold underline"
                                >
                                  Open delivery note
                                </a>
                              </>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="text-red-700">
                        ❌ {fulfillResult.status || "ERROR"}{" "}
                        {formatFulfillErrorMessage(fulfillResult) ||
                          fulfillResult.userErrors?.[0]?.message ||
                          ""}
                      </div>
                    )}
                  </div>
                )}
                {(fulfillResult?.labelFilePath || fulfillResult?.printJobResult) && (
                  <div className="mt-3 text-xs text-gray-700 whitespace-pre-wrap break-words">
                    <div className={fulfillResult?.ok ? "text-green-700" : "text-red-700"}>
                      {fulfillResult?.ok ? "✅ Label generated" : "❌ Label error"}
                    </div>
                    {fulfillResult?.labelFilePath && (
                      <div className="text-gray-500">
                        Stored at <span className="font-mono">{fulfillResult.labelFilePath}</span>
                      </div>
                    )}
                    {fulfillResult?.printJobResult && (
                      <div className="mt-1 text-gray-600">
                        {fulfillResult.printJobResult.ok
                          ? "Print job sent to the configured printer"
                          : fulfillResult.printJobResult.skipped
                          ? `Print skipped: ${fulfillResult.printJobResult.message || "disabled"}`
                          : `Print error: ${
                              fulfillResult.printJobResult.error ||
                              fulfillResult.printJobResult.message ||
                              "unknown"
                            }`}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* History */}
        {history.length > 0 && (
          <div className="mt-8 bg-white rounded-lg shadow p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-gray-800">Scan History (last 20)</h3>
              <button
                onClick={() => setHistory([])}
                className="text-xs text-gray-500 hover:text-gray-700 underline"
              >
                Clear history
              </button>
            </div>
            <div className="space-y-2 text-sm">
              {history.map((h, idx) => (
                <div key={`${h.ts}-${idx}`} className="flex flex-col md:flex-row md:justify-between border-b pb-1 gap-1">
                  <div className="text-gray-700">
                    {new Date(h.ts).toLocaleTimeString()} — {h.awb}
                  </div>
                  <div className="text-right text-gray-600">
                    {h.status} {h.orderName ? `(${h.orderName})` : ""}
                  </div>
                  <div className="text-xs text-gray-500">
                    Processing: {formatDuration(h.durationMs)} • Gap: {formatDuration(h.gapMs)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {qzPrinterPick ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
            <div
              className="w-full max-w-md rounded-lg bg-white p-5 shadow-xl"
              role="dialog"
              aria-modal="true"
              aria-labelledby="qz-printer-pick-title"
            >
              <h2 id="qz-printer-pick-title" className="text-lg font-semibold text-gray-900">
                QZ Tray — pick printer
              </h2>
              <p className="mt-1 text-xs text-gray-500">
                Need QZ Tray app installed + running. Type to filter.
              </p>
              <input
                type="search"
                autoFocus
                value={qzPrinterPick.filter}
                onChange={(e) =>
                  setQzPrinterPick((prev) =>
                    prev ? { ...prev, filter: e.target.value } : prev
                  )
                }
                placeholder="Brother, QL, Zebra…"
                className="mt-3 w-full rounded border border-gray-300 px-3 py-2 text-sm"
              />
              <ul className="mt-2 max-h-56 overflow-y-auto rounded border border-gray-200">
                {qzPrinterPick.printers
                  .filter((p) => {
                    const f = qzPrinterPick.filter.trim().toLowerCase();
                    if (!f) return true;
                    return p.toLowerCase().includes(f);
                  })
                  .map((p) => (
                    <li key={p}>
                      <button
                        type="button"
                        disabled={qzBusy}
                        onClick={() => void finishQzActivateWithPrinter(p)}
                        className="w-full border-b border-gray-100 px-3 py-2 text-left text-sm hover:bg-indigo-50 disabled:opacity-50"
                      >
                        {p}
                      </button>
                    </li>
                  ))}
              </ul>
              <div className="mt-4 flex justify-end">
                <button
                  type="button"
                  onClick={() => setQzPrinterPick(null)}
                  className="rounded border border-gray-300 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {directShipPrompt ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
            <div
              className="w-full max-w-lg rounded-lg bg-white p-5 shadow-xl"
              role="dialog"
              aria-modal="true"
              aria-labelledby="direct-ship-prompt-title"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeDirectShipPrompt(null);
                }
                if (e.key === "Enter" && !(e.target instanceof HTMLInputElement)) {
                  e.preventDefault();
                  submitDirectShipSelection();
                }
              }}
            >
              <h2 id="direct-ship-prompt-title" className="text-lg font-semibold text-gray-900">
                {directShipPrompt.channel === "shopify"
                  ? "Shopify — commande multi-produits : quels articles dans ce colis ?"
                  : "Galaxus direct — quelles paires dans ce colis ?"}
              </h2>
              <p className="mt-1 text-sm text-gray-600">
                Order{" "}
                <span className="font-mono font-medium">{directShipPrompt.orderLabel}</span>
              </p>
              <p className="mt-2 text-xs text-gray-500">
                {directShipPrompt.channel === "shopify" ? (
                  <>
                    Coche les articles que tu mets dans <strong>cette</strong> boîte. Les autres
                    restent ouverts sur Shopify (expédition partielle, tracking sur les articles
                    cochés seulement).
                  </>
                ) : (
                  <>
                    Comme un warehouse shipment : coche les paires que tu mets dans{" "}
                    <strong>cette</strong> boîte. Les autres restent ouvertes (partial DELR).
                  </>
                )}
              </p>
              {(() => {
                const totalOpen = directShipPrompt.openUnits.reduce(
                  (n, u) => n + Math.max(0, u.remainingQuantity),
                  0
                );
                const selectedCount = Object.values(
                  directShipPrompt.selectedQtyByLineId
                ).reduce((n, q) => n + Math.max(0, Number(q) || 0), 0);
                return (
                  <>
                    <p className="mt-1 text-sm text-gray-600">
                      <span className="font-semibold text-emerald-800">{selectedCount}</span>{" "}
                      sélectionnée(s) / {totalOpen} ouverte(s)
                    </p>
                    {totalOpen > 1 ? (
                      <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                        <strong>
                          Cette commande contient {totalOpen} paires encore ouvertes.
                        </strong>{" "}
                        Vérifie ci-dessous si les autres paires sont déjà livrées ou en route avant
                        de fermer ce colis.
                      </div>
                    ) : null}
                  </>
                );
              })()}
              <ul className="mt-3 max-h-[55vh] space-y-2 overflow-y-auto">
                {directShipPrompt.openUnits.map((u) => {
                  const maxQty = Math.max(1, u.remainingQuantity);
                  const selectedQty = directShipPrompt.selectedQtyByLineId[u.lineId];
                  const isSelected = selectedQty != null && selectedQty > 0;
                  const isScanned =
                    Boolean(u.isScannedLine) ||
                    u.lineId === directShipPrompt.scannedLineId;
                  return (
                    <li
                      key={u.lineId}
                      className={`rounded-md border px-3 py-2 text-sm ${
                        isScanned
                          ? "border-teal-400 bg-teal-50/60"
                          : "border-gray-200 bg-white"
                      }`}
                    >
                      <label className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={isSelected}
                          disabled={fulfillLoading}
                          onChange={(e) =>
                            toggleDirectShipUnit(u.lineId, e.target.checked, maxQty)
                          }
                        />
                        <span className="min-w-0 flex-1">
                          <span className="font-medium text-gray-900">
                            {u.title}
                            {u.size ? (
                              <span className="text-gray-500"> · {u.size}</span>
                            ) : null}
                          </span>
                          {isScanned ? (
                            <span className="ml-1 text-[10px] font-semibold uppercase text-teal-800">
                              scannée
                            </span>
                          ) : null}
                          <div className="mt-1 flex items-center gap-2 text-xs text-gray-600">
                            <span>×{u.remainingQuantity} restante(s)</span>
                            {isSelected && maxQty > 1 ? (
                              <>
                                <input
                                  type="number"
                                  min={1}
                                  max={maxQty}
                                  value={selectedQty}
                                  disabled={fulfillLoading}
                                  onChange={(e) =>
                                    setDirectShipUnitQty(
                                      u.lineId,
                                      Number(e.target.value),
                                      maxQty
                                    )
                                  }
                                  className="w-14 rounded border border-gray-300 px-1 py-0.5 text-xs"
                                />
                                <span className="text-gray-400">/ {maxQty}</span>
                              </>
                            ) : null}
                          </div>
                        </span>
                      </label>
                      <div className="ml-6 mt-2 space-y-1.5">
                        {(u.procurement ?? []).length > 0 ? (
                          (u.procurement ?? []).map((proc, index) => {
                            const status = String(proc.status ?? "").trim();
                            const statusTone = /deliver|livr|received|complete/i.test(status)
                              ? "border-emerald-200 bg-emerald-50 text-emerald-950"
                              : /ship|carrier|transit|route|pick.?up/i.test(status)
                                ? "border-blue-200 bg-blue-50 text-blue-950"
                                : "border-gray-200 bg-gray-50 text-gray-800";
                            const eta =
                              formatProcurementDate(proc.etaMax) ??
                              formatProcurementDate(proc.etaMin);
                            return (
                              <div
                                key={`${proc.source}-${proc.reference ?? index}-${proc.unitIndex}`}
                                className={`rounded border px-2.5 py-2 text-xs ${statusTone}`}
                              >
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                  <span className="font-semibold">{proc.supplier}</span>
                                  {proc.reference ? (
                                    <span className="font-mono text-[11px] opacity-75">
                                      {proc.reference}
                                    </span>
                                  ) : null}
                                  {status ? <span>· {status}</span> : null}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                                  {proc.trackingUrl ? (
                                    <a
                                      href={proc.trackingUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      onClick={(event) => event.stopPropagation()}
                                      className="font-semibold underline"
                                    >
                                      Tracking {proc.trackingNumber ?? "fournisseur"}
                                    </a>
                                  ) : proc.trackingNumber ? (
                                    <span>Tracking {proc.trackingNumber}</span>
                                  ) : null}
                                  {eta ? <span>ETA {eta}</span> : null}
                                </div>
                              </div>
                            );
                          })
                        ) : (
                          <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-900">
                            Aucun achat fournisseur lié — contrôle manuel nécessaire.
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              {directShipPrompt.requiresDeliveryNote ? (
                <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">
                  <div className="font-semibold">Delivery note required</div>
                  <div className="mt-0.5 text-xs">
                    Galaxus asked for a physical delivery note. Confirming ships the Post label and
                    opens the delivery note together — put both in the parcel.
                  </div>
                </div>
              ) : null}
              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => closeDirectShipPrompt(null)}
                  className="rounded border border-gray-300 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={submitDirectShipSelection}
                  disabled={
                    fulfillLoading ||
                    Object.values(directShipPrompt.selectedQtyByLineId).every(
                      (q) => !(Number(q) > 0)
                    )
                  }
                  className="rounded bg-emerald-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                >
                  {(() => {
                    const n = Object.values(
                      directShipPrompt.selectedQtyByLineId
                    ).reduce((sum, q) => sum + Math.max(0, Number(q) || 0), 0);
                    return n > 1
                      ? `Ship ${n} & print label`
                      : "Ship & print label";
                  })()}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* AWB List */}
        <details
          className="mt-8 bg-white rounded-lg shadow p-4"
          onToggle={(event) => setAwbListOpen(event.currentTarget.open)}
        >
          <summary className="mb-3 cursor-pointer text-sm font-semibold text-gray-800">
            AWB List (from DB)
          </summary>
          {awbListOpen && <>
          <div className="mb-2 text-xs text-gray-500">
            {awbListLoading ? "Loading…" : awbListError ? "Failed to load AWBs." : `${awbList.length} items`}
          </div>
          <input
            value={awbFilter}
            onChange={(e) => setAwbFilter(e.target.value)}
            placeholder="Filter by AWB or order #"
            className="w-full mb-3 px-3 py-2 border rounded text-sm"
          />
          <div className="max-h-80 overflow-y-auto text-sm">
            {awbList
              .filter((a) => {
                if (!awbFilter.trim()) return true;
                const q = awbFilter.trim().toLowerCase();
                return (
                  a.awb.toLowerCase().includes(q) ||
                  (a.shopifyOrderName || "").toLowerCase().includes(q)
                );
              })
              .map((a) => (
                <div key={`${a.awb}-${a.shopifyOrderId || ""}`} className="flex justify-between border-b py-2">
                  <div className="text-gray-800">
                    <span className="font-mono">{a.awb}</span>
                    {a.shopifyOrderName ? ` — ${a.shopifyOrderName}` : ""}
                  </div>
                  <div className="text-gray-500">
                    {a.shopifyCreatedAt
                      ? new Date(a.shopifyCreatedAt).toLocaleDateString("de-CH")
                      : "—"}
                  </div>
                </div>
              ))}
            {!awbListLoading && !awbListError && awbList.length === 0 && (
              <div className="text-gray-500">No AWBs found in DB.</div>
            )}
          </div>
          </>}
        </details>
      </div>

      <PrintStationWizard
        open={printStationWizardOpen}
        onClose={() => setPrintStationWizardOpen(false)}
        onSaved={(_config: PrintStationConfig, status) => {
          setPrintStationStatus(status);
          setPrintStationWizardOpen(false);
        }}
      />
    </div>
  );
}

