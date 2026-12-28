import { after, NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { warehouseShadowGate } from "@/lib/warehouseShipGate";
import {
  buildLineItemsByFulfillmentOrder,
  createFulfillment,
  createFulfillmentEvent,
  fetchOrderFulfillmentMap,
  fetchOrderIdByName,
  fetchOrderShippingInfo,
  orderHasTrackingNumber,
} from "@/lib/shopifyFulfillment";
import { normalizeSwissPostRecipientPhone, requestSwissPostLabel } from "@/lib/swissPost";
import {
  buildSwissPostRecipientNameFields,
  sanitizeStreetForSwissPost,
} from "@/lib/swissPostRecipient";
import {
  describeSwissPostValidationErrors,
  parseSwissPostValidationErrors,
} from "@/lib/swissPostRecipientHeal";
import {
  buildEurosenderOrder,
  fetchPickupPlace,
  createEurosenderOrder,
  fetchShippedLines,
  scheduleLatestPickup,
  shouldShipWithEurosender,
  todayPickupDate,
  validateEurosenderOrderWithPickup,
  waitForEurosenderLabel,
} from "@/lib/eurosender";
import { pickLineDeliveryMode, resolveSwissPostPrzl } from "@/lib/swissPostShipping";
import {
  getStaffRoleFromRequest,
  resolveSwissPostFrankingLicenseForRole,
} from "@/app/lib/staffAuth";
import {
  buildFulfillmentTimingFields,
  parseOptionalDate,
  resolveStockxDeliveredForMatches,
} from "@/lib/fulfillmentTiming";
import { normalizeInboundHomeAwb } from "@/app/lib/stockxInboundHomeRoutes";
import { findBlockedDirectDeliveryRoute } from "@/app/api/fulfill-from-awb/directDeliveryGuard";
import {
  buildSwissPostTrackingUrl,
  guardSwissPostFulfillmentTracking,
} from "@/app/lib/swissPostCustomerTracking";
import { upsertShopifyFulfillmentExpenses } from "@/shopify/fulfillmentExpenses";
import { notifyCustomerShippedViaLaPoste } from "@/app/lib/notifications/shopifyShippedEmail";
import { isLocalStation, maybePrintLabelLocally } from "@/lib/printEnv";
import {
  beginFulfillAttempt,
  completeFulfillAttempt,
  failFulfillAttemptBeforeExternal,
  markExternalSideEffectConfirmed,
  markExternalSideEffectUnknown,
  markExternalSideEffectUnknownBeforeRequest,
  reconcileFulfillAttempt,
  FulfillLockTableMissingError,
} from "@/lib/fulfillIdempotency";
import {
  assertForceFulfillDisabled,
  resolveFulfillLineItems,
} from "@/lib/forceFulfillGuard";
import {
  decideFulfillUnitSelection,
  fulfillScanIdempotencyKey,
  validateFulfillUnitSelection,
} from "@/lib/shopifyFulfillUnitSelection";
import { listAllOpenUnits } from "@/lib/shopifyOrderOpenSiblings";
import { isPersistableScannedAwb } from "@/lib/scan/awbPersist";
import { isKnownProductGtin } from "@/lib/scan/knownGtin";

const LABEL_OUTPUT_DIR =
  process.env.SWISS_POST_LABEL_OUTPUT_DIR ||
  path.join(process.cwd(), "swiss-post-labels");

type PrintJobResult = {
  ok: boolean;
  skipped?: boolean;
  stdout?: string;
  stderr?: string;
  error?: string;
  message?: string;
};

type LabelDataPayload = {
  base64: string;
  mimeType: string;
  extension: string;
};

type BrowserPrintConfig = {
  enabled: boolean;
  widthMm: number;
  heightMm: number;
  marginMm: number;
};

function resolveBooleanFlag(raw: string | undefined, defaultValue: boolean) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return defaultValue;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return defaultValue;
}

function resolveNumber(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
) {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function extensionToMimeType(extension: string) {
  const ext = String(extension || "").trim().toLowerCase();
  if (ext === "pdf") return "application/pdf";
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "svg") return "image/svg+xml";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  return "application/octet-stream";
}

function resolveBrowserPrintConfig(): BrowserPrintConfig {
  return {
    enabled: resolveBooleanFlag(process.env.SCAN_BROWSER_PRINT_ENABLED, true),
    widthMm: resolveNumber(process.env.SCAN_BROWSER_PRINT_WIDTH_MM, 62, 20, 300),
    heightMm: resolveNumber(process.env.SCAN_BROWSER_PRINT_HEIGHT_MM, 100, 20, 400),
    marginMm: resolveNumber(process.env.SCAN_BROWSER_PRINT_MARGIN_MM, 0, 0, 25),
  };
}

function isBrowserPrintAllowedForRole(role: "admin" | "logistics" | null) {
  return role === "logistics";
}

async function ensureLabelDirectory() {
  try {
    await fs.mkdir(LABEL_OUTPUT_DIR, { recursive: true });
  } catch (error: any) {
    console.error("[SWISS POST] Failed to ensure label directory:", error?.message || error);
  }
}

function sanitizeFileName(value: string) {
  return value.replace(/[^a-zA-Z0-9-_]/g, "_").slice(0, 80) || "label";
}

function getLabelFileExtension(format?: string) {
  const cleaned = String(format || "pdf").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (["pdf", "jpg", "jpeg", "png", "gif", "svg"].includes(cleaned)) {
    return cleaned;
  }
  return "pdf";
}

async function persistLabel(base64: string, extension: string, identifier: string) {
  await ensureLabelDirectory();
  const safeId = sanitizeFileName(identifier || Date.now().toString());
  const fileName = `${safeId}-${Date.now()}.${extension}`;
  const filePath = path.join(LABEL_OUTPUT_DIR, fileName);
  const buffer = Buffer.from(base64, "base64");
  await fs.writeFile(filePath, buffer);
  return filePath;
}

function extractLabelPayload(response: any) {
  if (!response) return null;
  const item = Array.isArray(response.item) ? response.item[0] : response.item;
  if (!item) return null;
  const labelEntry = Array.isArray(item.label) ? item.label[0] : item.label;
  if (!labelEntry) return null;
  const base64 =
    typeof labelEntry === "string"
      ? labelEntry
      : labelEntry?.content ?? labelEntry?.data ?? labelEntry?.value;
  if (!base64) {
    return null;
  }
  const format =
    labelEntry?.format ||
    labelEntry?.type ||
    labelEntry?.fileType ||
    labelEntry?.imageFileType ||
    "pdf";
  return {
    base64,
    extension: getLabelFileExtension(format),
    identifier: item.itemID || item.identCode || response?.itemId || "label",
  };
}

type OrderMatchSelection = {
  id: string;
  shopifyOrderId: string;
  shopifyOrderName: string | null;
  shopifyLineItemId: string | null;
  shopifySku: string | null;
  shopifyProductTitle: string | null;
  shopifySizeEU: string | null;
  stockxTrackingUrl: string | null;
  /** Inbound StockX AWB of the match; only used to refuse it as customer tracking. */
  stockxAwb?: string | null;
};

type SwissPostRecipient = {
  personallyAddressed?: boolean;
  name1?: string | null;
  firstName?: string | null;
  name2?: string | null;
  name3?: string | null;
  street?: string | null;
  zip?: string | null;
  city?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
};

const getActiveShippingLine = (
  orderInfo: Awaited<ReturnType<typeof fetchOrderShippingInfo>> | null
) => orderInfo?.shippingLines?.find((line) => !line.isRemoved) || null;

function normalizeAddressLine(value: unknown, ignore: Set<string>) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (ignore.has(text.toLowerCase())) return null;
  return text;
}

/**
 * Swiss Post street Pattern rejects commas and access notes ("Code bâtiment 1910").
 * Never join address1/address2 with ", " — sanitize instead.
 */
