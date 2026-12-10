import { NextResponse } from "next/server";
import crypto from "node:crypto";
import { orderMatchHasLocalStockLotIdField, prisma } from "@/app/lib/prisma";
import { hashStockXStates, StockXState } from "@/app/lib/stockxTracking";
import { detectMilestone, isStockxInboundDeliveryMilestone } from "@/app/lib/stockxStatus";
import { decideMilestoneEmail } from "@/app/lib/notifications/milestoneEmailGate";
import { getMailer } from "@/app/lib/mailer";
import { fetchShopifyCustomerLocale } from "@/app/lib/mailer/orderLocale";
import { tryApplyResellFromReturnedStock } from "@/shopify/returns/resellFromReturnedStock";
import { toShopifyCreatedAtStorage } from "@/app/utils/shopifySellDate";
import {
  markOrderMatchMetafieldsSynced,
  setSupplierOrderMetafields,
} from "@/shopify/orders/setSupplierMetafields";
import {
  isCancelRebuyLink,
  resetProgressionMilestonesForCancelRebuy,
} from "@/lib/stockxDelayRebuy/resetMilestonesForCancelRebuy";
import { isReplacementBuy, refuseClaimedShopifyBuy } from "@/lib/stockxLifecycle/manualLink";
import { Prisma } from "@prisma/client";
/** Auto-send on new milestones only; rematch uses emailedAt / lastMilestoneKey gate. */
const AUTO_SEND_EMAILS = true;
// Date handling helpers live in this file
export const runtime = "nodejs";

/** Best-effort Shopify supplier.* metafields after OrderMatch write. */
async function syncSupplierMetafieldsForMatch(match: {
  id: string;
  shopifyOrderId: string;
  stockxOrderNumber: string | null;
  stockxStatus?: string | null;
  stockxEstimatedDelivery?: Date | null;
  supplierCost?: number | string | { toString(): string } | null;
  marginAmount?: number | string | { toString(): string } | null;
  marginPercent?: number | string | { toString(): string } | null;
  stockxAwb?: string | null;
  stockxTrackingUrl?: string | null;
}): Promise<boolean> {
  const stockxOrderNumber = String(match.stockxOrderNumber ?? "").trim();
  const shopifyOrderId = String(match.shopifyOrderId ?? "").trim();
  if (!stockxOrderNumber || !shopifyOrderId) return false;

  const result = await setSupplierOrderMetafields({
    shopifyOrderId,
    stockxOrderNumber,
    stockxStatus: match.stockxStatus ?? null,
    estimatedDelivery: match.stockxEstimatedDelivery ?? null,
    supplierCost: match.supplierCost ?? null,
    marginAmount: match.marginAmount ?? null,
    marginPercent: match.marginPercent ?? null,
    trackingNumber: match.stockxAwb ?? null,
    trackingUrl: match.stockxTrackingUrl ?? null,
    skipDuplicateCheck: true,
  });

  if (result.ok) {
    await markOrderMatchMetafieldsSynced(match.id);
    return true;
  }

  console.error(
    `[DB] Shopify metafields failed for ${match.id}:`,
    result.error || "unknown"
  );
  return false;
}

type EmailMatch = {
  id: string;
  shopifyOrderId: string;
  customerTrackingToken: string | null;
  shopifyOrderName: string;
  shopifyProductTitle: string;
  shopifySku: string | null;
  shopifySizeEU: string | null;
  shopifyTotalPriceChf: number | null;
  shopifyCustomerEmail: string | null;
  shopifyCustomerFirstName: string | null;
  shopifyCustomerLastName: string | null;
  shopifyLineItemImageUrl: string | null;
  stockxCheckoutType: string | null;
  stockxOrderNumber: string | null;
  stockxSkuKey: string | null;
  stockxSizeEU: string | null;
  stockxTrackingUrl: string | null;
  stockxAwb: string | null;
  stockxEstimatedDelivery: Date | null;
  stockxLatestEstimatedDelivery: Date | null;
};

