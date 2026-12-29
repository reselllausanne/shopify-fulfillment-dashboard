import { awbLookupCandidates } from "@/app/lib/stockxInboundHomeRoutes";
import { LEFT_STATES, OPEN_STATES, STATE_RANK, type CodeKind, type StateSource, type UnitObservation, type UnitState } from "./types";

/** Pure rules of the book: no database, no network. */

/** The state a channel reading proposes for a unit. */
export function targetState(o: Pick<UnitObservation, "channelState" | "supply">): { state: UnitState; supplyCancelled: boolean } {
  if (o.channelState === "CANCELLED") return { state: "CANCELLED", supplyCancelled: false };
  if (o.channelState === "CONFIRMED") return { state: "CONFIRMED", supplyCancelled: false };
  if (o.channelState === "LABELLED") return { state: "LABELLED", supplyCancelled: false };
  switch (o.supply.stage) {
    case "IN_STOCK":
      return { state: "IN_STOCK", supplyCancelled: false };
    case "ARRIVED":
      return { state: "ARRIVED", supplyCancelled: false };
    case "IN_TRANSIT":
      return { state: "IN_TRANSIT", supplyCancelled: false };
    case "BOUGHT":
    case "OTHER_SUPPLIER":
      return { state: "BOUGHT", supplyCancelled: false };
    case "CANCELLED":
      return { state: "ORDERED", supplyCancelled: true };
    default:
      return { state: "ORDERED", supplyCancelled: false };
  }
}

export type StateDecision = { state: UnitState; changed: boolean; note: string | null };

/**
 * Whether a channel reading moves the unit. A state set by a scan, a person or the order mailbox (SYSTEM) is
 * never undone by the channel (the channel lags behind what we saw with our eyes or what the supplier wrote);
 * a confirmed shipment is never cancelled by the channel (that is a return, handled by customer service);
 * a channel can reopen a unit it had closed.
 */
export function decideState(current: { state: UnitState; stateSource: StateSource }, proposed: UnitState): StateDecision {
  const keep: StateDecision = { state: current.state, changed: false, note: null };
  if (proposed === current.state) return keep;
  const closed = current.state === "CONFIRMED" || current.state === "DELIVERED" || current.state === "RETURNED";
  if (closed) {
    if (proposed === "CANCELLED") return { ...keep, note: "Annulation reçue après l'expédition : à traiter comme un retour." };
    if (OPEN_STATES.includes(proposed)) return { state: proposed, changed: true, note: "Rouverte par le canal." };
    if (STATE_RANK[proposed] < STATE_RANK[current.state]) return keep;
  }
  if (current.stateSource === "SCAN" || current.stateSource === "OPERATOR" || current.stateSource === "SYSTEM") {
    const forward = STATE_RANK[proposed] > STATE_RANK[current.state];
    if (!forward && proposed !== "CANCELLED") return keep;
  }
  // A cancellation a person decided stands; one the channel made is the channel's to undo.
  if (current.state === "CANCELLED") return current.stateSource === "OPERATOR" ? keep : { state: proposed, changed: true, note: "Rouverte par le canal." };
  if (LEFT_STATES.includes(current.state) && OPEN_STATES.includes(proposed)) return { state: proposed, changed: true, note: "Rouverte par le canal." };
  return { state: proposed, changed: true, note: null };
}

/**
 * The units of a line in the order they left. A channel only counts ("1 of 3 left"); the packing desk knows which one.
 * Taking the first units of the line whatever the desk marked counted one parcel twice: the unit the desk sent, and
 * the first one, still here (Galaxus 219344654, 2026-12-29: 1 sent, 2 shown as gone). `seen`: the units the desk saw
 * leaving, oldest first; without it the first units of the line are taken.
 */
export function leavingOrder(quantity: number, seen: readonly number[] = []): number[] {
  const first = [...new Set(seen)].filter((i) => i >= 0 && i < quantity);
  const known = new Set(first);
  return [...first, ...Array.from({ length: Math.max(0, quantity) }, (_, i) => i).filter((i) => !known.has(i))];
}

/** "#8101", "8101 " and "8101" are the same order. */
export function plainRef(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/^#/, "")
    .replace(/\s+/g, "")
    .toUpperCase();
}

