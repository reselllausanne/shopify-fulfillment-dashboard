import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { buildStockxOrderClaimIndex, findStockxOrderClaim } from "@/app/lib/stockxCrossChannelClaims";
import { toShopifyCreatedAtStorage } from "@/app/utils/shopifySellDate";
import { sendPurchaseConfirmedEmailForMatch } from "@/app/lib/notifications/stockxEmail";
import type { StockxDesiredLane } from "@/lib/stockxAutoCheckout/types";
import { enrichOrderMatchFromStockxOrderNumber } from "@/lib/stockxAutoCheckout/enrichAfterLink";
import { isCustomerDelayMailEnabled } from "@/lib/stockxDelayRebuy/flags";
import {
  isCancelRebuyLink,
  resetProgressionMilestonesForCancelRebuy,
} from "@/lib/stockxDelayRebuy/resetMilestonesForCancelRebuy";
import { sendCustomerDelayMail } from "@/lib/stockxDelayRebuy/sendCustomer";
import { liveStockxBuyOf, surplusRefusal } from "@/lib/stockxLifecycle/surplus";
import {
  markOrderMatchMetafieldsSynced,
  setSupplierOrderMetafields,
} from "@/shopify/orders/setSupplierMetafields";

export type LinkAfterBuyInput = {
  shopifyOrderId: string;
  shopifyOrderName: string;
  shopifyLineItemId: string;
  shopifyCreatedAt?: string | null;
  shopifyProductTitle: string;
  shopifySku: string | null;
  shopifySizeEU: string | null;
  shopifyTotalPrice: number;
  shopifyCurrencyCode?: string;
  shopifyCustomerEmail?: string | null;
  shopifyCustomerFirstName?: string | null;
  shopifyCustomerLastName?: string | null;
  shopifyLineItemImageUrl?: string | null;
  stockxOrderNumber: string;
  stockxProductName?: string | null;
  stockxSizeEU?: string | null;
  stockxSkuKey?: string | null;
  supplierCost: number;
  desiredLane: StockxDesiredLane;
  /** StockX checkoutType string when known (STANDARD / EXPRESS). */
  stockxCheckoutType?: string | null;
  estimatedDelivery?: string | Date | null;
  /** Skip the post-link customer mail (stale relink of an old buy). */
  skipPostLinkEmail?: boolean;
  /**
   * Operator override: replace a LIVE buy of the line by this one. Default off: a second buy for a line that
   * already has a live one is a surplus pair and is refused (see lib/stockxLifecycle/surplus.ts).
   */
  replaceLiveLink?: boolean;
};

/**
 * Intentional post-buy link (same as manual #7541 flow): OrderMatch upsert + supplier.order_number metafield.
 * No fuzzy matching — caller must pass exact StockX order number from confirmation.
 */
