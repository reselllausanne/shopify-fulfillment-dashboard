/**
 * Refunds and cancellations → Google Ads, on the PRODUCTION purchase action.
 *
 * This is the one place allowed to touch a production conversion action, and only to take value
 * away: a cancelled or fully refunded order is retracted, a partly refunded order is restated to
 * what the customer really paid. It never creates a conversion and never raises a value.
 *
 * Approved by the owner on 2026-12-26 ("envoyer les remboursements sur Google", no test mode).
 * Kill switch on the server: TRACKING_GOOGLE_ADS_REFUND_ADJUSTMENTS_DISABLED=1.
 *
 * Facts checked on 2026-12-26:
 * - the site tag sends the numeric Shopify order id as order id (8 of 8 real orders found by
 *   Google with that id, none with the order name, checkout token or confirmation number);
 * - Google only adjusts a conversion that is at least 24 hours and at most 54 days old;
 * Checked on 2026-12-28 in Google's reports:
 * - an adjustment sent several times is accepted each time but applied once, because it keeps the
 *   same date: a daily re-run is safe;
 * - to replace a value already sent, the new one needs a later date (`supersede`), otherwise Google
 *   ignores it;
 * - an order edited after the sale (exchange, item added) has a Shopify total that was never paid:
 *   only the total at purchase and the money received may be used.
 */
import type { ConversionAdjustmentBody } from "@/adsanalytics/google/conversionAdjustments";
import { adsDateTime } from "./googleAdsSecondary";
import type { Env } from "../guards";

/** "Google Shopping App Purchase": the only purchase action used for bidding. */
export const REFUND_ADJUSTMENT_ACTION_ID = "6622228228";
export const REFUND_ADJUSTMENTS_APPROVED_AT = "2026-12-26";

export const MIN_CONVERSION_AGE_HOURS = 24;
export const MAX_CONVERSION_AGE_DAYS = 54;
/** Under this amount left to pay or refunded, rounding noise: treated as nothing. */
const NEGLIGIBLE_CHF = 1;

export function refundAdjustmentsGate(env: Env = process.env): { open: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (String(env.TRACKING_GOOGLE_ADS_REFUND_ADJUSTMENTS_DISABLED ?? "").trim() === "1") {
    reasons.push("TRACKING_GOOGLE_ADS_REFUND_ADJUSTMENTS_DISABLED=1");
  }
  return { open: reasons.length === 0, reasons };
}

export type RefundOrder = {
  /** Numeric Shopify order id. */
  orderId: string;
  createdAt: Date;
  cancelledAt: Date | null;
  /** Order total at purchase, before any later edit: the value Google recorded. Shop currency. */
  originalTotal: number;
  /** Money received so far, before refunds, shop currency. */
  received: number;
  /** Total refunded so far, shop currency. */
  refunded: number;
  lastRefundAt: Date | null;
  currency: string;
  test: boolean;
};

export type RefundSkipReason =
  | "test_order"
  | "zero_value"
  | "nothing_refunded"
  | "nothing_lost"
  | "too_recent"
  | "too_old"
  | "no_refund_date";

export type RefundDecision =
  | { kind: "skip"; reason: RefundSkipReason }
  | { kind: "adjust"; body: ConversionAdjustmentBody; removedValue: number };

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Decide what, if anything, to tell Google about one order. Pure: no network, no clock but `now`.
 * `supersede` dates the adjustment `now` instead of the refund, to replace a wrong value sent before.
 */
export function decideRefundAdjustment(
  order: RefundOrder,
  customerId: string,
  now: Date = new Date(),
  options: { supersede?: boolean } = {},
): RefundDecision {
  if (!/^\d+$/.test(order.orderId)) throw new Error(`order id must be the numeric Shopify id, got "${order.orderId}"`);
  if (order.test) return { kind: "skip", reason: "test_order" };
  if (!(order.originalTotal > 0)) return { kind: "skip", reason: "zero_value" };

  const cancelled = order.cancelledAt !== null;
  const refunded = Math.max(0, order.refunded);
  if (!cancelled && refunded < NEGLIGIBLE_CHF) return { kind: "skip", reason: "nothing_refunded" };

  const ageMs = now.getTime() - order.createdAt.getTime();
  if (ageMs < MIN_CONVERSION_AGE_HOURS * 3_600_000) return { kind: "skip", reason: "too_recent" };
  if (ageMs > MAX_CONVERSION_AGE_DAYS * 86_400_000) return { kind: "skip", reason: "too_old" };

  const conversionAction = `customers/${customerId}/conversionActions/${REFUND_ADJUSTMENT_ACTION_ID}`;
  // The adjustment must come after the sale itself.
  const notBefore = new Date(order.createdAt.getTime() + 60_000);
  const at = (d: Date) =>
    adsDateTime(options.supersede ? now : d.getTime() < notBefore.getTime() ? notBefore : d);

  // What the customer really paid, all refunds deducted (store credit included).
  const kept = round2(order.received - refunded);
  if (cancelled || kept < NEGLIGIBLE_CHF) {
    const when = order.cancelledAt ?? order.lastRefundAt;
    if (!when) return { kind: "skip", reason: "no_refund_date" };
    return {
      kind: "adjust",
      removedValue: round2(order.originalTotal),
      body: { conversionAction, adjustmentType: "RETRACTION", orderId: order.orderId, adjustmentDateTime: at(when) },
    };
  }

  // An exchange paid extra can leave as much as the sale brought in: nothing to take away, never raise.
  const removedValue = round2(order.originalTotal - kept);
  if (removedValue < NEGLIGIBLE_CHF) return { kind: "skip", reason: "nothing_lost" };

  // The refund's own date makes the adjustment repeatable: Google ignores a second one with the same date.
  if (!order.lastRefundAt) return { kind: "skip", reason: "no_refund_date" };
  return {
    kind: "adjust",
    removedValue,
    body: {
      conversionAction,
      adjustmentType: "RESTATEMENT",
      orderId: order.orderId,
      adjustmentDateTime: at(order.lastRefundAt),
      restatementValue: { adjustedValue: kept, currencyCode: order.currency },
    },
  };
}

export type AdjustmentOutcome = "accepted" | "not_from_ads" | "already_sent" | "too_recent" | "too_old" | "error";

/** What a Google answer means for us. `null` code = accepted. */
export function classifyAdjustmentResult(code: string | null): AdjustmentOutcome {
  if (code === null) return "accepted";
  switch (code) {
    // Google holds no conversion for this order: the sale did not come from an ad, or the buyer refused tracking.
    case "CONVERSION_NOT_FOUND":
      return "not_from_ads";
    case "CONVERSION_ALREADY_RETRACTED":
    case "RESTATEMENT_ALREADY_EXISTS":
    case "MORE_RECENT_RESTATEMENT_FOUND":
      return "already_sent";
    case "TOO_RECENT_CONVERSION":
      return "too_recent";
    case "CONVERSION_EXPIRED":
      return "too_old";
    default:
      return "error";
  }
}
