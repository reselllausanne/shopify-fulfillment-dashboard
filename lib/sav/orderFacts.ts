import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/refundRelease";
import type { LineStage } from "./rules";

/**
 * Pure reading of the order facts (no database, no network): what was typed in the search box, where a
 * line stands, which lines are a service and not an article.
 */

/** What the person typed → a shop search. An order number (with or without #) or an e-mail address. */
export function toOrderSearch(input: string): string | null {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return `email:${raw.toLowerCase()}`;
  const digits = raw.replace(/^#/, "");
  if (/^[A-Za-z0-9-]{3,20}$/.test(digits)) return `name:#${digits}`;
  return null;
}

export type MatchFacts = {
  shopifyLineItemId: string;
  stockxStatus: string | null;
  matchType: string | null;
  stockxOrderNumber: string | null;
  lastMilestoneKey: string | null;
  stockxLatestEstimatedDelivery: Date | null;
  localStockLotId: string | null;
};

// Values as they exist in the purchase links (checked on a month of real lines, 2026-12-08).
// Served from a stock that is already here (ours, or a partner shop's): nothing is on its way.
const OWN_STOCK_STATUS = new Set(["PHYSICAL_STOCK", "LOCAL_STOCK", "ESSENTIAL_STOCK", "FIXED_PRICE_COST", "MONEY_KICKZ_COST"]);
const OWN_STOCK_TYPES = new Set(["physical_fulfillment", "local_stock", "essentials_in_stock", "fixed_price_cost", "money_kickz_cost"]);
// The pair bought for the customer has reached Switzerland or us.
const ARRIVED_STATUS = new Set(["BUYER_RECEIVED", "DELIVERED", "COMPLETE", "COMPLETED"]);
const ARRIVED_MILESTONES = new Set(["BUYER_RECEIVED", "EXPRESS_DELIVERED_TO_SWISS", "DELIVERED_TO_SWISS_DISTRIBUTOR", "DELIVERED"]);

/** Where one line stands, from the shop's quantities and our purchase link. */
export function lineStage(shop: { currentQuantity: number; unfulfilledQuantity: number }, match: MatchFacts | null): LineStage {
  if (shop.currentQuantity <= 0) return "REMOVED";
  if (shop.unfulfilledQuantity <= 0) return "SHIPPED";
  if (!match) return "NOT_BOUGHT";
  const status = String(match.stockxStatus ?? "").toUpperCase();
  if (OWN_STOCK_STATUS.has(status) || OWN_STOCK_TYPES.has(String(match.matchType ?? "").toLowerCase()) || match.localStockLotId || String(match.stockxOrderNumber ?? "").startsWith("LOCAL-STOCK-")) {
    return "IN_STOCK";
  }
  if (isTerminalStockxBuyStatus(status)) return "SUPPLIER_CANCELLED";
  if (ARRIVED_STATUS.has(status) || ARRIVED_MILESTONES.has(String(match.lastMilestoneKey ?? "").toUpperCase())) return "ARRIVED";
  // Everything else is a purchase under way: created, at the seller, at the checker, on the road to us.
  return "BOUGHT";
}

/** A service sold with the order (parcel protection), not a physical article. */
export function isServiceLine(title: string, match: Pick<MatchFacts, "stockxStatus" | "matchType"> | null): boolean {
  return (
    String(match?.stockxStatus ?? "").toUpperCase() === "PACKAGE_PROTECTION" ||
    String(match?.matchType ?? "").toLowerCase() === "package_protection" ||
    /protection du colis|package protection|versandschutz|shipping protection/i.test(title)
  );
}

const ORDER_NAME = /^#?[A-Za-z0-9-]{3,20}$/;

/** "8101" and "#8101" are the same order. */
export function normalizeOrderName(raw: string): string | null {
  const s = String(raw ?? "").trim();
  if (!ORDER_NAME.test(s)) return null;
  return s.startsWith("#") ? s : `#${s}`;
}