function buildStreetLine(address: any, ignore: Set<string>) {
  const line1 = normalizeAddressLine(address?.address1, ignore);
  const line2 = normalizeAddressLine(address?.address2, ignore);
  const street = sanitizeStreetForSwissPost(line1 ?? "", line2 ?? "");
  if (street) return street;
  return line1 ?? line2 ?? null;
}

function normalizePostalCity(address: any) {
  const rawZip =
    address?.zip ??
    address?.zipCode ??
    address?.postalCode ??
    address?.postcode ??
    null;
  const rawCity = String(address?.city ?? "").trim();
  const zip = rawZip ? String(rawZip).trim() : "";
  if (zip) {
    return { zip, city: rawCity };
  }
  const match = rawCity.match(/(\d{4,6})\s*(.+)/);
  if (match) {
    return { zip: match[1], city: match[2].trim() };
  }
  return { zip: "", city: rawCity };
}

function toRecipient(orderInfo: Awaited<ReturnType<typeof fetchOrderShippingInfo>>): SwissPostRecipient {
  // Store pickup → ship to store (labelShippingAddress). Else customer shippingAddress.
  const address = orderInfo?.labelShippingAddress ?? orderInfo?.shippingAddress;
  const fullName =
    address?.name ||
    [address?.firstName, address?.lastName].filter(Boolean).join(" ").trim() ||
    null;
  const company = String(address?.company ?? "").trim() || null;
  const ignore = new Set(
    [address?.firstName, address?.lastName, fullName, company]
      .map((value) => String(value ?? "").trim().toLowerCase())
      .filter(Boolean)
  );
  const street = buildStreetLine(address, ignore);
  const { zip, city } = normalizePostalCity(address);
  const country = address?.countryCodeV2 || address?.country || null;

  const rawPhone =
    [address?.phone, orderInfo?.phone].map((p) => String(p || "").trim()).find(Boolean) || null;
  const phone = normalizeSwissPostRecipientPhone(rawPhone, country);
  const names = buildSwissPostRecipientNameFields({
    company,
    personName: fullName,
    firstName: address?.firstName ?? null,
    lastName: address?.lastName ?? null,
  });

  return {
    personallyAddressed: names.personallyAddressed,
    name1: names.name1 || fullName,
    firstName: names.firstName,
    name2: names.name2,
    name3: names.name3,
    street,
    zip: zip || null,
    city: city || null,
    country,
    phone,
    email: orderInfo?.email || null,
  };
}

/** Swiss Post DCAPI Language enum: DE | FR | IT | EN */
function swissPostLanguageFromOrderLocale(
  customerLocale: string | null | undefined
): "DE" | "FR" | "IT" | "EN" {
  const raw = String(customerLocale || "").trim().toLowerCase();
  if (!raw) return "EN";
  const primary = raw.split(/[-_]/)[0] || raw;
  if (primary.startsWith("de")) return "DE";
  if (primary.startsWith("fr")) return "FR";
  if (primary.startsWith("it")) return "IT";
  if (primary.startsWith("en")) return "EN";
  return "EN";
}

function buildSwissPostPayload(
  orderInfo: Awaited<ReturnType<typeof fetchOrderShippingInfo>>,
  awb: string,
  frankingLicenseOverride?: string,
  preferredLineItemIds: Array<string | null | undefined> = [],
  /** The packing desk ticked « Express »: A-Post (PRI) whatever the order says. */
  forceExpress = false
) {
  const language = swissPostLanguageFromOrderLocale(orderInfo?.customerLocale);
  const frankingLicense =
    String(frankingLicenseOverride || "").trim() ||
    String(process.env.SWISS_POST_FRANKING_LICENSE || "").trim();
  const ppFranking = process.env.SWISS_POST_PP_FRANKING === "1";
  const imageResolution = Number(process.env.SWISS_POST_IMAGE_RESOLUTION || 300);
  /**
   * Swiss Post restricts notification codes by product (przl). Codes 2 and 4 need additional
   * service AZS (and specific base services); sending 1+2+4 with plain ECO/SI yields "notification: Invalid".
   * Service 1 (proof of posting) is valid for PostPac Economy / typical domestic labels.
   * @see https://developer.post.ch/en/digital-commerce-api (notification services)
   */
  const defaultEmailNotificationService = "1";

  const sender = {
    name1: process.env.SWISS_POST_CUSTOMER_NAME1 || "",
    name2: process.env.SWISS_POST_CUSTOMER_NAME2 || "",
    street: process.env.SWISS_POST_CUSTOMER_STREET || "",
    zip: process.env.SWISS_POST_CUSTOMER_ZIP || "",
    city: process.env.SWISS_POST_CUSTOMER_CITY || "",
    country: process.env.SWISS_POST_CUSTOMER_COUNTRY || "CH",
    domicilePostOffice: process.env.SWISS_POST_CUSTOMER_DOMICILE_PO || "",
    pobox: process.env.SWISS_POST_CUSTOMER_POBOX || "",
    logo: process.env.SWISS_POST_CUSTOMER_LOGO || "",
    logoFormat: process.env.SWISS_POST_CUSTOMER_LOGO_FORMAT || "PNG",
    logoRotation: Number(process.env.SWISS_POST_CUSTOMER_LOGO_ROTATION || 0),
    logoAspectRatio: process.env.SWISS_POST_CUSTOMER_LOGO_ASPECT || "EXPAND",
    logoHorizontalAlign: process.env.SWISS_POST_CUSTOMER_LOGO_HALIGN || "WITH_CONTENT",
    logoVerticalAlign: process.env.SWISS_POST_CUSTOMER_LOGO_VALIGN || "TOP",
  };

  const recipient = toRecipient(orderInfo);
  const deliveryMode = forceExpress ? "express" : pickLineDeliveryMode(orderInfo, preferredLineItemIds);
  const przlResolution = resolveSwissPostPrzl({ orderInfo, deliveryMode });
  console.log("[SWISS POST] przl resolution", przlResolution, {
    shippingLine: getActiveShippingLine(orderInfo)?.title ?? null,
  });

  return {
    language,
    frankingLicense,
    ppFranking,
    labelDefinition: {
      labelLayout: process.env.SWISS_POST_LABEL_LAYOUT || "A7",
      printAddresses: process.env.SWISS_POST_LABEL_PRINT_ADDRESSES || "ONLY_RECIPIENT",
      imageFileType: (process.env.SWISS_POST_IMAGE_FILE_TYPE || "JPG").toUpperCase(),
      imageResolution,
      printPreview: process.env.SWISS_POST_LABEL_PRINT_PREVIEW === "1",
    },
    customer: sender,
    item: {
      itemID: `${orderInfo?.id?.split("/").pop() || awb}-${Date.now()}-${Math.floor(
        Math.random() * 1000
      )}`,
      recipient,
      attributes: {
        przl: przlResolution.przl,
      },
      notification: recipient.email
        ? [
            {
              communication: {
                email: String(recipient.email).trim(),
              },
              service: defaultEmailNotificationService,
              language,
              type: "EMAIL" as const,
            },
          ]
        : [],
    },
  };
}


/** A bare Shopify id becomes its gid; a gid (or anything else) is kept as given; empty → null. */
function toShopifyGid(kind: "LineItem" | "Order", value: unknown): string | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  return /^\d+$/.test(v) ? `gid://shopify/${kind}/${v}` : v;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type FulfillStatus =
  | "FULFILLED"
  | "ALREADY_FULFILLED"
  | "CANCELLED"
  | "NOT_FOUND"
  | "INVALID"
  | "SHOPIFY_ERROR"
  | "BLOCKED_WAREHOUSE_DIRECT_DELIVERY"
  | "NEEDS_UNIT_SELECTION"
  | "ALREADY_PROCESSING"
  | "FORCE_FULFILL_DISABLED"
  | "RECONCILIATION_REQUIRED"
  | "SWISS_POST_REJECTED"
  | "TRACKING_NOT_SWISS_POST"
  | "LOCK_TABLE_MISSING";

const normalizeAwb = (code?: string | null) => normalizeInboundHomeAwb(code);