export async function linkStockxBuyToShopify(input: LinkAfterBuyInput): Promise<{
  ok: boolean;
  orderMatchId: string | null;
  metafieldsOk: boolean;
  enrichOk: boolean;
  enrichReason: string | null;
  error: string | null;
  /** True when the buy is an extra pair: the line already has another live buy, nothing was written. */
  surplus?: boolean;
}> {
  const stockxOrderNumber = String(input.stockxOrderNumber || "").trim();
  const shopifyLineItemId = String(input.shopifyLineItemId || "").trim();
  const shopifyOrderId = String(input.shopifyOrderId || "").trim();
  if (!stockxOrderNumber || !shopifyLineItemId || !shopifyOrderId) {
    return {
      ok: false,
      orderMatchId: null,
      metafieldsOk: false,
      enrichOk: false,
      enrichReason: null,
      error: "Missing ids",
    };
  }

  const sale = Number(input.shopifyTotalPrice) || 0;
  const cost = Number(input.supplierCost) || 0;
  const marginAmount = sale - cost;
  const marginPercent = sale > 0 ? (marginAmount / sale) * 100 : 0;
  const checkoutType =
    input.stockxCheckoutType ||
    (input.desiredLane === "EXPRESS" ? "EXPRESS" : "STANDARD");

  const existingOther = await prisma.orderMatch.findFirst({
    where: {
      stockxOrderNumber,
      NOT: { shopifyLineItemId },
    },
    select: { shopifyOrderName: true, shopifyLineItemId: true },
  });
  if (existingOther) {
    return {
      ok: false,
      orderMatchId: null,
      metafieldsOk: false,
      enrichOk: false,
      enrichReason: null,
      error: `StockX ${stockxOrderNumber} already linked to ${existingOther.shopifyOrderName}`,
    };
  }

  // One StockX order = one sale. A buy already claimed by Galaxus / Decathlon must not
  // also back a Shopify line (Shopify's own OrderMatch rows are handled just above).
  const crossClaim = findStockxOrderClaim(
    await buildStockxOrderClaimIndex({ stockxOrderNumbers: [stockxOrderNumber] }),
    null,
    stockxOrderNumber
  );
  if (crossClaim && crossClaim.channel !== "shopify") {
    return {
      ok: false,
      orderMatchId: null,
      metafieldsOk: false,
      enrichOk: false,
      enrichReason: null,
      error: `StockX ${stockxOrderNumber} already linked on ${crossClaim.channel}`,
    };
  }

  const parsedCreated = input.shopifyCreatedAt ? new Date(input.shopifyCreatedAt) : null;
  const shopifyCreatedAt =
    parsedCreated && !Number.isNaN(parsedCreated.getTime())
      ? toShopifyCreatedAtStorage(parsedCreated)
      : null;

  const prev = await prisma.orderMatch.findUnique({
    where: { shopifyLineItemId },
    select: { stockxOrderNumber: true, stockxStatus: true },
  });
  const prevNumber = String(prev?.stockxOrderNumber ?? "").trim();
  // Same buy linked again (retry, duplicate job): nothing about the buy may regress.
  const sameBuy = Boolean(prev) && prevNumber === stockxOrderNumber;
  // The line already holds a different LIVE buy: this one is a surplus pair, never a second link.
  const liveOther = sameBuy ? null : liveStockxBuyOf(prev);
  if (liveOther && !input.replaceLiveLink) {
    const refusal = surplusRefusal({
      channel: "shopify",
      saleRef: input.shopifyOrderName,
      incoming: stockxOrderNumber,
      live: liveOther,
    });
    return {
      ok: false,
      orderMatchId: null,
      metafieldsOk: false,
      enrichOk: false,
      enrichReason: null,
      error: refusal.error,
      surplus: true,
    };
  }
  const isCancelRebuy = isCancelRebuyLink({
    previousStockxOrderNumber: prev?.stockxOrderNumber,
    previousStockxStatus: prev?.stockxStatus,
    newStockxOrderNumber: stockxOrderNumber,
  });
  // Any other number replacing the stored one is a new purchase: the old parcel data must go.
  const isNewBuy = Boolean(prev) && Boolean(prevNumber) && !sameBuy;

  const match = await prisma.orderMatch.upsert({
    where: { shopifyLineItemId },
    create: {
      shopifyOrderId,
      shopifyOrderName: input.shopifyOrderName,
      shopifyLineItemId,
      shopifyProductTitle: input.shopifyProductTitle,
      shopifySku: input.shopifySku,
      shopifySizeEU: input.shopifySizeEU,
      shopifyTotalPrice: sale,
      shopifyCurrencyCode: input.shopifyCurrencyCode || "CHF",
      shopifyCreatedAt,
      shopifyCustomerEmail: input.shopifyCustomerEmail ?? null,
      shopifyCustomerFirstName: input.shopifyCustomerFirstName ?? null,
      shopifyCustomerLastName: input.shopifyCustomerLastName ?? null,
      shopifyLineItemImageUrl: input.shopifyLineItemImageUrl ?? null,
      // Same as manual save-match — needed for customer tracking links in emails.
      customerTrackingToken: randomUUID(),
      supplierSource: "STOCKX",
      stockxOrderNumber,
      stockxProductName: input.stockxProductName || input.shopifyProductTitle,
      stockxSizeEU: input.stockxSizeEU || input.shopifySizeEU,
      stockxSkuKey: input.stockxSkuKey || input.shopifySku,
      stockxPurchaseDate: new Date(),
      matchConfidence: "auto_checkout",
      matchScore: 100,
      matchType: "STOCKX_AUTO_CHECKOUT",
      matchReasons: JSON.stringify(["stockx_auto_checkout", `lane:${input.desiredLane}`]),
      stockxStatus: "ORDERED",
      stockxCheckoutType: checkoutType,
      supplierCost: cost,
      marginAmount,
      marginPercent,
      shopifyMetafieldsSynced: false,
    },
    update: {
      shopifyOrderId,
      shopifyOrderName: input.shopifyOrderName,
      shopifyProductTitle: input.shopifyProductTitle,
      shopifySku: input.shopifySku,
      shopifySizeEU: input.shopifySizeEU,
      shopifyTotalPrice: sale,
      // Only set when provided — never wipe an existing email with null.
      ...(input.shopifyCustomerEmail
        ? { shopifyCustomerEmail: input.shopifyCustomerEmail }
        : {}),
      ...(input.shopifyCustomerFirstName
        ? { shopifyCustomerFirstName: input.shopifyCustomerFirstName }
        : {}),
      ...(input.shopifyCustomerLastName
        ? { shopifyCustomerLastName: input.shopifyCustomerLastName }
        : {}),
      ...(input.shopifyLineItemImageUrl
        ? { shopifyLineItemImageUrl: input.shopifyLineItemImageUrl }
        : {}),
      stockxOrderNumber,
      stockxProductName: input.stockxProductName || input.shopifyProductTitle,
      stockxSizeEU: input.stockxSizeEU || input.shopifySizeEU,
      stockxSkuKey: input.stockxSkuKey || input.shopifySku,
      // A replay of the same buy keeps what the lifecycle already wrote (status, date, match type).
      ...(sameBuy
        ? {}
        : {
            stockxPurchaseDate: new Date(),
            matchConfidence: "auto_checkout",
            matchScore: 100,
            matchType: isCancelRebuy ? "STOCKX_CANCEL_REBUY" : "STOCKX_AUTO_CHECKOUT",
            matchReasons: JSON.stringify([
              isCancelRebuy ? "stockx_cancel_rebuy" : "stockx_auto_checkout",
              `lane:${input.desiredLane}`,
              ...(isCancelRebuy && prev?.stockxOrderNumber ? [`prev:${prev.stockxOrderNumber}`] : []),
            ]),
            stockxStatus: "ORDERED",
          }),
      stockxCheckoutType: checkoutType,
      supplierCost: cost,
      marginAmount,
      marginPercent,
      supplierSource: "STOCKX",
    },
    select: { id: true, customerTrackingToken: true },
  });

  // Drop stale tracking + progression mails from the cancelled buy so AWB cron
  // can email the new buy's milestones (old DELIVERED_TO_SWISS… etc. blocked otherwise).
  if (isNewBuy) {
    await prisma.orderMatch.update({
      where: { id: match.id },
      data: {
        stockxAwb: null,
        stockxTrackingUrl: null,
        stockxChainId: null,
        stockxOrderId: null,
        stockxStates: Prisma.DbNull,
        stockxStatesHash: null,
        stockxEstimatedDelivery: null,
        stockxLatestEstimatedDelivery: null,
      },
    });
  }
  if (isCancelRebuy) {
    await resetProgressionMilestonesForCancelRebuy(match.id, {
      seedConfirmedAsEmailed: true,
      checkoutType,
      stockxOrderNumber,
    });
  }

  // Rematch / older rows may lack a token — mint once (never rotate).
  if (!match.customerTrackingToken) {
    await prisma.orderMatch.update({
      where: { id: match.id },
      data: { customerTrackingToken: randomUUID() },
    });
  }

  let metafieldsOk = false;
  try {
    const meta = await setSupplierOrderMetafields({
      shopifyOrderId,
      stockxOrderNumber,
      stockxStatus: sameBuy ? String(prev?.stockxStatus || "ORDERED") : "ORDERED",
      estimatedDelivery: input.estimatedDelivery ?? null,
      supplierCost: cost,
      marginAmount,
      marginPercent: Number(marginPercent.toFixed(2)),
      skipDuplicateCheck: true,
    });
    metafieldsOk = meta.ok;
    if (metafieldsOk) {
      await markOrderMatchMetafieldsSynced(match.id);
    } else if (meta.error) {
      console.error("[STOCKX-AUTO] set metafields failed:", meta.error);
    }
  } catch (e) {
    console.error("[STOCKX-AUTO] set metafields failed", e);
    metafieldsOk = false;
  }

  // Best-effort: resolve chainId/orderId/states from StockX buying list by 03-…
  // so AWB cron can track later milestones.
  let enrichOk = false;
  let enrichReason: string | null = null;
  try {
    // A GOAT purchase is not in the StockX lists: its date comes from the caller, its status from lib/goat/follow.ts.
    const goat = /^GOAT-/i.test(stockxOrderNumber);
    const enriched = goat
      ? await prisma.orderMatch
          .update({ where: { id: match.id }, data: { stockxLatestEstimatedDelivery: input.estimatedDelivery ? new Date(input.estimatedDelivery) : null } })
          .then(() => ({ ok: true, reason: null }))
      : await enrichOrderMatchFromStockxOrderNumber({
          orderMatchId: match.id,
          stockxOrderNumber,
        });
    enrichOk = enriched.ok;
    enrichReason = enriched.reason;
    if (!enriched.ok) {
      console.warn(
        `[STOCKX-AUTO] enrich after link failed for ${stockxOrderNumber}:`,
        enriched.reason
      );
    }
  } catch (e: any) {
    enrichReason = e?.message || "enrich_threw";
    console.error("[STOCKX-AUTO] enrich after link threw", e);
  }

  // Cancel→rebuy: apology + new ETA (not a fresh "purchase confirmed").
  // Else: one confirmation mail now. Cron still sends later milestones.
  try {
    if (input.skipPostLinkEmail || sameBuy) {
      // stale relink, or the same buy linked again: no customer mail, AWB cron still advances milestones
    } else if (isCancelRebuy && isCustomerDelayMailEnabled()) {
      const emailRes = await sendCustomerDelayMail({
        orderMatchId: match.id,
        kind: "CANCEL_REBUY_LEGIT",
      });
      if (emailRes.sent) {
        console.log(
          `[STOCKX-AUTO] cancel-rebuy email sent for ${input.shopifyOrderName} → ${emailRes.to}`
        );
      } else if (emailRes.skipped) {
        console.warn(
          `[STOCKX-AUTO] cancel-rebuy email skipped for ${input.shopifyOrderName}: ${emailRes.reason}`
        );
      } else {
        console.warn(
          `[STOCKX-AUTO] cancel-rebuy email failed for ${input.shopifyOrderName}: ${emailRes.error}`
        );
      }
    } else {
      const emailRes = await sendPurchaseConfirmedEmailForMatch(match.id);
      if (emailRes.sent) {
        console.log(
          `[STOCKX-AUTO] confirm email sent for ${input.shopifyOrderName} → ${emailRes.to} (${emailRes.milestoneKey})`
        );
      } else if (emailRes.skipped) {
        console.warn(
          `[STOCKX-AUTO] confirm email skipped for ${input.shopifyOrderName}: ${emailRes.reason}`
        );
      } else {
        console.warn(
          `[STOCKX-AUTO] confirm email failed for ${input.shopifyOrderName}: ${emailRes.error}`
        );
      }
    }
  } catch (e) {
    console.error("[STOCKX-AUTO] post-link email threw (link still ok)", e);
  }

  return {
    ok: true,
    orderMatchId: match.id,
    metafieldsOk,
    enrichOk,
    enrichReason,
    error: null,
  };
}