/** Digits without leading zeros: EAN-13, UPC-12 and GTIN-14 of the same article give the same key. */
export function gtinCodeKey(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\s+/g, "");
  if (!/^\d{8,14}$/.test(digits)) return null;
  return digits.replace(/^0+/, "") || null;
}

/** Every written form of a parcel number (a scanner reads a longer code than the carrier stores). */
export function trackingKeys(value: unknown): string[] {
  return awbLookupCandidates(String(value ?? ""));
}

export type CodeEntry = { code: string; kind: CodeKind };

/** The codes that must find a unit. */
export function codesFor(u: { orderRef: string; channelOrderId?: string | null; supplierRef: string | null; tracking: string | null; outTracking: string | null; gtin: string | null }): CodeEntry[] {
  const out = new Map<string, CodeEntry>();
  const add = (code: string | null | undefined, kind: CodeKind) => {
    const c = String(code ?? "").trim();
    if (c.length >= 3 && !out.has(`${kind}:${c}`)) out.set(`${kind}:${c}`, { code: c, kind });
  };
  add(plainRef(u.orderRef), "ORDER");
  if (u.channelOrderId) add(plainRef(u.channelOrderId), "ORDER");
  if (u.supplierRef) add(plainRef(u.supplierRef), "SUPPLIER");
  for (const k of trackingKeys(u.tracking)) add(k, "TRACKING");
  for (const k of trackingKeys(u.outTracking)) add(k, "OUT_TRACKING");
  add(gtinCodeKey(u.gtin), "GTIN");
  return [...out.values()];
}

/** What a scanned or typed code may be, in the forms the registry stores. */
export function lookupCodes(raw: string): string[] {
  const out = new Set<string>();
  const ref = plainRef(raw);
  if (ref.length >= 3) out.add(ref);
  for (const k of trackingKeys(raw)) out.add(k);
  const g = gtinCodeKey(raw);
  if (g) out.add(g);
  return [...out];
}

/**
 * A StockX order number as a person types it ("03-h9w5kxz25d " → "03-H9W5KXZ25D"), or null when it is not one.
 * Same shape as the manual-entry screens accept: two digits, a hyphen, letters and digits. Our own placeholders
 * (MANUAL-…, LOCAL-STOCK-…) are not purchases.
 */
export function stockxOrderNumberOf(raw: unknown): string | null {
  const value = String(raw ?? "").trim().toUpperCase();
  return /^\d{2}-[A-Z0-9]{4,20}$/.test(value) ? value : null;
}

/**
 * A unit whose purchase link a person corrected carries `RELINK:<what the channel said then>` in its supplySource
 * (`RELINK:?` until the channel has been read once after the correction). The correction stands while the channel
 * repeats that, or says nothing; a channel that names the same purchase, or a new one, leads again.
 */
export const RELINK_PREFIX = "RELINK:";
export const RELINK_UNREAD = "?";
export function relinkMark(supplySource: string | null | undefined): string | null {
  const s = String(supplySource ?? "");
  if (!s.startsWith(RELINK_PREFIX)) return null;
  const rest = s.slice(RELINK_PREFIX.length);
  return rest === RELINK_UNREAD ? RELINK_UNREAD : plainRef(rest);
}

/** Pure: a purchase the channel cannot know of (typed by a person, read in the mailbox, made on GOAT): it never erases it. */
export const isOutsideSupply = (supplySource: string | null | undefined): boolean => supplySource === "OPERATOR" || supplySource === "MAIL" || supplySource === "GOAT";

/** Pure: what a channel reading does to a corrected link. `keep`: the unit's own purchase stands; `source`: the new supplySource when it changes. */
export function relinkDecision(supplySource: string | null | undefined, ownRef: string | null | undefined, channelRef: string | null | undefined): { keep: boolean; source?: string | null } {
  const mark = relinkMark(supplySource);
  if (mark === null) return { keep: false };
  const said = plainRef(channelRef);
  if (said && said === plainRef(ownRef)) return { keep: false, source: null };
  if (mark === RELINK_UNREAD) return { keep: true, source: `${RELINK_PREFIX}${said}` };
  if (said === mark || said === "") return { keep: true };
  return { keep: false, source: null };
}
