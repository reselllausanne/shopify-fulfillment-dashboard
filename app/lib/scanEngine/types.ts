/**
 * The words of the /scan engine: what /api/scan-awb answers and what the label routes answer.
 * Moved out of app/scan/page.tsx unchanged, so the packing desk (app/warehouse/emballage) reads the same shapes.
 */

export type ScanStatus = "FOUND" | "NOT_FOUND" | "UNMATCHED" | "ERROR";

export type ScanShopifyOrderExtras = {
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

export type ScanMatchPayload = {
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

export type ScanUnitSelectionPayload = {
  requiresPopup?: boolean;
  reason?: string;
  totalOpenUnits?: number;
  openLineCount?: number;
} | null;

export type ScanDirectOpenUnitPayload = {
  lineItemId: string;
  lineId?: string;
  title: string;
  remainingQuantity: number;
  isScannedLine?: boolean;
  size?: string | null;
  variantTitle?: string | null;
  procurement?: DirectProcurementInfo[];
};

export type ScanDemoChannel = "decathlon" | "galaxus";

export type ScanDemoDocument = {
  parcelIndex: number;
  type: "label" | "packing_slip" | "delivery_note";
  base64: string;
  mimeType: string;
  filename: string;
};

export type ScanResult = {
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
    imageUrl?: string | null;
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
  /**
   * AWB with no pre-link: the last inbound StockX packages matched against open Shopify lines. `package` is the
   * parcel as StockX describes it (SKU, size, name), set whenever the AWB names a known inbound package.
   */
  shopifyAwbFallback?: {
    status: "exact" | "ambiguous" | "none";
    reason?: string;
    package?: {
      awb: string;
      sku: string | null;
      sizeEU: string | null;
      productName: string | null;
      purchaseDate?: string | null;
      stockxOrderNumber?: string | null;
      stockxAccountKey?: string | null;
    };
  } | null;
  /** Live StockX lookup of an unknown carrier number: the buy it belongs to, and whether a Galaxus order claims it. */
  stockxLive?: {
    found: boolean;
    reason?: string;
    stockxOrderNumber?: string | null;
    galaxusLinked?: { galaxusOrderId: string } | null;
  } | null;
  error?: { message?: string; code?: string };
};

export type BrowserPrintConfig = {
  enabled?: boolean;
  widthMm?: number;
  heightMm?: number;
  marginMm?: number;
};

export type LabelDataPayload = {
  base64?: string;
  mimeType?: string;
  extension?: string;
};

export type PrintJobClientResult = {
  ok?: boolean;
  skipped?: boolean;
  message?: string;
  error?: string;
};

export type FulfillResponse = {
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

export type DirectOpenUnit = {
  lineId: string;
  title: string;
  remainingQuantity: number;
  isScannedLine?: boolean;
  size?: string | null;
  procurement?: DirectProcurementInfo[];
};

export type DirectProcurementInfo = {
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

export type DirectShipSelection = Array<{ lineId: string; quantity: number }>;

export type PackingSessionApiResponse =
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

export type SuggestKind = "galaxus_direct" | "galaxus_warehouse" | "decathlon" | "shopify";

export type SuggestItem = {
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
  imageUrl?: string | null;
};