export async function POST(req: NextRequest) {
  const requestStartedAt = new Date();
  let outerIdempotencyKey: string | null = null;
  let lockResolved = false;
  let externalSideEffectStarted = false;
  try {
    const withContext = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err: any) {
        console.error(`[FULFILL-FROM-AWB] ${label} failed:`, err?.message || err);
        if (err?.stack) {
          console.error(`[FULFILL-FROM-AWB] ${label} stack:`, err.stack);
        }
        throw err;
      }
    };
    const requiredKey = process.env.INTERNAL_API_KEY;
    if (requiredKey) {
      const provided = req.headers.get("x-internal-key");
      if (provided !== requiredKey) {
        return NextResponse.json(
          { ok: false, status: "INVALID" as FulfillStatus, error: "Unauthorized" },
          { status: 401 }
        );
      }
    }

    // Warehouse screens in « mode à blanc »: answered before any label, fulfillment or e-mail (the /scan screens never carry the marker).
    const shadow = await warehouseShadowGate(req, "fulfill-from-awb", (b) => ({
      channel: "SHOPIFY",
      action: "Étiquette Swiss Post + fulfillment Shopify" + (b.notifyCustomer === false ? "" : " + e-mail client"),
      shopifyOrderId: b.shopifyOrderId ?? null,
      selectedUnits: b.selectedUnits ?? null,
      awb: b.awb ?? null,
    }));
    if (shadow) return shadow;

    const body = await req.json().catch(() => ({}));
    const staffRole = await getStaffRoleFromRequest(req);
    const selectedFrankingLicense = resolveSwissPostFrankingLicenseForRole(staffRole);
    const awb = normalizeAwb(body?.awb ?? body?.code);
    // Shopify ids as Shopify and OrderMatch store them (gid://shopify/…/123). The packing desk sends the bare
    // number: compared as is, every match was "Requested line item does not match scanned AWB" (2026-12-15).
    const requestedShopifyLineItemId = toShopifyGid("LineItem", body?.shopifyLineItemId);
    const requestedShopifyOrderId = toShopifyGid("Order", body?.shopifyOrderId);
    // GTIN-only fulfill: operator scanned product barcode, not inbound StockX AWB.
    // Resolve by shopifyLineItemId and do NOT write the GTIN into stockxAwb.
    const gtinFulfill = Boolean(body?.gtinFulfill);
    // The caller may say the code is not a StockX parcel number (a purchase tracking of another supplier): never kept.
    const persistAwbFlag = body?.persistAwb === false ? false : undefined;
    let persistAwbMemo: Promise<boolean> | null = null;
    const mayPersistAwb = () => (persistAwbMemo ??= isPersistableScannedAwb(awb, { gtinFulfill, persistAwb: persistAwbFlag }, isKnownProductGtin));
    const selectedUnits = Array.isArray(body?.selectedUnits)
      ? (body.selectedUnits as Array<{ lineItemId?: string; quantity?: number }>)
          .map((u) => ({
            lineItemId: toShopifyGid("LineItem", u?.lineItemId) ?? "",
            quantity: Math.floor(Number(u?.quantity ?? 0)),
          }))
          .filter((u) => u.lineItemId && u.quantity > 0)
      : [];
    const requireUnitSelectionAck = Boolean(body?.unitSelectionConfirmed);
    const idempotencyKey = String(body?.idempotencyKey ?? "").trim() || null;
    const trackingCompany = body?.trackingCompany ? String(body.trackingCompany).trim() : null;
    const trackingUrlFromBody = body?.trackingUrl ? String(body.trackingUrl).trim() : null;
    // Default ON: Shopify shipping confirmation must include Swiss Post tracking.
    const notifyCustomer =
      body?.notifyCustomer === undefined || body?.notifyCustomer === null
        ? true
        : Boolean(body.notifyCustomer);
    const swissPostEnabled = Boolean(body?.swissPostEnabled ?? false);
    const forceExpress = body?.forceExpress === true;
    const swissPostPayload = body?.swissPostPayload ?? null;
    const allowAlreadyFulfilledRaw = body?.allowAlreadyFulfilled ?? false;
    const forceGuard = assertForceFulfillDisabled(allowAlreadyFulfilledRaw);
    if (!forceGuard.ok) {
      return NextResponse.json(
        {
          ok: false,
          status: forceGuard.status,
          error: forceGuard.error,
        },
        { status: forceGuard.statusCode }
      );
    }
    const includeLabelData = Boolean(body?.includeLabelData ?? false);
    const scanSessionKey = String(body?.scanSessionKey ?? "").trim() || null;
    const scanStartedAt = parseOptionalDate(body?.scanStartedAt);
    const scanCompletedAt = parseOptionalDate(body?.scanCompletedAt);
    const roleAllowsBrowserPrint =
      isBrowserPrintAllowedForRole(staffRole);
    const browserPrintConfigBase = resolveBrowserPrintConfig();
    const localStation = isLocalStation();
    const browserPrintConfig: BrowserPrintConfig = {
      ...browserPrintConfigBase,
      // Packing Mac CUPS → no popup. VPS / non-local → browser popup.
      enabled:
        !localStation &&
        browserPrintConfigBase.enabled &&
        roleAllowsBrowserPrint,
    };
    // Return label payload whenever client asks, even if browser print is disabled for role.
    // This allows UI fallback to preview/download when server print is skipped/unavailable.
    const shouldReturnLabelData = includeLabelData;

    if (!awb) {
      return NextResponse.json(
        { ok: false, status: "INVALID" as FulfillStatus, error: "Missing AWB" },
        { status: 400 }
      );
    }

    // Compute a stable lock key so retries / double-clicks share the same
    // FulfillAttemptLock row across processes and restarts.
    const selectionInputHash = [
      requestedShopifyLineItemId ?? "",
      selectedUnits
        .map((u) => `${u.lineItemId}x${u.quantity}`)
        .sort()
        .join("|"),
      gtinFulfill ? "gtin" : "awb",
    ].join("::");
    const effectiveIdempotencyKey =
      idempotencyKey ||
      [
        "fulfill",
        awb,
        requestedShopifyLineItemId ?? "",
        selectionInputHash,
      ].join(":");

    let lockOutcome;
    try {
      lockOutcome = await beginFulfillAttempt({
        idempotencyKey: effectiveIdempotencyKey,
        awb,
        shopifyOrderId: "",
        selectionHash: selectionInputHash,
      });
    } catch (err: any) {
      if (err instanceof FulfillLockTableMissingError || err?.name === "FulfillLockTableMissingError") {
        return NextResponse.json(
          {
            ok: false,
            status: "LOCK_TABLE_MISSING" as FulfillStatus,
            awb,
            error: err.message,
          },
          { status: 503 }
        );
      }
      throw err;
    }
    if (lockOutcome.status === "ALREADY_COMPLETED") {
      return NextResponse.json(lockOutcome.result ?? { ok: true, replayed: true });
    }
    if (lockOutcome.status === "ALREADY_PROCESSING") {
      return NextResponse.json(
        {
          ok: false,
          status: "ALREADY_PROCESSING" as FulfillStatus,
          awb,
          error: "Another fulfill attempt for this AWB/line is already in progress.",
        },
        { status: 409 }
      );
    }
    if (lockOutcome.status === "RECONCILIATION_REQUIRED") {
      const recon = await reconcileFulfillAttempt({
        idempotencyKey: effectiveIdempotencyKey,
        awb,
      }).catch(() => null);
      return NextResponse.json(
        {
          ok: false,
          status: "RECONCILIATION_REQUIRED" as FulfillStatus,
          awb,
          error:
            "Prior fulfill attempt has an uncertain or confirmed external side effect (Swiss Post). Do not retry automatically — reconcile first.",
          lockStatus: lockOutcome.lockStatus,
          priorError: lockOutcome.error,
          priorResult: lockOutcome.result,
          reconciliation: recon,
        },
        { status: 409 }
      );
    }
    let activeIdempotencyKey = effectiveIdempotencyKey;
    outerIdempotencyKey = activeIdempotencyKey;

    const finishOnError = async (message: string) => {
      if (externalSideEffectStarted) {
        await markExternalSideEffectUnknown({
          idempotencyKey: activeIdempotencyKey,
          error: message,
        }).catch(() => null);
      } else {
        await failFulfillAttemptBeforeExternal({
          idempotencyKey: activeIdempotencyKey,
          error: message,
        }).catch(() => null);
      }
    };

    const matchSelect = {
      id: true,
      shopifyOrderId: true,
      shopifyOrderName: true,
      shopifyLineItemId: true,
      shopifySku: true,
      shopifyProductTitle: true,
      shopifySizeEU: true,
      stockxTrackingUrl: true,
      stockxAwb: true,
    } as const;

    let matches: OrderMatchSelection[] = [];

    if (gtinFulfill && requestedShopifyLineItemId) {
      matches = (await prisma.orderMatch.findMany({
        where: { shopifyLineItemId: requestedShopifyLineItemId },
        select: matchSelect,
      })) as OrderMatchSelection[];
      // Website-stock / unlinked dropship: scan found the open line live in Shopify
      // with no OrderMatch row. Fulfill from the order + line ids the client verified.
      if (matches.length === 0 && requestedShopifyOrderId) {
        matches = [
          {
            id: requestedShopifyLineItemId,
            shopifyOrderId: requestedShopifyOrderId,
            shopifyOrderName: null,
            shopifyLineItemId: requestedShopifyLineItemId,
            shopifySku: null,
            shopifyProductTitle: null,
            shopifySizeEU: null,
            stockxTrackingUrl: null,
          },
        ];
      }
    } else {
      matches = (await prisma.orderMatch.findMany({
        where: { stockxAwb: awb },
        select: matchSelect,
      })) as OrderMatchSelection[];

      // The scan page resolves the order by AWB, tracking URL or StockX order number, so it can
      // hand us a line item whose match row never received an AWB (StockX detail sync gaps).
      // Fall back to that line item and store the scanned AWB so the next scan hits directly.
      if (matches.length === 0 && requestedShopifyLineItemId) {
        const byLineItem = (await prisma.orderMatch.findMany({
          where: { shopifyLineItemId: requestedShopifyLineItemId },
          select: matchSelect,
        })) as OrderMatchSelection[];
        if (byLineItem.length > 0) {
          matches = byLineItem;
          if (await mayPersistAwb()) await prisma.orderMatch
            .updateMany({
              where: { shopifyLineItemId: requestedShopifyLineItemId, stockxAwb: null },
              data: { stockxAwb: awb },
            })
            .catch((err: any) => {
              console.error("[FULFILL-FROM-AWB] AWB persist failed:", err?.message || err);
            });
        } else if (requestedShopifyOrderId) {
          matches = [
            {
              id: requestedShopifyLineItemId,
              shopifyOrderId: requestedShopifyOrderId,
              shopifyOrderName: null,
              shopifyLineItemId: requestedShopifyLineItemId,
              shopifySku: null,
              shopifyProductTitle: null,
              shopifySizeEU: null,
              stockxTrackingUrl: null,
            },
          ];
        }
      }
    }

    if (matches.length === 0) {
      return NextResponse.json(
        { ok: false, status: "NOT_FOUND" as FulfillStatus, awb },
        { status: 404 }
      );
    }

    let selectedMatches = matches;
    if (requestedShopifyLineItemId) {
      selectedMatches = matches.filter((match) => match.shopifyLineItemId === requestedShopifyLineItemId);
      if (selectedMatches.length === 0) {
        return NextResponse.json(
          {
            ok: false,
            status: "INVALID" as FulfillStatus,
            awb,
            error: "Requested line item does not match scanned AWB",
            requestedShopifyLineItemId,
          },
          { status: 409 }
        );
      }
    } else if (matches.length > 1) {
      return NextResponse.json(
        {
          ok: false,
          status: "INVALID" as FulfillStatus,
          awb,
          error: "AWB matches multiple line items; rescan from Scan page to select one line item",
          lineItemIds: matches.map((match) => match.shopifyLineItemId).filter(Boolean),
        },
        { status: 409 }
      );
    }

    // The order is read once, its two parts together (each read is a round trip to Shopify): the person waits for the label.
    const orderReads = new Map<string, [ReturnType<typeof fetchOrderFulfillmentMap>, ReturnType<typeof fetchOrderShippingInfo>]>();
    const readOrder = (orderId: string) => {
      let reads = orderReads.get(orderId);
      if (!reads) {
        reads = [fetchOrderFulfillmentMap(orderId), fetchOrderShippingInfo(orderId)];
        // Awaited (and reported) where each part is used.
        for (const read of reads) read.catch(() => undefined);
        orderReads.set(orderId, reads);
      }
      return reads;
    };

    // Multi-product / qty>1: refuse whole-order ship without explicit unit selection.
    if (selectedMatches.length === 1 && selectedMatches[0]?.shopifyOrderId) {
      try {
        const [map, info] = await Promise.all(readOrder(selectedMatches[0].shopifyOrderId));
        if (map.order && info?.lineItems?.nodes) {
          const openUnits = listAllOpenUnits({
            orderLineItems: info.lineItems.nodes,
            fulfillmentOrders: map.order.fulfillmentOrders.nodes,
          });
          const decision = decideFulfillUnitSelection(
            openUnits.map((u) => ({
              ...u,
              isScannedLine: u.lineItemId === selectedMatches[0].shopifyLineItemId,
            }))
          );
          if (decision.requiresPopup) {
            if (selectedUnits.length === 0) {
              return NextResponse.json(
                {
                  ok: false,
                  status: "NEEDS_UNIT_SELECTION" as FulfillStatus,
                  awb,
                  error:
                    "Order has multiple open units — select exact pairs in the popup before fulfill",
                  openUnits,
                  unitSelection: decision,
                },
                { status: 409 }
              );
            }
            const validated = validateFulfillUnitSelection(openUnits, selectedUnits);
            if (!validated.ok) {
              await finishOnError(validated.error);
              lockResolved = true;
              return NextResponse.json(
                {
                  ok: false,
                  status: "INVALID" as FulfillStatus,
                  awb,
                  error: validated.error,
                  openUnits,
                  unitSelection: decision,
                },
                { status: 422 }
              );
            }
            if (!requireUnitSelectionAck) {
              return NextResponse.json(
                {
                  ok: false,
                  status: "NEEDS_UNIT_SELECTION" as FulfillStatus,
                  awb,
                  error: "unitSelectionConfirmed required for multi-unit fulfill",
                  openUnits,
                  unitSelection: decision,
                },
                { status: 409 }
              );
            }
          }
        }
      } catch (err: any) {
        console.warn("[FULFILL-FROM-AWB] open-units check failed:", err?.message || err);
        // Read again below: one failed read must not refuse the parcel.
        orderReads.clear();
      }
    }

    const uniqueOrderIds = Array.from(
      new Set(selectedMatches.map((m: OrderMatchSelection) => m.shopifyOrderId).filter(Boolean))
    );

    if (uniqueOrderIds.length > 1) {
      return NextResponse.json(
        {
          ok: false,
          status: "INVALID" as FulfillStatus,
          awb,
          error: "AWB matches multiple Shopify orders",
          orderIds: uniqueOrderIds,
        },
        { status: 409 }
      );
    }

    let shopifyOrderId = uniqueOrderIds[0] || "";
    const shopifyOrderName = selectedMatches[0]?.shopifyOrderName || null;
    let trackingUrl = trackingUrlFromBody || selectedMatches[0]?.stockxTrackingUrl || null;

    if (!shopifyOrderId && shopifyOrderName) {
      const found = await fetchOrderIdByName(shopifyOrderName);
      shopifyOrderId = found?.id || "";
    }

    if (!shopifyOrderId) {
      return NextResponse.json(
        { ok: false, status: "INVALID" as FulfillStatus, awb, error: "Missing shopifyOrderId" },
        { status: 400 }
      );
    }

    const blockedRoute = await findBlockedDirectDeliveryRoute({
      awb,
      shopifyOrderName,
      gtinFulfill,
    });
    if (blockedRoute) {
      return NextResponse.json(
        {
          ok: false,
          status: "BLOCKED_WAREHOUSE_DIRECT_DELIVERY" as FulfillStatus,
          awb,
          shopifyOrderName,
          error:
            "Blocked: direct-delivery route detected for this scan. Use return-to-home / direct-delivery flow, never warehouse fulfill.",
          directDeliveryRoute: {
            id: blockedRoute.id,
            stockxOrderNumber: blockedRoute.stockxOrderNumber,
            shopifyOrderName: blockedRoute.shopifyOrderName ?? null,
          },
        },
        { status: 409 }
      );
    }

    // Skip GTIN-as-tracking lookup — product barcodes must not collide with real AWBs.
    const existing = gtinFulfill
      ? null
      : await prisma.shopifyFulfillmentRecord.findFirst({
          where: { trackingNumber: awb },
        });

    const map = await withContext("fetchOrderFulfillmentMap", () => readOrder(shopifyOrderId)[0]);
    if (!map.order) {
      return NextResponse.json(
        {
          ok: false,
          status: "SHOPIFY_ERROR" as FulfillStatus,
          awb,
          error: "login to shopify order not found, manual search",
        },
        { status: 404 }
      );
    }

    const blockedRouteFromCanonicalName = await findBlockedDirectDeliveryRoute({
      awb,
      shopifyOrderName: map.order.name,
      gtinFulfill,
    });
    if (blockedRouteFromCanonicalName) {
      return NextResponse.json(
        {
          ok: false,
          status: "BLOCKED_WAREHOUSE_DIRECT_DELIVERY" as FulfillStatus,
          awb,
          shopifyOrderId,
          shopifyOrderName: map.order.name,
          error:
            "Blocked: direct-delivery route detected for this Shopify order. Use return-to-home / direct-delivery flow, never warehouse fulfill.",
          directDeliveryRoute: {
            id: blockedRouteFromCanonicalName.id,
            stockxOrderNumber: blockedRouteFromCanonicalName.stockxOrderNumber,
            shopifyOrderName: blockedRouteFromCanonicalName.shopifyOrderName ?? null,
          },
        },
        { status: 409 }
      );
    }

    const orderInfo = await withContext("fetchOrderShippingInfo", () => readOrder(shopifyOrderId)[1]);
    if (orderInfo?.cancelledAt) {
      return NextResponse.json(
        {
          ok: false,
          status: "CANCELLED" as FulfillStatus,
          awb,
          shopifyOrderId,
          error: "Order cancelled",
        },
        { status: 409 }
      );
    }
    const orderLineItems = orderInfo?.lineItems?.nodes || [];

    // Build requested items from selectedUnits (order line IDs) or AWB match only.
    // Never expand to all remaining FO lines.
    let dbItems: Array<{
      sku: string | null;
      title: string | null;
      sizeEU: string | null;
      quantity: number;
      sourceId: string | null;
    }>;
    if (selectedUnits.length > 0) {
      const byId = new Map(
        orderLineItems.map((li: any) => [String(li.id), li] as const)
      );
      dbItems = [];
      for (const unit of selectedUnits) {
        const li = byId.get(unit.lineItemId);
        if (!li) {
          await finishOnError(`Selected line not on order: ${unit.lineItemId}`);
          lockResolved = true;
          return NextResponse.json(
            {
              ok: false,
              status: "INVALID" as FulfillStatus,
              awb,
              error: `Selected line not on order: ${unit.lineItemId}`,
            },
            { status: 422 }
          );
        }
        dbItems.push({
          sku: li.sku || li.variantSku || li.variant?.sku || null,
          title: li.title ?? null,
          sizeEU: null,
          quantity: unit.quantity,
          sourceId: unit.lineItemId,
        });
      }
    } else {
      // Prefer live order line SKU/title when OrderMatch is missing / stubbed
      // (unlinked Website-stock GTIN fulfill).
      const byLineId = new Map(
        orderLineItems.map((li: any) => [String(li.id), li] as const)
      );
      dbItems = selectedMatches.map((m: OrderMatchSelection) => {
        const live = m.shopifyLineItemId ? byLineId.get(String(m.shopifyLineItemId)) : null;
        return {
          sku:
            m.shopifySku ??
            live?.sku ??
            live?.variantSku ??
            live?.variant?.sku ??
            null,
          title: m.shopifyProductTitle ?? live?.title ?? null,
          sizeEU: m.shopifySizeEU ?? null,
          quantity: 1,
          sourceId: m.shopifyLineItemId || m.id,
        };
      });
    }

    const buildResult = buildLineItemsByFulfillmentOrder(
      map.order.fulfillmentOrders.nodes,
      dbItems,
      orderLineItems
    );
    let { lineItemsByFulfillmentOrder, unmatched, warnings, fulfillableFOs } = buildResult;
    // Hard server rule: never expand to all remaining lines (force fulfill disabled).
    const resolvedLines = resolveFulfillLineItems({
      allowAlreadyFulfilled: false,
      matchedLineItemsByFulfillmentOrder: lineItemsByFulfillmentOrder,
      allRemainingLineItems: [],
    });
    lineItemsByFulfillmentOrder = resolvedLines.lineItemsByFulfillmentOrder;
    if (resolvedLines.usedAllRemaining) {
      return NextResponse.json(
        {
          ok: false,
          status: "FORCE_FULFILL_DISABLED" as FulfillStatus,
          awb,
          error: "Force fulfill path blocked server-side.",
        },
        { status: 403 }
      );
    }

    let skipShopifyFulfillment = false;
    if (lineItemsByFulfillmentOrder.length === 0) {
      if (fulfillableFOs.length === 0) {
        const hasTracking = await withContext("orderHasTrackingNumber", () =>
          orderHasTrackingNumber(shopifyOrderId, awb)
        );
        if (hasTracking || existing) {
          // Still generate Swiss Post label — warehouse needs print even when Shopify
          // already has this AWB as tracking (common for UPS inbound numbers).
          skipShopifyFulfillment = true;
          warnings.push(
            "Order already has this tracking; generating Swiss Post label only."
          );
        }
      }

      if (!skipShopifyFulfillment) {
        await finishOnError(
          fulfillableFOs.length === 0
            ? "No fulfillable quantities remaining for this order"
            : "No fulfillable line items matched requested SKUs/titles"
        );
        return NextResponse.json(
          {
            ok: false,
            status: "INVALID" as FulfillStatus,
            awb,
            error:
              fulfillableFOs.length === 0
                ? "No fulfillable quantities remaining for this order"
                : "No fulfillable line items matched requested SKUs/titles",
            unmatched,
            warnings,
          },
          { status: 422 }
        );
      }
    }

    const recipientCountry =
      orderInfo?.labelShippingAddress?.countryCodeV2 || orderInfo?.shippingAddress?.countryCodeV2;
    const useEurosender = shouldShipWithEurosender(recipientCountry);
    // An already-fulfilled order must never buy a second (paid) label.
    if (useEurosender && skipShopifyFulfillment) {
      await finishOnError("Order already fulfilled: reprint from Eurosender");
      lockResolved = true;
      return NextResponse.json(
        {
          ok: false,
          status: "INVALID" as FulfillStatus,
          awb,
          error: "Commande déjà expédiée : réimprimer l'étiquette depuis Eurosender.",
        },
        { status: 409 }
      );
    }
    const shouldCallSwissPost =
      !useEurosender && (swissPostEnabled || process.env.SWISS_POST_ENABLE === "1");

    let swissPostResult: Awaited<ReturnType<typeof requestSwissPostLabel>> | null = null;
    let swissPostLabelId: string | null = null;
    let swissPostBarcode: string | null = null;
    let swissPostStatus: string | null = null;
    let labelFilePath: string | null = null;
    let printJobResult: PrintJobResult | null = null;
    let labelData: LabelDataPayload | null = null;
    /** Eurosender abroad: the commercial invoice to print (A4) and put in the box. */
    let exportInvoice: { base64: string; mimeType: string } | null = null;
    let eurosenderOrderCode: string | null = null;
    let labelGeneratedAt: Date | null = null;
    let trackingNumberForFulfillment = awb;
    let trackingCompanyForFulfillment = trackingCompany || "Swiss Post";

    if (shouldCallSwissPost && process.env.SWISS_POST_LABEL_ENDPOINT) {
      try {
        if (orderInfo?.shipToStore) {
          const storeLabel = orderInfo.pickup?.label || orderInfo.pickup?.locationName || "store";
          warnings.push(`Store pickup: Swiss Post label ships to ${storeLabel} (not customer address).`);
          console.log("[SWISS POST] ship-to-store", {
            order: orderInfo.name,
            pickup: orderInfo.pickup,
            labelShippingAddress: orderInfo.labelShippingAddress,
          });
        }
        const preferredLineItemIds = selectedMatches.map((m) => m.shopifyLineItemId);
        const payload =
          swissPostPayload && typeof swissPostPayload === "object"
            ? swissPostPayload
            : buildSwissPostPayload(orderInfo, awb, selectedFrankingLicense, preferredLineItemIds, forceExpress);
        console.log("[SWISS POST] payload", payload);
        // Durable lock BEFORE any Swiss Post HTTP — never swallow DB failure then call.
        try {
          await markExternalSideEffectUnknownBeforeRequest({
            idempotencyKey: activeIdempotencyKey,
            error: "Swiss Post label request in flight",
            partialResult: { phase: "swiss_post_request" },
          });
        } catch (lockErr: any) {
          // Refuse Swiss Post. Do not downgrade an existing UNKNOWN/CONFIRMED lock.
          lockResolved = true;
          return NextResponse.json(
            {
              ok: false,
              status: "LOCK_TABLE_MISSING" as FulfillStatus,
              awb,
              error:
                lockErr?.message ||
                "Could not persist EXTERNAL_SIDE_EFFECT_UNKNOWN before Swiss Post — refusing label create.",
            },
            { status: 503 }
          );
        }
        // Lock is durable UNKNOWN — even if Swiss Post never runs, retry is blocked.
        externalSideEffectStarted = true;
        let swissRes;
        try {
          swissRes = await withContext("requestSwissPostLabel", () =>
            requestSwissPostLabel(payload)
          );
        } catch (swissErr: any) {
          await markExternalSideEffectUnknown({
            idempotencyKey: activeIdempotencyKey,
            error: `Swiss Post request uncertain: ${swissErr?.message || swissErr}`,
            partialResult: { phase: "swiss_post_exception" },
          }).catch(() => null);
          lockResolved = true;
          return NextResponse.json(
            {
              ok: false,
              status: "RECONCILIATION_REQUIRED" as FulfillStatus,
              awb,
              error:
                "Swiss Post request failed or timed out after possible side effect. Reconcile before retry — do not create a second label.",
            },
            { status: 409 }
          );
        }
        console.log("[SWISS POST] response", swissRes);
        swissPostStatus = swissRes.ok ? "OK" : `HTTP_${swissRes.status}`;
        if (!swissRes.ok && swissRes.status === 400) {
          // Swiss Post validation reject: no item created → safe to fix data and retry with same key.
          const validationErrors = swissRes.validationErrors?.length ? swissRes.validationErrors : parseSwissPostValidationErrors(swissRes.data);
          const rejectMessage = describeSwissPostValidationErrors(validationErrors);
          await failFulfillAttemptBeforeExternal({
            idempotencyKey: activeIdempotencyKey,
            error: rejectMessage,
          }).catch(() => null);
          lockResolved = true;
          return NextResponse.json(
            {
              ok: false,
              status: "SWISS_POST_REJECTED" as FulfillStatus,
              awb,
              error: rejectMessage,
              swissPostStatus,
              swissPostResponse: swissRes.data,
              healedFields: swissRes.healedFields ?? [],
            },
            { status: 422 }
          );
        }
        if (!swissRes.ok) {
          await markExternalSideEffectUnknown({
            idempotencyKey: activeIdempotencyKey,
            error: `Swiss Post label generation failed HTTP_${swissRes.status}`,
            partialResult: { phase: "swiss_post_http_error", swissPostResponse: swissRes.data },
          }).catch(() => null);
          lockResolved = true;
          return NextResponse.json(
            {
              ok: false,
              status: "RECONCILIATION_REQUIRED" as FulfillStatus,
              awb,
              error: "Swiss Post label generation failed after request was sent. Reconcile before retry.",
              swissPostStatus,
              swissPostResponse: swissRes.data,
            },
            { status: 409 }
          );
        }
        swissPostResult = swissRes;
        await markExternalSideEffectConfirmed({
          idempotencyKey: activeIdempotencyKey,
          partialResult: {
            phase: "swiss_post_ok",
            swissPostResponse: swissRes.data,
          },
        }).catch(() => null);
        labelGeneratedAt = new Date();
        const itemData = Array.isArray(swissRes.data?.item)
          ? swissRes.data.item[0]
          : swissRes.data?.item || null;
        swissPostBarcode = itemData?.barcodes?.[0] || null;
        swissPostLabelId = itemData?.identCode || null;
        if (!swissPostLabelId) {
          await markExternalSideEffectUnknown({
            idempotencyKey: activeIdempotencyKey,
            error: "Swiss Post identCode missing from label response",
            partialResult: { phase: "swiss_post_no_ident", swissPostResponse: swissRes.data },
          }).catch(() => null);
          lockResolved = true;
          return NextResponse.json(
            {
              ok: false,
              status: "RECONCILIATION_REQUIRED" as FulfillStatus,
              awb,
              error:
                "Swiss Post response ambiguous (no identCode). Reconcile before retry.",
              swissPostStatus,
              swissPostResponse: swissRes.data,
            },
            { status: 409 }
          );
        }
        trackingNumberForFulfillment = swissPostLabelId;
        trackingCompanyForFulfillment = "Swiss Post";
        trackingUrl = buildSwissPostTrackingUrl(swissPostLabelId);

        const labelPayload = extractLabelPayload(swissRes.data);
        if (labelPayload?.base64) {
          if (shouldReturnLabelData) {
            labelData = {
              base64: labelPayload.base64,
              extension: labelPayload.extension,
              mimeType: extensionToMimeType(labelPayload.extension),
            };
          }
          try {
            labelFilePath = await persistLabel(
              labelPayload.base64,
              labelPayload.extension,
              `${shopifyOrderId}-${labelPayload.identifier}`
            );
            if (localStation) {
              // Local packing station: always print through the configured CUPS queue.
              printJobResult = await maybePrintLabelLocally({
                base64: labelPayload.base64,
                extension: labelPayload.extension,
                jobName: `${shopifyOrderId}-${labelPayload.identifier}`,
                widthMm: browserPrintConfigBase.widthMm,
                heightMm: browserPrintConfigBase.heightMm,
              });
            } else {
              // VPS / remote: never CUPS — scan page opens browser label popup.
              printJobResult = {
                ok: false,
                skipped: true,
                message: "LOCAL_STATION not set — browser print",
              };
            }
          } catch (persistError: any) {
            console.error(
              "[SWISS POST] Failed to persist/print label:",
              persistError?.message || persistError
            );
          }
        }
      } catch (swissError: any) {
        console.error("[SWISS POST] Error generating label:", swissError);
        return NextResponse.json(
          {
            ok: false,
            status: "SHOPIFY_ERROR" as FulfillStatus,
            awb,
            error: swissError?.message || "Swiss Post error",
          },
          { status: 500 }
        );
      }
    }

    if (skipShopifyFulfillment) {
      const payload = {
        ok: true,
        status: "ALREADY_FULFILLED" as FulfillStatus,
        awb,
        fulfillmentId: null,
        shopifyOrderId,
        shopifyOrderName: map.order.name,
        trackingNumber: trackingNumberForFulfillment,
        trackingCompany: trackingCompanyForFulfillment,
        swissPostLabelId,
        swissPostBarcode,
        swissPostStatus,
        swissPostResponse: swissPostResult?.data || null,
        labelFilePath,
        printJobResult,
        labelData,
        browserPrintConfig,
        warnings,
        swissPost: shouldCallSwissPost ? "attempted" : "skipped",
      };
      await completeFulfillAttempt({
        idempotencyKey: activeIdempotencyKey,
        result: payload,
      }).catch(() => null);
      lockResolved = true;
      return NextResponse.json(payload, { status: 200 });
    }

    if (useEurosender) {
      const units = lineItemsByFulfillmentOrder.flatMap((fo) =>
        fo.fulfillmentOrderLineItems.map((li) => {
          const node = map.order!.fulfillmentOrders.nodes
            .find((n) => n.id === fo.fulfillmentOrderId)
            ?.lineItems.nodes.find((x) => x.id === li.id);
          return { lineItemId: String(node?.lineItem?.id || ""), quantity: li.quantity };
        })
      );
      const recipient = toRecipient(orderInfo);
      const address = orderInfo?.labelShippingAddress ?? orderInfo?.shippingAddress;
      // Anything wrong here fails before money is spent, so the scan can be retried.
      const draft = buildEurosenderOrder({
        orderName: map.order.name,
        recipient: {
          ...recipient,
          name: address?.name || recipient.name1,
          street: [address?.address1, address?.address2].filter(Boolean).join(" "),
          phone: address?.phone || orderInfo?.phone,
          country: recipientCountry,
        },
        lines: await fetchShippedLines(shopifyOrderId, units),
        pickup: await fetchPickupPlace(),
        pickupDate: todayPickupDate(),
      });
      const order = await validateEurosenderOrderWithPickup(draft);
      await markExternalSideEffectUnknownBeforeRequest({
        idempotencyKey: activeIdempotencyKey,
        error: "Eurosender order request in flight",
        partialResult: { phase: "eurosender_request" },
      });
      externalSideEffectStarted = true;
      const orderCode = await createEurosenderOrder(order);
      await markExternalSideEffectConfirmed({
        idempotencyKey: activeIdempotencyKey,
        partialResult: { phase: "eurosender_ok", eurosenderOrderCode: orderCode },
      });
      // Courier as late as possible today (packing first); before the label, which may wait for it.
      const pickupWindow = await scheduleLatestPickup(orderCode);
      if (pickupWindow) warnings.push(`Retrait Eurosender ${pickupWindow.date ?? ""} entre ${pickupWindow.from} et ${pickupWindow.to}.`.replace("  ", " "));
      else warnings.push(`Créneau de retrait Eurosender ${orderCode} pas réservé : créneau par défaut d'Eurosender.`);
      const label = await waitForEurosenderLabel(orderCode);
      if (!label) {
        lockResolved = true;
        return NextResponse.json(
          {
            ok: false,
            status: "RECONCILIATION_REQUIRED" as FulfillStatus,
            awb,
            eurosenderOrderCode: orderCode,
            error: `Commande Eurosender ${orderCode} créée et payée, étiquette pas encore prête. Ne pas rescanner : imprimer depuis Eurosender.`,
          },
          { status: 409 }
        );
      }
      labelGeneratedAt = new Date();
      trackingNumberForFulfillment = label.trackingNumber;
      trackingCompanyForFulfillment = "Eurosender";
      trackingUrl = label.trackingUrl;
      eurosenderOrderCode = orderCode;
      if (label.invoiceBase64) exportInvoice = { base64: label.invoiceBase64, mimeType: "application/pdf" };
      else warnings.push(`Facture export Eurosender ${orderCode} pas encore prête : l'imprimer depuis Eurosender et la mettre dans le carton.`);
      if (shouldReturnLabelData) {
        labelData = { base64: label.base64, extension: "pdf", mimeType: extensionToMimeType("pdf") };
      }
      try {
        labelFilePath = await persistLabel(label.base64, "pdf", `${shopifyOrderId}-${orderCode}`);
        if (localStation) {
          printJobResult = await maybePrintLabelLocally({
            base64: label.base64,
            extension: "pdf",
            jobName: `${shopifyOrderId}-${orderCode}`,
          });
        }
      } catch (persistError: any) {
        console.error("[EUROSENDER] Failed to persist/print label:", persistError?.message || persistError);
      }
    }

    // Owner rule: customer tracking is ONLY a Swiss Post number (or Eurosender's, abroad). If the Swiss Post label step
    // was skipped/unavailable, trackingNumberForFulfillment is still the inbound StockX AWB —
    // refuse here, before any Shopify fulfillment exists.
    const trackingGuard = guardSwissPostFulfillmentTracking({
      trackingNumber: trackingNumberForFulfillment,
      knownStockxAwbs: [awb, ...selectedMatches.map((m) => m.stockxAwb)],
    });
    if (!useEurosender && !trackingGuard.ok) {
      await finishOnError(`${trackingGuard.reason}: ${trackingGuard.message}`);
      lockResolved = true;
      return NextResponse.json(
        {
          ok: false,
          status: "TRACKING_NOT_SWISS_POST" as FulfillStatus,
          awb,
          reason: trackingGuard.reason,
          error: trackingGuard.message,
          swissPostLabelId,
          swissPostBarcode,
          swissPost: shouldCallSwissPost ? "attempted" : "skipped",
          warnings,
        },
        { status: 409 }
      );
    }

    const fulfillmentInput = {
      notifyCustomer,
      trackingInfo: {
        number: trackingNumberForFulfillment,
        url: trackingUrl,
        company: trackingCompanyForFulfillment,
      },
      lineItemsByFulfillmentOrder,
    };

    // A date for our statistics only: read while Shopify works, never a reason to fail.
    const deliveredRead = resolveStockxDeliveredForMatches(selectedMatches.map((m) => m.id)).catch((err: any) => {
      console.error("[FULFILL-FROM-AWB] resolveStockxDelivered failed:", err?.message || err);
      return { stockxDeliveredAt: null, stockxDeliveredMilestoneKey: null };
    });
    const result = await withContext("createFulfillment", () =>
      createFulfillment(fulfillmentInput)
    );
    const userErrors = result.fulfillmentCreate.userErrors || [];
    if (userErrors.length > 0) {
      if (swissPostLabelId || labelData || labelFilePath || externalSideEffectStarted) {
        await markExternalSideEffectConfirmed({
          idempotencyKey: activeIdempotencyKey,
          partialResult: {
            phase: "shopify_user_errors_after_swiss_post",
            swissPostLabelId,
            swissPostBarcode,
            trackingNumber: trackingNumberForFulfillment,
            shopifyUserErrors: userErrors,
          },
        }).catch(() => null);
        lockResolved = true;
        return NextResponse.json(
          {
            ok: false,
            status: "RECONCILIATION_REQUIRED" as FulfillStatus,
            awb,
            shopifyOrderId,
            swissPostLabelId,
            swissPostBarcode,
            trackingNumber: trackingNumberForFulfillment,
            labelFilePath,
            labelData,
            userErrors,
            error:
              "Swiss Post label created but Shopify fulfill failed. Reconcile — do not retry automatically.",
          },
          { status: 409 }
        );
      }
      await finishOnError(userErrors.map((e) => e.message).join("; "));
      return NextResponse.json(
        {
          ok: false,
          status: "SHOPIFY_ERROR" as FulfillStatus,
          awb,
          userErrors,
        },
        { status: 400 }
      );
    }

    const fulfillment = result.fulfillmentCreate.fulfillment;
    if (!fulfillment) {
      if (swissPostLabelId || labelData || labelFilePath || externalSideEffectStarted) {
        await markExternalSideEffectConfirmed({
          idempotencyKey: activeIdempotencyKey,
          partialResult: {
            phase: "shopify_missing_fulfillment_after_swiss_post",
            swissPostLabelId,
            swissPostBarcode,
            trackingNumber: trackingNumberForFulfillment,
          },
        }).catch(() => null);
        lockResolved = true;
        return NextResponse.json(
          {
            ok: false,
            status: "RECONCILIATION_REQUIRED" as FulfillStatus,
            awb,
            shopifyOrderId,
            swissPostLabelId,
            swissPostBarcode,
            trackingNumber: trackingNumberForFulfillment,
            labelFilePath,
            labelData,
            error:
              "Swiss Post label created but Shopify fulfillment missing. Reconcile — do not retry automatically.",
          },
          { status: 409 }
        );
      }
      await finishOnError("Missing fulfillment");
      return NextResponse.json(
        { ok: false, status: "SHOPIFY_ERROR" as FulfillStatus, awb, error: "Missing fulfillment" },
        { status: 500 }
      );
    }

    const requestCompletedAt = new Date();
    const stockxDelivered = await deliveredRead;
    const timingFields = buildFulfillmentTimingFields({
      actorRole: staffRole,
      scanSessionKey,
      scanStartedAt,
      scanCompletedAt,
      requestStartedAt,
      requestCompletedAt,
      labelGeneratedAt,
      stockxDeliveredAt: stockxDelivered.stockxDeliveredAt,
      stockxDeliveredMilestoneKey: stockxDelivered.stockxDeliveredMilestoneKey,
    });

    const record = await prisma.shopifyFulfillmentRecord.upsert({
      where: {
        shopifyOrderId_trackingNumber: {
          shopifyOrderId,
          trackingNumber: trackingNumberForFulfillment,
        },
      },
      create: {
        shopifyOrderId,
        shopifyOrderName: map.order.name,
        trackingNumber: trackingNumberForFulfillment,
        trackingUrl,
        trackingCompany: trackingCompanyForFulfillment,
        status: fulfillment.status,
        sourceAwb: awb,
        swissPostStatus,
        swissPostLabelId,
        swissPostBarcode,
        swissPostResponse: swissPostResult?.data || null,
        ...timingFields,
      },
      update: {
        shopifyOrderName: map.order.name,
        trackingUrl,
        trackingCompany: trackingCompanyForFulfillment,
        status: fulfillment.status,
        sourceAwb: awb,
        swissPostStatus,
        swissPostLabelId,
        swissPostBarcode,
        swissPostResponse: swissPostResult?.data || null,
        ...timingFields,
      },
    });

    const successPayload = {
      ok: true,
      status: "FULFILLED" as FulfillStatus,
      awb,
      shopifyOrderId,
      shopifyOrderName: map.order.name,
      trackingNumber: trackingNumberForFulfillment,
      trackingCompany: trackingCompanyForFulfillment,
      swissPostLabelId,
      swissPostBarcode,
      swissPostStatus,
      swissPostResponse: swissPostResult?.data || null,
      labelFilePath,
      printJobResult,
      labelData,
      exportInvoice,
      eurosenderOrderCode,
      browserPrintConfig,
      warnings,
      swissPost: shouldCallSwissPost ? "attempted" : "skipped",
      timing: {
        scanToLabelSeconds: record.scanToLabelSeconds,
        scanToFulfillmentSeconds: record.scanToFulfillmentSeconds,
        stockxDeliveredToFulfillmentMinutes: record.stockxDeliveredToFulfillmentMinutes,
        requestDurationMs: record.requestDurationMs,
      },
    };

    await completeFulfillAttempt({
      idempotencyKey: activeIdempotencyKey,
      result: successPayload,
    }).catch((err: any) => {
      console.error(
        "[FULFILL-FROM-AWB] completeFulfillAttempt failed",
        err?.message || err
      );
    });
    // The label is ready: the person gets it now. What follows is not needed to print it; each step reports its own failure.
    const shippedOrderName = map.order.name;
    after(async () => {
      if (shouldCallSwissPost && swissPostLabelId) {
        try {
          await createFulfillmentEvent({
            fulfillmentId: fulfillment.id,
            status: "LABEL_PRINTED",
            message: "Etiquette Swiss Post créée",
            happenedAt: new Date().toISOString(),
          });
        } catch (eventError: any) {
          console.error("[FULFILL-FROM-AWB] Swiss Post event failed:", eventError?.message || eventError);
        }
      }

      // Parcel physically scanned = ground truth AWB. StockX API can lag (stale states / reseller swap),
      // leaving OrderMatch.stockxAwb null forever. Never overwrite an existing AWB. Only a real carrier number
      // is stored: a product barcode (GTIN path, or an EAN scanned on a damaged parcel) or a typed SKU never is.
      if (awb && (await mayPersistAwb())) {
        await prisma.orderMatch
          .updateMany({
            where: {
              id: { in: selectedMatches.map((m) => m.id) },
              OR: [{ stockxAwb: null }, { stockxAwb: "" }],
            },
            data: { stockxAwb: awb },
          })
          .catch((err: any) => {
            console.error("[FULFILL-FROM-AWB] stockxAwb backfill failed", err?.message ?? String(err));
          });
      }

      // Auto Business ship+fulfill cost for shoe orders (idempotent; recoverable via note marker).
      await upsertShopifyFulfillmentExpenses({
        shopifyOrderId,
        shopifyOrderName: shippedOrderName,
        fulfilledAt: record.labelGeneratedAt ?? record.createdAt,
      }).catch((err: any) => {
        console.error("[FULFILL-FROM-AWB] fulfillment expense upsert failed", {
          shopifyOrderId,
          message: err?.message ?? String(err),
        });
      });

      if (notifyCustomer && swissPostLabelId) {
        await notifyCustomerShippedViaLaPoste({
          shopifyOrderId,
          shopifyOrderName: shippedOrderName,
          trackingNumber: swissPostLabelId,
          trackingUrl,
          trackingCompany: "Swiss Post",
          matchIds: selectedMatches.map((m) => m.id),
        }).catch((err: any) => {
          console.error("[FULFILL-FROM-AWB] customer ship email failed", {
            shopifyOrderId,
            message: err?.message ?? String(err),
          });
        });
      }
    });

    lockResolved = true;
    // Reference kept so `fulfillScanIdempotencyKey` import stays legitimate
    // for consumers reading the cache key format from server logs.
    void fulfillScanIdempotencyKey;

    return NextResponse.json(successPayload, { status: 200 });
  } catch (error: any) {
    console.error("[FULFILL-FROM-AWB] Error:", error?.message || error);
    if (error?.stack) {
      console.error("[FULFILL-FROM-AWB] Stack:", error.stack);
    }
    if (outerIdempotencyKey) {
      if (externalSideEffectStarted) {
        await markExternalSideEffectUnknown({
          idempotencyKey: outerIdempotencyKey,
          error: String(error?.message || error),
        }).catch(() => null);
      } else {
        await failFulfillAttemptBeforeExternal({
          idempotencyKey: outerIdempotencyKey,
          error: String(error?.message || error),
        }).catch(() => null);
      }
      lockResolved = true;
    }
    return NextResponse.json(
      { ok: false, status: "SHOPIFY_ERROR" as FulfillStatus, error: error.message || "Error" },
      { status: 500 }
    );
  } finally {
    if (!lockResolved && outerIdempotencyKey) {
      if (externalSideEffectStarted) {
        await markExternalSideEffectUnknown({
          idempotencyKey: outerIdempotencyKey,
          error: "Early exit after external side effect started — reconcile before retry.",
        }).catch(() => null);
      } else {
        await failFulfillAttemptBeforeExternal({
          idempotencyKey: outerIdempotencyKey,
          error: "Early exit without success (see prior response payload for details).",
        }).catch(() => null);
      }
    }
  }
}

