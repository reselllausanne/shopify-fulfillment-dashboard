import type { ShippingRow, ShippingScan } from "@/lib/warehouse/shipping";
import { isPicked } from "../prelevement/pick";

/**
 * Packing: which parcel a scanned pair goes into, and when a parcel is whole.
 * Pure: the page asks the server what a code names, this file chooses the unit and groups the parcels.
 *
 * Two kinds of parcel, as on the scan screen:
 *   ORDER  one customer order (Shopify, Galaxus direct, Decathlon): its pairs, one label
 *   BOX    one carton per Galaxus warehouse (Wohlen, Bülach…): pairs of many orders, closed by hand
 */

export const BOX_CHANNEL = "GALAXUS_WAREHOUSE";

/** What the carton routes need to know about one pair (the words of /api/scan-awb/packing-session). */
export type BoxUnit = {
  orderDbId: string;
  orderId: string;
  lineId: string;
  unitIndex: number;
  supplierPid: string;
  gtin: string | null;
  deliveryNote: boolean;
  scanCode: string;
};

export type PackEntry = {
  /** The unit: channel:line:index, as the shipping board names it. */
  key: string;
  parcel: string;
  parcelLabel: string;
  at: string;
  /** The row as it was when scanned: what the screen shows and what the channel route is given. */
  row: ShippingRow;
  /** The shelf pair in hand, when its own label was scanned: it is reserved for the line as it enters the parcel. */
  unitId: string | null;
  box: BoxUnit | null;
};

export type Parcel = {
  key: string;
  kind: "ORDER" | "BOX";
  label: string;
  channelLabel: string;
  entries: PackEntry[];
  /** Pairs the order still has to send (ORDER); the pairs in the carton (BOX). */
  expected: number;
  complete: boolean;
};

export const orderParcelKey = (r: Pick<ShippingRow, "channel" | "orderKey" | "orderRef">): string => `${r.channel}:${r.orderKey ?? r.orderRef}`;
export const boxParcelKey = (boxKey: string): string => `box:${boxKey}`;

/** The pair is in the building: taken from its shelf, or arrived for this order. */
export const isHere = (r: ShippingRow): boolean => isPicked(r) || r.step === "ARRIVED";

export type Choice = { ok: true; row: ShippingRow; unitId: string | null } | { ok: false; tone: "warn" | "error"; message: string };

const no = (message: string, tone: "warn" | "error" = "warn"): Choice => ({ ok: false, tone, message });

/** A product barcode names a model, not a pair: the unit whose pair is surely here comes first. */
const productRank = (r: ShippingRow): number => (isPicked(r) ? 0 : r.step === "ARRIVED" ? 1 : r.step === "ON_THE_WAY" ? 2 : r.step === "OTHER_STOCK" ? 3 : 4);

/**
 * The unit a scan puts in a parcel. `taken`: units already in an open parcel on this desk.
 * A shelf pair never leaves on a product barcode alone: its own label says which pair it is.
 */
export function chooseRow(scan: ShippingScan, taken: ReadonlySet<string>): Choice {
  const free = scan.rows.filter((r) => !taken.has(r.key));
  const allTaken = scan.rows.length > 0 && free.length === 0;
  switch (scan.kind) {
    case "NOTHING":
      return no(scan.message);
    case "ORDER":
      return no("Scanner la paire.");
    case "PAIR": {
      const pair = scan.pair;
      if (!pair) return no("Étiquette inconnue dans le stock.", "error");
      const mine = (r: ShippingRow) => r.pair?.unitId === pair.unitId && Boolean(r.pair.allocationId);
      const held = free.find(mine);
      if (held) return { ok: true, row: held, unitId: pair.unitId };
      if (scan.rows.some(mine)) return no("Cette paire est déjà dans un colis.");
      if (pair.blockers.length) return no(`Cette paire ne peut pas partir : ${pair.blockers.join(", ")}.`, "error");
      // A free shelf pair serves a unit nothing was bought for; an order whose own pair is coming keeps it.
      const row = free.find((r) => (r.step === "PICK" || r.step === "TO_BUY" || r.step === "SUPPLIER_CANCELLED") && !r.pair?.allocationId);
      return row ? { ok: true, row, unitId: pair.unitId } : no(allTaken ? "Cette paire est déjà dans un colis." : "Aucune commande n'attend cette paire.");
    }
    case "PARCEL":
      return free.length ? { ok: true, row: free[0], unitId: null } : no("Ce colis est déjà emballé.");
    case "PRODUCT": {
      const usable = free.filter((r) => r.step !== "PICK" || isPicked(r));
      if (usable.length) return { ok: true, row: [...usable].sort((a, b) => productRank(a) - productRank(b))[0], unitId: null };
      if (free.length) return no("Paire de rayon : scanner son étiquette.");
      return no("Toutes les paires de ce modèle sont déjà dans un colis.");
    }
    default:
      return no("Code non reconnu.");
  }
}

/** The open parcels of the desk, in the order their first pair was scanned. */
export function parcelsOf(entries: PackEntry[], rows: ShippingRow[]): Parcel[] {
  const parcels = new Map<string, Parcel>();
  for (const e of entries) {
    const p = parcels.get(e.parcel) ?? { key: e.parcel, kind: e.box ? "BOX" : "ORDER", label: e.parcelLabel, channelLabel: e.row.channelLabel, entries: [], expected: 0, complete: false };
    p.entries.push(e);
    parcels.set(e.parcel, p);
  }
  for (const p of parcels.values()) {
    if (p.kind === "BOX") {
      p.expected = p.entries.length;
      continue;
    }
    const inside = new Set(p.entries.map((e) => e.key));
    const open = rows.filter((r) => r.channel !== BOX_CHANNEL && orderParcelKey(r) === p.key);
    const missing = open.filter((r) => !inside.has(r.key)).length;
    p.expected = p.entries.length + missing;
    p.complete = missing === 0;
  }
  return [...parcels.values()];
}

/** Units per order line, the way every channel route takes a selection. */
export function selectionOf(rows: Pick<ShippingRow, "lineRef">[]): { lineId: string; quantity: number }[] {
  const byLine = new Map<string, number>();
  for (const r of rows) byLine.set(r.lineRef, (byLine.get(r.lineRef) ?? 0) + 1);
  return [...byLine.entries()].map(([lineId, quantity]) => ({ lineId, quantity }));
}

/** Why the carton route refused a pair, in the operator's words (the route answers in English). */
export function boxRejectWords(reason: string): string {
  const r = String(reason ?? "");
  if (/already in the packing box/i.test(r)) return "Ce colis est déjà dans le carton.";
  if (/already packed or has no remaining/i.test(r)) return "Cette paire est déjà emballée.";
  if (/already packed \/ assigned/i.test(r)) return "Toutes les paires de ce modèle sont déjà dans un carton.";
  if (/another Galaxus order/i.test(r)) return "Ce colis appartient à une autre commande Galaxus.";
  if (/direct-delivery/i.test(r)) return "Commande en livraison directe : pas de carton.";
  if (/No pending warehouse pair/i.test(r)) return "Aucune paire Galaxus entrepôt n'attend ce code.";
  if (/not a recognizable|Missing scan code/i.test(r)) return "Code non reconnu.";
  return r || "Paire refusée.";
}
