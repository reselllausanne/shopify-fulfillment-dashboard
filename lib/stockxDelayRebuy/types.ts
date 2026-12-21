import type { PrecheckResult } from "@/lib/stockxAutoCheckout/precheckAvailability";
import type { StockxDesiredLane } from "@/lib/stockxAutoCheckout/types";

/** Why we email the customer about a delay / rebuy. */
export type DelayNarrativeKind =
  /** ETA passed, buy still open. Seller has not shipped yet. */
  | "SUPPLIER_CHANGE_DELAY"
  /** Supplier buy cancelled or refunded. Customer not refunded yet. */
  | "ORDER_CANCELED"
  /** New buy linked after a cancel — tell the client the item was replaced. */
  | "CANCEL_REBUY_LEGIT"
  /** Cancelled and NOT rebuyable (OOS / margin) — ops only for now. */
  | "CANCEL_NO_REBUY"
  /** No seller found for the cancelled pair: the line was refunded (lib/unbuyableRefund). */
  | "CANCEL_REFUNDED"
  /** The first seller did not ship; the supplier moved the order to a new seller, with a new date. Not a cancel. */
  | "SELLER_REPLACED";

export type DelayRebuyCase = {
  orderMatchId: string;
  shopifyOrderName: string;
  shopifyLineItemId: string;
  shopifyOrderId: string;
  productTitle: string;
  sku: string | null;
  sizeEU: string | null;
  saleChf: number;
  imageUrl: string | null;
  customerFirstName: string | null;
  customerEmail: string | null;
  trackingToken: string | null;
  stockxOrderNumber: string | null;
  stockxStatus: string | null;
  checkoutType: string | null;
  /** Lane we would use for rebuy (from original or forced). */
  rebuyLane: StockxDesiredLane;
  etaStart: Date | null;
  etaEnd: Date | null;
  daysPastEta: number | null;
  /** KickDB / SupplierVariant precheck (DB-only, SSE-fed). */
  precheck: PrecheckResult;
  slug: string | null;
  sizeUS: string | null;
  /** Hard StockX /buy/?size= deep link. */
  stockxCheckoutUrl: string | null;
  /** PDP ?size= fallback. */
  stockxPdpUrl: string | null;
  /** New ETA window if we rebuy now on rebuyLane. */
  rebuyEtaStart: Date;
  rebuyEtaEnd: Date;
  /**
   * ETA shown to the customer:
   * - delay: StockX latest end if still in the future, else rebuy window
   * - cancel-rebuy: always rebuy window
   */
  announceEtaStart: Date;
  announceEtaEnd: Date;
};