function pickEmailMatch(m: any): EmailMatch {
  const toNumberMaybe = (v: any): number | null => {
    if (v == null) return null;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string") {
      const direct = Number(v);
      if (Number.isFinite(direct)) return direct;
      const cleaned = v.replace(/[^\d,.-]/g, "").trim();
      if (!cleaned) return null;
      const normalized = cleaned.includes(".") ? cleaned.replace(/,/g, "") : cleaned.replace(",", ".");
      const parsed = Number(normalized);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (typeof v?.toNumber === "function") {
      try {
        const n = v.toNumber();
        return Number.isFinite(n) ? n : null;
      } catch {
        return null;
      }
    }
    return null;
  };

  return {
    id: m.id,
    shopifyOrderId: String(m.shopifyOrderId ?? ""),
    customerTrackingToken: m.customerTrackingToken ?? null,
    shopifyOrderName: m.shopifyOrderName,
    shopifyProductTitle: m.shopifyProductTitle,
    shopifySku: m.shopifySku ?? null,
    shopifySizeEU: m.shopifySizeEU ?? null,
    shopifyTotalPriceChf: toNumberMaybe(m.shopifyTotalPrice ?? null),
    shopifyCustomerEmail: m.shopifyCustomerEmail ?? null,
    shopifyCustomerFirstName: m.shopifyCustomerFirstName ?? null,
    shopifyCustomerLastName: m.shopifyCustomerLastName ?? null,
    shopifyLineItemImageUrl: m.shopifyLineItemImageUrl ?? null,
    stockxCheckoutType: m.stockxCheckoutType ?? null,
    stockxOrderNumber: m.stockxOrderNumber ?? null,
    stockxSkuKey: m.stockxSkuKey ?? null,
    stockxSizeEU: m.stockxSizeEU ?? null,
    stockxTrackingUrl: m.stockxTrackingUrl ?? null,
    stockxAwb: m.stockxAwb ?? null,
    stockxEstimatedDelivery: m.stockxEstimatedDelivery ?? null,
    stockxLatestEstimatedDelivery: m.stockxLatestEstimatedDelivery ?? null,
  };
}

async function upsertMilestoneEventAndMaybeEmail(opts: {
  match: EmailMatch;
  previousLastMilestoneKey: string | null;
  checkoutType: string | null;
  states: StockXState[] | null;
  statesHash: string | null;
}) {
  const milestone = detectMilestone(opts.checkoutType, opts.states, opts.match.stockxOrderNumber || null);
  const milestoneKey = milestone?.key || null;

  const preGate = decideMilestoneEmail({
    milestoneKey,
    previousLastMilestoneKey: opts.previousLastMilestoneKey,
    isInboundDeliveryMilestone: Boolean(
      milestoneKey && isStockxInboundDeliveryMilestone(milestoneKey)
    ),
    emailedAt: null,
    autoSendEmails: AUTO_SEND_EMAILS,
  });
  if (!preGate.shouldUpsertEvent) {
    return;
  }

  // Upsert event so we can retry sending if needed (no dupes)
  const event = await prisma.stockXStatusEvent.upsert({
    where: {
      orderMatchId_milestoneKey: { orderMatchId: opts.match.id, milestoneKey: milestoneKey! },
    },
    create: {
      orderMatchId: opts.match.id,
      milestoneKey: milestoneKey!,
      milestoneTitle: milestone?.title || milestoneKey!,
      statesHash: opts.statesHash || "",
    },
    update: {
      milestoneTitle: milestone?.title || milestoneKey!,
      statesHash: opts.statesHash || "",
    },
    select: {
      id: true,
      emailedAt: true,
    },
  });

  const sendGate = decideMilestoneEmail({
    milestoneKey,
    previousLastMilestoneKey: opts.previousLastMilestoneKey,
    isInboundDeliveryMilestone: false,
    emailedAt: event.emailedAt,
    autoSendEmails: AUTO_SEND_EMAILS,
  });
  if (!sendGate.shouldSend) {
    if (sendGate.reason === "auto_send_disabled") {
      console.log("[EMAIL] Auto send disabled; event recorded but not delivered");
    }
    return;
  }
  // Gate only sends when milestoneKey is set; narrow for TS (blocked #179 VPS build).
  if (!milestoneKey) return;

  const mailer = getMailer();
  const overrideTo = (process.env.POSTMARK_OVERRIDE_TO || "").trim();
  const to = overrideTo || (opts.match.shopifyCustomerEmail || "").trim();
  if (!to) {
    console.log("[EMAIL] Missing customer email; skipping delivery");
    return;
  }
  const customerLocale = await fetchShopifyCustomerLocale(opts.match.shopifyOrderId);
  const sendRes = await mailer.sendStockXMilestoneEmail({
    to,
    customerLocale,
    stockxStates: opts.states,
    match: opts.match,
    milestone: {
      key: milestoneKey,
      title: milestone?.title || milestoneKey,
      description: milestone?.description || "",
    },
  });

  if (sendRes.ok) {
    await prisma.stockXStatusEvent.update({
      where: { id: event.id },
      data: {
        emailedAt: new Date(),
        emailTo: sendRes.to,
        emailProvider: sendRes.provider,
        emailProviderId: sendRes.providerMessageId || null,
        emailError: null,
      },
    });
    await prisma.orderMatch.update({
      where: { id: opts.match.id },
      data: { lastMilestoneKey: milestoneKey, lastMilestoneAt: new Date() },
    });
    return;
  }

  await prisma.stockXStatusEvent.update({
    where: { id: event.id },
    data: {
      emailTo: sendRes.to,
      emailProvider: sendRes.provider,
      emailError: sendRes.error.slice(0, 1000),
    },
  });
}

