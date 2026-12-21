import type { LineTarget } from "@/app/lib/scanEngine/plan";
import type { ShippingRow } from "@/lib/warehouse/shipping";
import { isPicked, locationLabel } from "../prelevement/pick";
import { BOX_CHANNEL, isShelfPair, orderParcelKey, SHELF_PAIR_NEEDS_LABEL } from "./pack";

/**
 * The packing desk on top of the /scan engine (pure): which unit of the order book a /scan answer names, and
 * where the other pairs of the same order are (on a shelf, here, on the way…), so a multi-pair order is never
 * sent in two parcels when its other pair is already in the building.
 */

/** Ids compare by their own digits (Shopify gids "gid://shopify/LineItem/123" and "123" are the same line). */
export const sameId = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const x = String(a ?? "").trim();
  const y = String(b ?? "").trim();
  if (!x || !y) return false;
  if (x === y) return true;
  const dx = /(\d+)$/.exec(x)?.[1];
  const dy = /(\d+)$/.exec(y)?.[1];
  return Boolean(dx && dy && dx === dy && (/^gid:/.test(x) || /^gid:/.test(y) || /^\d+$/.test(x) || /^\d+$/.test(y)));
};

/** A product barcode (EAN/UPC/GTIN-14), not a carrier number. */
export const isGtinCode = (code: string): boolean => /^\d{8}$|^\d{12,14}$/.test(String(code ?? "").replace(/\s+/g, ""));

/** Carrier numbers as written on a parcel and as stored (labels often print a longer code around the number). */
const plain = (v: string | null | undefined) => String(v ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
export const sameTracking = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const x = plain(a);
  const y = plain(b);
  if (x.length < 8 || y.length < 8) return false;
  return x === y || x.endsWith(y) || y.endsWith(x) || x.includes(y) || y.includes(x);
};

export type TargetChoice = { ok: true; row: ShippingRow } | { ok: false; reason: "NOT_ON_BOARD" | "ALL_TAKEN" | "SHELF"; message: string };

/** One step per row: the pair surely here first, then the pair on its way. */
const rank = (r: ShippingRow): number => (r.step === "ARRIVED" ? 0 : r.step === "ON_THE_WAY" ? 1 : r.step === "OTHER_STOCK" ? 2 : 3);

/**
 * The unit of the order book a /scan answer names (its line): a free unit of that line, the one whose inbound parcel
 * is the scanned code first. A unit served by a pair of our shelves is never taken this way (exact pair: only that
 * pair's own label takes it). NOT_ON_BOARD: the board does not know the line (yet): the caller ships as /scan does.
 */
export function rowForTarget(rows: ShippingRow[], target: LineTarget, taken: ReadonlySet<string>, code: string): TargetChoice {
  const line = rows.filter((r) => r.channel === target.channel && sameId(r.lineRef, target.lineRef));
  if (!line.length) return { ok: false, reason: "NOT_ON_BOARD", message: "Commande pas encore dans la liste." };
  const free = line.filter((r) => !taken.has(r.key));
  if (!free.length) return { ok: false, reason: "ALL_TAKEN", message: "Cette paire est déjà dans un colis." };
  const usable = free.filter((r) => !isShelfPair(r));
  if (!usable.length) return { ok: false, reason: "SHELF", message: SHELF_PAIR_NEEDS_LABEL };
  const same = usable.find((r) => sameTracking(r.tracking, code));
  return { ok: true, row: same ?? [...usable].sort((a, b) => rank(a) - rank(b))[0] };
}

export type SiblingState = "PICKED" | "SHELF" | "ARRIVED" | "SAME_PARCEL" | "ON_THE_WAY" | "IN_PARCEL" | "TO_BUY" | "CANCELLED" | "OTHER";

export type Sibling = {
  row: ShippingRow;
  state: SiblingState;
  /** The pair is in the building (or in the same inbound parcel): it goes with this one. */
  here: boolean;
  /** In the operator's words. */
  words: string;
};

const day = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

