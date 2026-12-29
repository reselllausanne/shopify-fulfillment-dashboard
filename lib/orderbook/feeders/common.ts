import { lineStage } from "@/lib/sav/orderFacts";
import { scrapedShopOf } from "../shopSale";
import { NO_SUPPLY, type Supply } from "../types";

/** What every feeder shares: reading a purchase link, naming another supplier, small helpers. */

export const text = (v: unknown): string | null => String(v ?? "").trim() || null;
export const gtinOf = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return /^\d{8,14}$/.test(s) ? s : null;
};
export const repeat = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: Math.max(0, Math.min(99, n)) }, (_, i) => make(i));

/** Older orders are not "to ship" any more: they are cases to close, handled by customer service. */
export const WINDOW_DAYS = 60;
const DAY = 86_400_000;
export const windowStart = (now: number) => new Date(now - WINDOW_DAYS * DAY);

export type PurchaseLink = {
  stockxStatus: string | null;
  matchType: string | null;
  stockxOrderNumber: string | null;
  tracking: string | null;
  eta: Date | null;
  purchasedAt?: Date | null;
  lastMilestoneKey?: string | null;
  localStockLotId?: string | null;
};

/** One purchase link → where the pair of that unit stands. The same reading as the customer service file. */
export function supplyFromLink(link: PurchaseLink | null | undefined): Supply {
  if (!link) return NO_SUPPLY;
  const manual = /^MANUAL-/i.test(String(link.stockxOrderNumber ?? "")) || String(link.stockxStatus ?? "").toUpperCase() === "MANUAL";
  const stage = manual
    ? "IN_STOCK"
    : lineStage(
        { currentQuantity: 1, unfulfilledQuantity: 1 },
        {
          shopifyLineItemId: "",
          stockxStatus: link.stockxStatus,
          matchType: link.matchType,
          stockxOrderNumber: link.stockxOrderNumber,
          lastMilestoneKey: link.lastMilestoneKey ?? null,
          stockxLatestEstimatedDelivery: link.eta,
          localStockLotId: link.localStockLotId ?? null,
        }
      );
  if (stage === "REMOVED" || stage === "SHIPPED" || stage === "NOT_BOUGHT") return NO_SUPPLY;
  if (stage === "IN_STOCK") return { ...NO_SUPPLY, stage: "IN_STOCK" };
  const tracking = text(link.tracking);
  return {
    stage: stage === "SUPPLIER_CANCELLED" ? "CANCELLED" : stage === "ARRIVED" ? "ARRIVED" : tracking ? "IN_TRANSIT" : "BOUGHT",
    // A purchase made on GOAT keeps the same record, its number says so (lib/goat/link.ts).
    supplierName: /^GOAT-/i.test(String(link.stockxOrderNumber ?? "")) ? "GOAT" : "STOCKX",
    supplierRef: text(link.stockxOrderNumber),
    tracking,
    eta: stage === "BOUGHT" ? (link.eta ?? null) : null,
    purchasedAt: link.purchasedAt ?? null,
  };
}

/** A purchase made outside StockX (another supplier's order). */
export function supplyFromOutside(buy: { supplierName: string | null; supplierOrderNumber: string | null; trackingNumber: string | null; etaMax: Date | null; createdAt?: Date | null }): Supply {
  const tracking = text(buy.trackingNumber);
  return { stage: tracking ? "IN_TRANSIT" : "BOUGHT", supplierName: text(buy.supplierName)?.toUpperCase() ?? "EXTERNE", supplierRef: text(buy.supplierOrderNumber), tracking, eta: buy.etaMax ?? null, purchasedAt: buy.createdAt ?? null };
}

/** A marketplace line not sourced from StockX names its supplier in the first part of its offer key. */
export function otherSupplier(line: { providerKey: string | null; supplierPid: string | null; supplierVariantId: string | null }): string | null {
  const keys = [line.providerKey, line.supplierPid, line.supplierVariantId].map((k) => String(k ?? "").trim()).filter(Boolean);
  if (!keys.length || keys.some((k) => /^stx_/i.test(k))) return null;
  // Our own warehouse row (WHS_ / whs:): the pair is on our shelf, nobody else sends it.
  if (keys.some((k) => /^whs[_:]/i.test(k))) return null;
  // « Fournisseur test » (THE_ / the:): the pair stands at a supplier who sends nothing by itself. We order it, so the
  // line must show in « À acheter » until a purchase is linked.
  if (keys.some((k) => /^the[_:]/i.test(k))) return null;
  // Same for a shop we read each night (Companys, Tally Weijl): we order it there ourselves.
  if (keys.some((k) => scrapedShopOf(k))) return null;
  const prefix = /^([A-Za-z]{2,6})_/.exec(keys[0])?.[1];
  return prefix ? prefix.toUpperCase() : null;
}

export type FeederResult = { observations: import("../types").UnitObservation[]; warnings: string[] };