/**
 * POST /api/db/save-match
 * 
 * Saves or updates a Shopify-StockX order match in the database.
 * If a match for this lineItemId already exists, it will be updated (upsert).
 */
export async function POST(req: Request) {
  try {
    const body = await req.json();

    const parseFlexibleDate = (value: any): Date | null => {
      if (!value) return null;
      const direct = new Date(value);
      if (!isNaN(direct.getTime())) return direct;
      if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
        const patched = new Date(`${value}:00`);
        if (!isNaN(patched.getTime())) return patched;
      }
      return null;
    };

    const toDateOnlyUtc = (d: Date | null): Date | null => {
      if (!d) return null;
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    };

    const {
      stockxChainId,
      stockxOrderId,
      shopifyOrderId,
      shopifyOrderName,
      shopifyCreatedAt,
      shopifyLineItemId,
      shopifyProductTitle,
      shopifySku,
      shopifySizeEU,
      shopifyTotalPrice,
      shopifyCurrencyCode,
      shopifyCustomerEmail,
      shopifyCustomerFirstName,
      shopifyCustomerLastName,
      shopifyLineItemImageUrl,
      stockxOrderNumber,
      stockxProductName,
      stockxSizeEU,
      stockxSkuKey,
      stockxPurchaseDate,
      matchConfidence,
      matchScore,
      matchType,
      matchReasons,
      timeDiffHours,
      stockxStatus,
      stockxEstimatedDelivery,
      stockxLatestEstimatedDelivery,
      supplierCost,
      marginAmount,
      marginPercent,
      manualCostOverride,
      shopifyMetafieldsSynced,
      supplierSource, // NEW: STOCKX | MANUAL | OTHER
      supplierPurchaseDate, // NEW: Alias for stockxPurchaseDate
      supplierOrderRef, // NEW: Manual supplier reference (friend, local, etc.)
      estimatedDeliveryDate, // NEW: ETA for manual suppliers
      stockxAwb, // NEW: Air Waybill / tracking number (extracted from trackingUrl)
      stockxTrackingUrl, // NEW: Full tracking URL from shipping.shipment
      stockxCheckoutType, // NEW: StockX checkoutType (STANDARD / EXPRESS_*)
      stockxStates, // NEW: StockX states array (raw)
      updateTrackingOnly, // NEW: only update tracking/status fields
      localStockLotId: requestedLocalStockLotId,
    } = body;
    
    // 🔍 DEBUG: Log received chainId/orderId
    if (stockxOrderNumber) {
      console.log(`[SAVE-MATCH] Received for ${stockxOrderNumber}:`, {
        chainId: stockxChainId,
        orderId: stockxOrderId,
        hasChainId: !!stockxChainId,
        hasOrderId: !!stockxOrderId
      });
    }

    // Validation
    if (!shopifyLineItemId) {
      return NextResponse.json(
        { error: "Missing required field: shopifyLineItemId" },
        { status: 400 }
      );
    }

    const existingMatch = await prisma.orderMatch.findUnique({
      where: { shopifyLineItemId },
      select: {
        id: true,
        shopifyOrderId: true,
        stockxOrderNumber: true,
        stockxChainId: true,
        stockxOrderId: true,
        stockxStatus: true,
        stockxTrackingUrl: true,
        stockxAwb: true,
        stockxEstimatedDelivery: true,
        stockxLatestEstimatedDelivery: true,
        stockxPurchaseDate: true,
        stockxCheckoutType: true,
        stockxStates: true,
        stockxStatesHash: true,
        lastMilestoneKey: true,
        shopifyMetafieldsSynced: true,
        supplierCost: true,
        marginAmount: true,
        marginPercent: true,
        manualCaseStatus: true,
        manualRevenueAdjustment: true,
        manualCostOverride: true,
        returnReason: true,
        returnFeePercent: true,
        returnFeeAmountChf: true,
        returnedStockValueChf: true,
      },
    });

    // Determine supplier source
    let finalSupplierSource = supplierSource || (stockxOrderNumber ? "STOCKX" : "MANUAL");
    let isManualSupplier = finalSupplierSource === "MANUAL" || finalSupplierSource === "OTHER";
    let isLocalSupplier = finalSupplierSource === "LOCAL";
    
    // Manual suppliers don't need StockX order number
    const isManualCostEntry = matchType === "MANUAL_COST" || (!stockxOrderNumber && manualCostOverride);

    const looksLikeRealStockx =
      Boolean(stockxOrderNumber) &&
      !String(stockxOrderNumber).startsWith("MANUAL-") &&
      !String(stockxOrderNumber).startsWith("ESS-") &&
      !String(stockxOrderNumber).startsWith("LOCAL-");

    let localStockLotId: string | null = requestedLocalStockLotId || null;
    let localStockStatus: string | null = null;
    let resolvedSupplierCost = supplierCost ?? 0;
    let resolvedMarginAmount = marginAmount ?? 0;
    let resolvedMarginPercent = marginPercent ?? 0;
    let resolvedManualCostOverride = manualCostOverride || null;
    let resolvedManualNote: string | null = null;

    // Local stock ops (consume, Shopify decrement, price/feeds) run on orders/paid — save-match is ledger/UI only.
    if (isLocalSupplier) {
      localStockStatus = "LOCAL_STOCK";
    }
    
    if (!isManualCostEntry && !isManualSupplier && !isLocalSupplier && !stockxOrderNumber) {
      return NextResponse.json(
        { error: "Missing required field: stockxOrderNumber (unless manual/local supplier)" },
        { status: 400 }
      );
    }

    console.log(`[DB] Upserting match: ${shopifyOrderName} → ${stockxOrderNumber || supplierOrderRef || "MANUAL"} [Source: ${finalSupplierSource}]`);

    // Determine final values based on supplier source
    const finalStockxOrderNumber =
      stockxOrderNumber ||
      supplierOrderRef ||
      (isLocalSupplier
        ? `LOCAL-${shopifyLineItemId.slice(-8)}`
        : `MANUAL-${shopifyLineItemId.slice(-8)}`);
    const finalStockxProductName = stockxProductName || shopifyProductTitle;
    let resolvedStockxStatus: string | null = localStockStatus || stockxStatus || null;
    const finalMatchType = isLocalSupplier
      ? "LOCAL_AUTO"
      : isManualCostEntry
        ? "MANUAL_COST"
        : matchType;
    let finalPurchaseDate = supplierPurchaseDate || stockxPurchaseDate;
    let finalEstimatedDelivery = estimatedDeliveryDate || stockxEstimatedDelivery;
    let finalLatestEstimatedDelivery = stockxLatestEstimatedDelivery || null;
    let resolvedTrackingUrl = stockxTrackingUrl || null;
    let resolvedAwb = stockxAwb || null;
    let resolvedCheckoutType = stockxCheckoutType || null;
    let resolvedStates = stockxStates || null;
    let resolvedStatesHash = hashStockXStates(resolvedStates as any);

    // NOTE: We no longer fetch StockX details here.
    // All tracking/checkoutType/states must come from the enriched StockX order payload.

    // Another number replacing the stored one is a NEW purchase (same rule as the automatic link): the old buy's
    // parcel data, states and status must not follow it.
    const prevStockxNumber = String(existingMatch?.stockxOrderNumber ?? "").trim();
    const isNewBuyLink = !updateTrackingOnly && Boolean(existingMatch) && isReplacementBuy(prevStockxNumber, finalStockxOrderNumber);

    const finalStockxStatus =
      resolvedStockxStatus ||
      (isLocalSupplier
        ? "LOCAL_STOCK"
        : isManualSupplier
          ? "MANUAL_SUPPLIER"
          : isNewBuyLink && looksLikeRealStockx
            ? "ORDERED"
            : "MANUAL_COST_ONLY");
    const parsedPurchaseDate = toDateOnlyUtc(parseFlexibleDate(finalPurchaseDate));
    const parsedEstimatedDelivery = toDateOnlyUtc(parseFlexibleDate(finalEstimatedDelivery));
    const parsedLatestEstimatedDelivery = toDateOnlyUtc(parseFlexibleDate(finalLatestEstimatedDelivery));

    const parsedShopifyCreatedAt = (() => {
      const raw = parseFlexibleDate(shopifyCreatedAt);
      if (!raw) return null;
      // Store Zurich-local wall time as UTC (no extra offset on display/grouping)
      return toShopifyCreatedAtStorage(raw);
    })();
    const shouldUpdateStates =
      resolvedStatesHash != null && resolvedStatesHash !== existingMatch?.stockxStatesHash;

    // Tracking of ANOTHER buy must never be written onto this line (a stale client would show the new purchase
    // with the old parcel).
    if (updateTrackingOnly && existingMatch && stockxOrderNumber && isReplacementBuy(prevStockxNumber, String(stockxOrderNumber))) {
      return NextResponse.json(
        {
          error: `Line holds StockX ${prevStockxNumber}, not ${stockxOrderNumber}: tracking not applied`,
          code: "stockx_order_mismatch",
        },
        { status: 409 }
      );
    }
    // One StockX order backs one sale: refuse a buy already held by another line or another channel.
    if (!updateTrackingOnly && looksLikeRealStockx && finalSupplierSource === "STOCKX") {
      const refusal = await refuseClaimedShopifyBuy({
        shopifyLineItemId,
        stockxOrderNumber: String(stockxOrderNumber),
        stockxOrderId: stockxOrderId || null,
      });
      if (refusal) {
        return NextResponse.json({ error: refusal.error, code: refusal.code }, { status: 409 });
      }
    }

    if (updateTrackingOnly && existingMatch) {
      const trackingUpdate: Record<string, any> = {};
      if (finalStockxStatus && finalStockxStatus !== existingMatch.stockxStatus) {
        trackingUpdate.stockxStatus = finalStockxStatus;
      }
      if (resolvedAwb && resolvedAwb !== existingMatch.stockxAwb) {
        trackingUpdate.stockxAwb = resolvedAwb;
      }
      if (resolvedTrackingUrl && resolvedTrackingUrl !== existingMatch.stockxTrackingUrl) {
        trackingUpdate.stockxTrackingUrl = resolvedTrackingUrl;
      }
      if (resolvedCheckoutType && resolvedCheckoutType !== existingMatch.stockxCheckoutType) {
        trackingUpdate.stockxCheckoutType = resolvedCheckoutType;
      }
      if (
        parsedEstimatedDelivery &&
        (!existingMatch.stockxEstimatedDelivery ||
          parsedEstimatedDelivery.getTime() !== new Date(existingMatch.stockxEstimatedDelivery).getTime())
      ) {
        trackingUpdate.stockxEstimatedDelivery = parsedEstimatedDelivery;
      }
      if (
        parsedLatestEstimatedDelivery &&
        (!existingMatch.stockxLatestEstimatedDelivery ||
          parsedLatestEstimatedDelivery.getTime() !==
            new Date(existingMatch.stockxLatestEstimatedDelivery).getTime())
      ) {
        trackingUpdate.stockxLatestEstimatedDelivery = parsedLatestEstimatedDelivery;
      }
      if (
        resolvedStates &&
        resolvedStatesHash &&
        resolvedStatesHash !== existingMatch.stockxStatesHash
      ) {
        trackingUpdate.stockxStates = resolvedStates;
        trackingUpdate.stockxStatesHash = resolvedStatesHash;
        trackingUpdate.stockxStatesUpdatedAt = new Date();
      }
      if (Object.keys(trackingUpdate).length > 0) {
        trackingUpdate.updatedAt = new Date();
        await prisma.orderMatch.update({
          where: { shopifyLineItemId },
          data: trackingUpdate,
        });
      }

      // Milestone detection + mailer (tracking-only updates can advance milestones too)
      const updated = await prisma.orderMatch.findUnique({
        where: { shopifyLineItemId },
        select: {
          id: true,
          customerTrackingToken: true,
          shopifyOrderName: true,
          shopifyProductTitle: true,
          shopifySku: true,
          shopifySizeEU: true,
          shopifyTotalPrice: true,
          shopifyCustomerEmail: true,
          shopifyCustomerFirstName: true,
          shopifyCustomerLastName: true,
          shopifyLineItemImageUrl: true,
          stockxTrackingUrl: true,
          stockxAwb: true,
          stockxEstimatedDelivery: true,
          stockxLatestEstimatedDelivery: true,
          stockxCheckoutType: true,
          stockxSkuKey: true,
          stockxSizeEU: true,
          stockxStates: true,
          stockxStatesHash: true,
          lastMilestoneKey: true,
        },
      });

      if (updated) {
        await upsertMilestoneEventAndMaybeEmail({
          match: pickEmailMatch(updated),
          previousLastMilestoneKey: existingMatch.lastMilestoneKey || null,
          checkoutType: updated.stockxCheckoutType || null,
          states: (updated.stockxStates as StockXState[]) || null,
          statesHash: updated.stockxStatesHash || null,
        });
      }

      // Keep supplier.status / ETA / AWB metafields fresh on tracking-only saves.
      let metafieldsSynced = existingMatch.shopifyMetafieldsSynced || false;
      if (Object.keys(trackingUpdate).length > 0 || !metafieldsSynced) {
        metafieldsSynced = await syncSupplierMetafieldsForMatch({
          id: existingMatch.id,
          shopifyOrderId: existingMatch.shopifyOrderId,
          stockxOrderNumber: finalStockxOrderNumber || existingMatch.stockxOrderNumber,
          stockxStatus: (trackingUpdate.stockxStatus as string | undefined) || finalStockxStatus || existingMatch.stockxStatus,
          stockxEstimatedDelivery:
            (trackingUpdate.stockxEstimatedDelivery as Date | undefined) ||
            parsedEstimatedDelivery ||
            existingMatch.stockxEstimatedDelivery,
          supplierCost: existingMatch.supplierCost,
          marginAmount: existingMatch.marginAmount,
          marginPercent: existingMatch.marginPercent,
          stockxAwb:
            (trackingUpdate.stockxAwb as string | undefined) ||
            resolvedAwb ||
            existingMatch.stockxAwb,
          stockxTrackingUrl:
            (trackingUpdate.stockxTrackingUrl as string | undefined) ||
            resolvedTrackingUrl ||
            existingMatch.stockxTrackingUrl,
        });
      }

      return NextResponse.json(
        {
          success: true,
          match: {
            ...existingMatch,
            ...trackingUpdate,
            shopifyMetafieldsSynced: metafieldsSynced,
          },
        },
        { status: 200 }
      );
    }

    const hasNewStockxData = (() => {
      if (!existingMatch) return true;
      const diff = (incoming: any, current: any) => {
        if (incoming === null || incoming === undefined || incoming === "") return false;
        return String(incoming) !== String(current ?? "");
      };
      const dateDiff = (incoming: Date | null, current: Date | null) => {
        if (!incoming) return false;
        if (!current) return true;
        return incoming.getTime() !== current.getTime();
      };

      return (
        diff(finalStockxOrderNumber, existingMatch.stockxOrderNumber) ||
        diff(stockxChainId, existingMatch.stockxChainId) ||
        diff(stockxOrderId, existingMatch.stockxOrderId) ||
        diff(finalStockxStatus, existingMatch.stockxStatus) ||
        diff(resolvedTrackingUrl, existingMatch.stockxTrackingUrl) ||
        diff(resolvedAwb, existingMatch.stockxAwb) ||
        diff(resolvedCheckoutType, existingMatch.stockxCheckoutType) ||
        (resolvedStatesHash != null && resolvedStatesHash !== existingMatch.stockxStatesHash) ||
        dateDiff(parsedEstimatedDelivery, existingMatch.stockxEstimatedDelivery) ||
        dateDiff(parsedLatestEstimatedDelivery, (existingMatch as any).stockxLatestEstimatedDelivery ?? null) ||
        dateDiff(parsedPurchaseDate, existingMatch.stockxPurchaseDate)
      );
    })();

    // Metafield sync happens after upsert — never trust client "synced" flag.
    const resolvedMetafieldsSynced = false;
    const resolvedMetafieldsSetAt = null as Date | null;

    const hasManualOverrides =
      !!existingMatch?.manualCaseStatus ||
      existingMatch?.manualRevenueAdjustment != null ||
      existingMatch?.manualCostOverride != null ||
      existingMatch?.returnReason != null ||
      existingMatch?.returnFeePercent != null ||
      existingMatch?.returnFeeAmountChf != null ||
      existingMatch?.returnedStockValueChf != null;

    // Fallback: legacy SKU resell absorb when no LocalStockLot was available.
    if (
      !existingMatch &&
      !localStockLotId &&
      !manualCostOverride &&
      shopifySku &&
      Number(resolvedSupplierCost) > 0
    ) {
      try {
        const resell = await tryApplyResellFromReturnedStock({
          shopifySku,
          shopifyLineItemId,
          shopifyOrderId,
          revenue: Number(shopifyTotalPrice) || 0,
          supplierCost: Number(resolvedSupplierCost) || 0,
        });
        if (resell) {
          resolvedSupplierCost = resell.supplierCost;
          resolvedManualCostOverride = resell.manualCostOverride;
          resolvedMarginAmount = resell.marginAmount;
          resolvedMarginPercent = resell.marginPercent;
          resolvedManualNote = resell.manualNote;
          console.log(
            `[DB] Resell from returned stock: ${shopifyOrderName} ${shopifySku} ← ${resell.consumedReturnMatchId}`
          );
        }
      } catch (error: any) {
        console.error("[DB] Resell-from-return lookup failed:", error?.message ?? error);
      }
    }

    const localStockLotField = orderMatchHasLocalStockLotIdField();
    const localStockLotUpdate = localStockLotField
      ? { localStockLotId: localStockLotId || undefined }
      : {};

    // Upsert (create or update)
    const match = await prisma.orderMatch.upsert({
      where: { shopifyLineItemId },
      update: {
        supplierSource: finalSupplierSource,
        stockxOrderNumber: finalStockxOrderNumber,
        // Preserve if not provided, unless another purchase replaces the stored one (then the old ids must go).
        stockxChainId: stockxChainId || (isNewBuyLink ? null : undefined),
        stockxOrderId: stockxOrderId || (isNewBuyLink ? null : undefined),
        stockxProductName: finalStockxProductName,
        stockxSizeEU,
        stockxSkuKey,
        stockxPurchaseDate: parsedPurchaseDate || undefined,
        shopifyCreatedAt: parsedShopifyCreatedAt || undefined,
        shopifyCustomerEmail: shopifyCustomerEmail ?? undefined,
        shopifyCustomerFirstName: shopifyCustomerFirstName ?? undefined,
        shopifyCustomerLastName: shopifyCustomerLastName ?? undefined,
        shopifyLineItemImageUrl: shopifyLineItemImageUrl ?? undefined,
        matchConfidence,
        matchScore,
        matchType: finalMatchType,
        matchReasons: JSON.stringify(matchReasons || []),
        timeDiffHours,
        stockxStatus: finalStockxStatus,
        stockxAwb: resolvedAwb || (isNewBuyLink ? null : undefined),
        stockxTrackingUrl: resolvedTrackingUrl || (isNewBuyLink ? null : undefined),
        stockxEstimatedDelivery: parsedEstimatedDelivery || (isNewBuyLink ? null : undefined),
        stockxLatestEstimatedDelivery: parsedLatestEstimatedDelivery || (isNewBuyLink ? null : undefined),
        stockxCheckoutType: resolvedCheckoutType || (isNewBuyLink ? null : undefined),
        stockxStates: shouldUpdateStates || isNewBuyLink ? resolvedStates || Prisma.DbNull : undefined,
        stockxStatesHash: shouldUpdateStates || isNewBuyLink ? resolvedStatesHash || null : undefined,
        stockxStatesUpdatedAt: shouldUpdateStates ? new Date() : isNewBuyLink ? null : undefined,
        supplierCost: hasManualOverrides ? undefined : resolvedSupplierCost,
        marginAmount: hasManualOverrides ? undefined : resolvedMarginAmount,
        marginPercent: hasManualOverrides ? undefined : resolvedMarginPercent,
        manualCostOverride: hasManualOverrides ? undefined : resolvedManualCostOverride,
        ...localStockLotUpdate,
        shopifyMetafieldsSynced: resolvedMetafieldsSynced,
        shopifyMetafieldsSetAt: resolvedMetafieldsSetAt,
        updatedAt: new Date(),
      },
      create: {
        shopifyOrderId,
        shopifyOrderName,
        shopifyCreatedAt: parsedShopifyCreatedAt || null,
        shopifyLineItemId,
        shopifyProductTitle,
        shopifySku: shopifySku || null,
        shopifySizeEU: shopifySizeEU || null,
        shopifyTotalPrice,
        shopifyCurrencyCode: shopifyCurrencyCode || "CHF",
        shopifyCustomerEmail: shopifyCustomerEmail ?? null,
        shopifyCustomerFirstName: shopifyCustomerFirstName ?? null,
        shopifyCustomerLastName: shopifyCustomerLastName ?? null,
        shopifyLineItemImageUrl: shopifyLineItemImageUrl ?? null,
        supplierSource: finalSupplierSource,
        stockxChainId: stockxChainId || null,
        stockxOrderNumber: finalStockxOrderNumber,
        stockxOrderId: stockxOrderId || null,
        stockxProductName: finalStockxProductName,
        stockxSizeEU: stockxSizeEU || null,
        stockxSkuKey: stockxSkuKey || null,
        stockxPurchaseDate: parsedPurchaseDate || null,
        matchConfidence: matchConfidence ?? (isManualSupplier ? "HIGH" : "MEDIUM"),
        matchScore: matchScore ?? (isManualSupplier ? 1.0 : 0.0),
        matchType: finalMatchType || "MANUAL",
        matchReasons: JSON.stringify(matchReasons || []),
        timeDiffHours: timeDiffHours ?? null,
        stockxStatus: finalStockxStatus,
        stockxAwb: resolvedAwb || null,
        stockxTrackingUrl: resolvedTrackingUrl || null,
        stockxEstimatedDelivery: parsedEstimatedDelivery || null,
        stockxLatestEstimatedDelivery: parsedLatestEstimatedDelivery || null,
        stockxCheckoutType: resolvedCheckoutType || null,
        stockxStates: resolvedStates || null,
        stockxStatesHash: resolvedStatesHash || null,
        stockxStatesUpdatedAt: resolvedStatesHash ? new Date() : null,
        supplierCost: resolvedSupplierCost,
        marginAmount: resolvedMarginAmount,
        marginPercent: resolvedMarginPercent,
        manualCostOverride: resolvedManualCostOverride,
        manualNote: resolvedManualNote,
        ...(localStockLotField ? { localStockLotId: localStockLotId || null } : {}),
        shopifyMetafieldsSynced: false,
        shopifyMetafieldsSetAt: null,
        customerTrackingToken: crypto.randomUUID(),
      },
    });

    console.log(`[DB] Match saved: ${match.id}`);

    // Cancel→rebuy (manual dashboard rematch): wipe old progression mails so AWB
    // can notify again for the new StockX order number.
    let previousLastMilestoneKey = existingMatch?.lastMilestoneKey || null;
    if (
      isCancelRebuyLink({
        previousStockxOrderNumber: existingMatch?.stockxOrderNumber,
        previousStockxStatus: existingMatch?.stockxStatus,
        newStockxOrderNumber: finalStockxOrderNumber,
      })
    ) {
      const reset = await resetProgressionMilestonesForCancelRebuy(match.id, {
        seedConfirmedAsEmailed: true,
        checkoutType: resolvedCheckoutType || match.stockxCheckoutType,
        stockxOrderNumber: finalStockxOrderNumber,
      });
      previousLastMilestoneKey = reset.seededConfirmedKey;
    }

    // 🔍 VALIDATION: Verify chainId/orderId were persisted
    if (stockxOrderNumber && (stockxChainId || stockxOrderId)) {
      console.log(`[DB] ✅ Verification - chainId/orderId persisted:`, {
        stockxChainId: match.stockxChainId,
        stockxOrderId: match.stockxOrderId,
        stockxOrderNumber: match.stockxOrderNumber
      });
      
      if (!match.stockxChainId && stockxChainId) {
        console.error(`[DB] ❌ WARNING: chainId was sent but not persisted!`, {
          sent: stockxChainId,
          persisted: match.stockxChainId
        });
      }
      if (!match.stockxOrderId && stockxOrderId) {
        console.error(`[DB] ❌ WARNING: orderId was sent but not persisted!`, {
          sent: stockxOrderId,
          persisted: match.stockxOrderId
        });
      }
    }

    await upsertMilestoneEventAndMaybeEmail({
      match: pickEmailMatch(match),
      previousLastMilestoneKey,
      checkoutType: (match.stockxCheckoutType as string | null) || null,
      states: (match.stockxStates as StockXState[]) || null,
      statesHash: (match.stockxStatesHash as string | null) || null,
    });

    const metafieldsSynced = await syncSupplierMetafieldsForMatch({
      id: match.id,
      shopifyOrderId: match.shopifyOrderId,
      stockxOrderNumber: match.stockxOrderNumber,
      stockxStatus: match.stockxStatus,
      stockxEstimatedDelivery: match.stockxEstimatedDelivery,
      supplierCost: match.supplierCost,
      marginAmount: match.marginAmount,
      marginPercent: match.marginPercent,
      stockxAwb: match.stockxAwb,
      stockxTrackingUrl: match.stockxTrackingUrl,
    });

    return NextResponse.json(
      { success: true, match: { ...match, shopifyMetafieldsSynced: metafieldsSynced } },
      { status: 200 }
    );
  } catch (error: any) {
    console.error("[DB] Error saving match:", error);
    return NextResponse.json(
      { error: "Failed to save match", details: error.message },
      { status: 500 }
    );
  }
}