/**
 * The other open pairs of the order a parcel belongs to, and where each one is. `inParcel`: units already in this
 * parcel; `elsewhere`: units in another open parcel or carton; `scanned`: the carrier numbers scanned for this parcel.
 * No buyer words here (no late alerts, no purchase actions): only where the pair is, for the person at the table.
 */
export function siblingsOf(parcelKey: string, rows: ShippingRow[], inParcel: ReadonlySet<string>, elsewhere: ReadonlySet<string> = new Set(), scanned: string[] = []): Sibling[] {
  const others = rows.filter((r) => r.channel !== BOX_CHANNEL && orderParcelKey(r) === parcelKey && !inParcel.has(r.key));
  return others.map((row): Sibling => {
    if (elsewhere.has(row.key)) return { row, state: "IN_PARCEL", here: true, words: "Déjà dans un autre colis ouvert." };
    if (isPicked(row) && row.pair) return { row, state: "PICKED", here: true, words: "Prélevée : à prendre avec (scanner son étiquette)." };
    if (row.step === "PICK" && row.pair) return { row, state: "SHELF", here: true, words: `Dans l'entrepôt, à prendre avec : ${locationLabel(row.pair)} (scanner son étiquette).` };
    if (row.tracking && scanned.some((c) => sameTracking(c, row.tracking))) return { row, state: "SAME_PARCEL", here: true, words: "Dans le même colis entrant : à prendre avec." };
    if (row.step === "ARRIVED") return { row, state: "ARRIVED", here: true, words: `Arrivée${row.tracking ? ` (${row.tracking})` : ""} : à prendre avec.` };
    if (row.step === "ON_THE_WAY") return { row, state: "ON_THE_WAY", here: false, words: `En route${row.tracking ? ` · suivi ${row.tracking}` : ""}${row.eta ? ` · livraison prévue ${day(row.eta)}` : ""}.` };
    if (row.step === "TO_BUY") return { row, state: "TO_BUY", here: false, words: "Pas encore là." };
    if (row.step === "SUPPLIER_CANCELLED") return { row, state: "CANCELLED", here: false, words: "Pas encore là (achat annulé)." };
    return { row, state: "OTHER", here: false, words: row.note ?? "Autre source." };
  });
}

const digits = (v: string | null | undefined) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");

/**
 * A product barcode or a carrier number scanned while the « quelles paires dans ce colis » window is open: the other
 * pair of the order it names. A pair that arrived (or came in the same inbound parcel) is taken by its barcode or its
 * parcel number; a shelf pair only by its own label (handled by the caller), never by a barcode that merely matches.
 */
export function siblingForCode(code: string, siblings: Sibling[]): { ok: true; sibling: Sibling } | { ok: false; message: string } {
  const takes = (s: Sibling) => s.state === "ARRIVED" || s.state === "SAME_PARCEL";
  const gtin = isGtinCode(code) ? digits(code) : "";
  const named = siblings.filter((s) => (gtin ? digits(s.row.gtin) === gtin : sameTracking(code, s.row.tracking)));
  const free = named.find(takes);
  if (free) return { ok: true, sibling: free };
  if (named.some((s) => s.state === "PICKED" || s.state === "SHELF")) return { ok: false, message: SHELF_PAIR_NEEDS_LABEL };
  if (named.length) return { ok: false, message: "Cette paire de la commande n'est pas encore là." };
  return { ok: false, message: "Ce code n'est pas une autre paire de cette commande." };
}

/** What to tell the person when a parcel is not whole: the pairs to take with it, or why it can leave alone. */
export function siblingAdvice(siblings: Sibling[]): { tone: "ok" | "warn"; text: string } | null {
  if (!siblings.length) return null;
  const here = siblings.filter((s) => s.here && s.state !== "IN_PARCEL");
  if (here.length) return { tone: "warn", text: `${here.length} autre${here.length > 1 ? "s" : ""} paire${here.length > 1 ? "s" : ""} de cette commande ${here.length > 1 ? "sont" : "est"} déjà ici : à mettre dans ce colis.` };
  return { tone: "ok", text: `${siblings.length} autre${siblings.length > 1 ? "s" : ""} paire${siblings.length > 1 ? "s" : ""} pas encore là : envoi partiel possible.` };
}
