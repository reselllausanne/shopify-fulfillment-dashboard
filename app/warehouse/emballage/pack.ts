import { boxLane, stripTransient, type CartonTransient, type Lane } from "@/lib/packing/lanes";
import { findDuplicate } from "@/lib/packing/session";
import { PACKING_SESSION_STORAGE_KEY, type PackingSessionEntry } from "@/lib/packing/types";
import type { ShippingPair, ShippingRow, ShippingScan } from "@/lib/warehouse/shipping";
import { isPicked, locationLabel } from "../prelevement/pick";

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
  /** The code the pair was scanned with (carrier number, product barcode or our label): the channel route is given it. */
  scanCode?: string | null;
  via?: "AWB" | "GTIN" | "LABEL" | "MANUAL" | null;
  /** The pair is in the carton or parcel of ANOTHER station (shown, not this desk's to close). */
  station?: { id: string; label: string } | null;
};

export type Parcel = {
  key: string;
  kind: "ORDER" | "BOX";
  /** Set when the carton belongs to another station: it is shown, and only that station closes it. */
  foreign: { id: string; label: string } | null;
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

/** The unit is served by a pair of the shelves (reserved, picked or merely proposed). */
export const isShelfPair = (r: Pick<ShippingRow, "step" | "pair">): boolean => r.step === "PICK" && r.pair !== null;

/**
 * A piece kept with identical ones in a stock box: the box has a label, the piece has none. The box label or the
 * product's own barcode names it (2026-12-30, #8369: neither passed).
 */
export const isBoxPiece = (r: Pick<ShippingRow, "step" | "pair">): boolean => isShelfPair(r) && Boolean(r.pair?.caseCode);

/** A product barcode names a model, not a pair: the unit whose pair is surely here comes first. */
const productRank = (r: ShippingRow): number => (r.step === "ARRIVED" ? 0 : isBoxPiece(r) ? 1 : r.step === "ON_THE_WAY" ? 2 : r.step === "OTHER_STOCK" ? 3 : 4);

export const sameGtin = (a: string | null, b: string | null): boolean => Boolean(a && b) && String(a).replace(/^0+/, "") === String(b).replace(/^0+/, "");
export const sameLine = (a: Pick<ShippingRow, "channel" | "lineRef">, b: Pick<ShippingRow, "channel" | "lineRef">): boolean => a.channel === b.channel && a.lineRef === b.lineRef;

/**
 * The pieces of one order line are interchangeable, and the board deals the reserved pairs to them by their state: the
 * pair lying in a parcel as piece 1 could be listed as piece 2, and the OTHER pair was then refused as « déjà dans un
 * colis » (2026-12-30, two identical boxes of 219459306). What is in the parcels decides: each piece shows the pair
 * that was put in for it, and the pair it was listed with goes to the piece that pair had.
 * `packed`: unit key -> the pair in its parcel or carton.
 */
export function withPackedPairs(rows: ShippingRow[], packed: ReadonlyMap<string, string>): ShippingRow[] {
  if (!packed.size) return rows;
  let out = rows;
  for (const [key, unitId] of packed) {
    const at = out.findIndex((r) => r.key === key);
    if (at < 0 || out[at].pair?.unitId === unitId) continue;
    const from = out.findIndex((r) => r.pair?.unitId === unitId && sameLine(r, out[at]));
    if (from < 0) continue;
    if (out === rows) out = [...rows];
    const place = (r: ShippingRow) => ({ key: r.key, unitNo: r.unitNo, bookState: r.bookState });
    const [a, b] = [out[at], out[from]];
    out[at] = { ...b, ...place(a) };
    out[from] = { ...a, ...place(b) };
  }
  return out;
}

/**
 * A-Post by default (owner, 2026-12-28, after the holidays): an order sold as express, or a pair that was in our own
 * stock. Everything else leaves in B-Post. The person can still tick or untick « Express A-Post » on the order.
 */
export const leavesInAPost = (r: Pick<ShippingRow, "channel" | "express" | "step" | "pair">, unitId: string | null = null): boolean =>
  r.channel === "SHOPIFY" && (r.express || Boolean(unitId) || isShelfPair(r));

export const SHELF_PAIR_NEEDS_LABEL = "Paire de rayon : scanner son étiquette.";

/**
 * A shelf pair leaves for the line it was chosen for, or in place of an IDENTICAL pair (same article, same owner, same
 * price: the owner's rule of 2026-12-18, "any of the 21 identical pieces"). The server swaps the reservation and
 * refuses a pair that is not identical, so a depositor is never paid on another pair than the one that left.
 */
export const wrongPairMessage = (expected: ShippingPair | null): string => (expected ? `Pas la bonne paire. Paire attendue : ${locationLabel(expected)}.` : "Pas la bonne paire : cette commande n'attend pas cette paire.");

/**
 * The carton route picks the order line by itself (oldest first, by the barcode of the pair in hand). Once a shelf
 * pair's label was scanned, that line takes it when it is served by a shelf pair: the very pair, or an identical one
 * the reservation swaps in (same article, owner and price: the server decides, and refuses any other).
 */
export function routeLineTakesPair(row: ShippingRow | undefined, unitId: string | null): { ok: true } | { ok: false; message: string } {
  if (!unitId) return { ok: true };
  if (!row) return { ok: false, message: "Commande inconnue du tableau : réessayer dans un instant." };
  if (row.pair?.unitId === unitId || isShelfPair(row)) return { ok: true };
  return { ok: false, message: wrongPairMessage(null) };
}

/**
 * A pair of the shelves is accepted only by its own label, never by a product barcode (EAN)
 * or a parcel number, which name a model or a supplier parcel and not one pair. `unitId` is the pair whose label
 * was scanned (null when the scan was not a pair label). The check also guards the carton route, which picks the
 * line itself: if it picked a unit the board serves with a shelf pair, a code without a label may not take it.
 */
export function shelfPairNeedsLabel(row: ShippingRow | undefined, unitId: string | null): boolean {
  return Boolean(row && isShelfPair(row) && !isBoxPiece(row) && !unitId);
}

/**
 * The unit a scan puts in a parcel. `taken`: units already in an open parcel or carton (this screen's and the
 * scan screen's); `pairsInParcels`: the shelf pairs already in one.
 * A shelf pair never leaves on a product barcode alone: its own label says which pair it is (see shelfPairNeedsLabel),
 * except a piece of a stock box, which has none. `board`: the open lines this screen shows, for the other pieces of a line.
 */
export function chooseRow(scan: ShippingScan, taken: ReadonlySet<string>, pairsInParcels: ReadonlySet<string> = new Set(), board: ShippingRow[] = []): Choice {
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
      // A box label: any piece of the box still out of a parcel answers it.
      const box = pair.boxUnitIds ? new Set(pair.boxUnitIds.filter((id) => !pairsInParcels.has(id))) : null;
      if (box && box.size === 0) return no("Toutes les pièces de cette boîte sont déjà dans un colis.");
      const named = (id: string | undefined) => Boolean(id) && (box ? box.has(id!) : id === pair.unitId);
      if (!box && pairsInParcels.has(pair.unitId)) return no("Cette paire est déjà dans un colis.");
      const mine = (r: ShippingRow) => named(r.pair?.unitId) && Boolean(r.pair?.allocationId);
      const held = free.find(mine);
      if (held) return { ok: true, row: held, unitId: held.pair!.unitId };
      // Reserved for this line, but listed on a piece another pair already fills: it takes the piece still open.
      const own = scan.rows.find(mine);
      const open = own && board.find((r) => sameLine(r, own) && !taken.has(r.key));
      if (own && open) return { ok: true, row: { ...own, key: open.key, unitNo: open.unitNo, bookState: open.bookState }, unitId: own.pair!.unitId };
      const boxProposed = box ? free.find((r) => r.step === "PICK" && named(r.pair?.unitId)) : undefined;
      if (boxProposed) return { ok: true, row: boxProposed, unitId: boxProposed.pair!.unitId };
      if (own) return no(`Commande ${own.orderRef} : toutes ses paires sont déjà dans un colis.`);
      if (pair.blockers.length) return no(`Cette paire ne peut pas partir : ${pair.blockers.join(", ")}.`, "error");
      // The pair the board chose for a line (proposed, not reserved yet) takes that line.
      const proposed = free.find((r) => r.step === "PICK" && named(r.pair?.unitId));
      if (proposed) return { ok: true, row: proposed, unitId: proposed.pair!.unitId };
      // Any identical pair of the model takes the most urgent line that waits for one (the server lists the lines
      // without a reserved pair first): the reservation moves to the pair in hand, or refuses it when it is not
      // identical (other owner or price), and says so.
      // A box label: any piece of that box nobody waits for does, also for an order whose piece was named in ANOTHER box.
      const inHand = box ? spareOf(box, pair.unitId, [...scan.rows, ...board]) : pair.unitId;
      const others = box && scan.rows[0]?.gtin ? board.filter((r) => !taken.has(r.key) && sameGtin(r.gtin, scan.rows[0].gtin) && !free.some((f) => f.key === r.key)) : [];
      const twin = inHand ? [...free, ...others].find((r) => r.step === "PICK" && r.pair && !pairsInParcels.has(r.pair.unitId)) : undefined;
      if (twin) return { ok: true, row: twin, unitId: inHand };
      return no(allTaken ? "Cette paire est déjà dans un colis." : "Aucune commande n'attend cette paire.");
    }
    case "PARCEL": {
      // A supplier parcel number names the purchase, not a pair of the shelves.
      const usable = free.filter((r) => !isShelfPair(r));
      if (usable.length) return { ok: true, row: usable[0], unitId: null };
      return no(free.length ? SHELF_PAIR_NEEDS_LABEL : "Ce colis est déjà emballé.");
    }
    case "PRODUCT": {
      // Shelf pairs (picked or not) are never taken by an EAN: their label says which pair is in hand. A piece of a stock box is.
      const usable = free.filter((r) => !isShelfPair(r) || (isBoxPiece(r) && !pairsInParcels.has(r.pair!.unitId))).sort((a, b) => productRank(a) - productRank(b));
      if (usable.length) return { ok: true, row: usable[0], unitId: isBoxPiece(usable[0]) ? usable[0].pair!.unitId : null };
      if (free.length) return no(SHELF_PAIR_NEEDS_LABEL);
      return no("Toutes les paires de ce modèle sont déjà dans un colis.");
    }
    default:
      return no("Code non reconnu.");
  }
}

/** The piece of a scanned box to take: the one the server named, else any other no order holds. */
function spareOf(box: ReadonlySet<string>, named: string, rows: ShippingRow[]): string | null {
  const reserved = new Set(rows.filter((r) => r.pair?.allocationId).map((r) => r.pair!.unitId));
  return [named, ...box].find((id) => box.has(id) && !reserved.has(id)) ?? null;
}

/** The customer parcel open at THIS station that holds one of these pairs, or this unit: scanned again, it opens again. */
export function openParcelOf(entries: readonly PackEntry[], what: { pairs?: readonly string[]; key?: string }): string | null {
  const at = entries.find((e) => !e.box && !e.station && (e.key === what.key || Boolean(e.unitId && what.pairs?.includes(e.unitId))));
  return at?.parcel ?? null;
}

/** Unit key -> the pair in its parcel or carton (see withPackedPairs). */
export const packedPairs = (orders: readonly Pick<OrderEntry, "key" | "unitId">[], cartons: readonly ScanSessionEntry[]): Map<string, string> =>
  new Map([...orders.map((e) => [e.key, e.unitId] as const), ...cartons.map((e) => [sessionUnitKey(e), e.warehouseUnitId ?? null] as const)].filter((x): x is readonly [string, string] => Boolean(x[1])));

/** The open parcels of the desk, in the order their first pair was scanned. */
export function parcelsOf(entries: PackEntry[], rows: ShippingRow[]): Parcel[] {
  const parcels = new Map<string, Parcel>();
  // The parcel of an order open on ANOTHER station is its own parcel here (read-only), whatever this station holds.
  const groupOf = (e: PackEntry) => (e.station && !e.box ? `${e.parcel}@${e.station.id}` : e.parcel);
  const orderOf = new Map<string, string>();
  for (const e of entries) {
    const key = groupOf(e);
    const p = parcels.get(key) ?? { key, kind: e.box ? "BOX" : "ORDER", foreign: e.station ?? null, label: e.parcelLabel, channelLabel: e.row.channelLabel, entries: [], expected: 0, complete: false };
    p.entries.push(e);
    parcels.set(key, p);
    orderOf.set(key, e.parcel);
  }
  for (const p of parcels.values()) {
    if (p.kind === "BOX") {
      p.expected = p.entries.length;
      continue;
    }
    const inside = new Set(p.entries.map((e) => e.key));
    const open = rows.filter((r) => r.channel !== BOX_CHANNEL && orderParcelKey(r) === orderOf.get(p.key));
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
  if (/Pinned warehouse line does not match/i.test(r)) return "Cette paire ne correspond pas à la commande choisie.";
  if (/not a recognizable|Missing scan code/i.test(r)) return "Code non reconnu.";
  return r || "Paire refusée.";
}

// ───────────────────────────── The cartons: one session, shared by every station and both screens ─────────────────────────────

/**
 * The open cartons are the packing session of the server (lib/packing), shared by every station, read and written
 * by this desk and by the scan screen alike. The browser keeps a copy of this station's pairs under the scan
 * screen's old key (same shape) for when the server cannot be reached; it is never the truth while the server answers.
 */
export const SCAN_SESSION_KEY = PACKING_SESSION_STORAGE_KEY;
const LEGACY_BOX = "legacy";

/** One pair in an open carton (see lib/packing/types: the shape app/scan/page.tsx stores). */
export type ScanSessionEntry = PackingSessionEntry;

/** The carton a pair of the session is in (pairs stored before the cartons were split share one); another station's carton is its own. */
export const sessionParcelKey = (e: Pick<ScanSessionEntry, "boxKey" | "station">): string => `${boxParcelKey(e.boxKey ?? LEGACY_BOX)}${e.station ? `@${e.station}` : ""}`;
export const sessionUnitKey = (e: Pick<ScanSessionEntry, "lineId" | "unitIndex">): string => `${BOX_CHANNEL}:${e.lineId}:${e.unitIndex}`;

/** The stored session, whoever wrote it; anything unreadable is an empty session. */
export function readScanSession(raw: string | null | undefined): ScanSessionEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as ScanSessionEntry[]).filter((e) => e && typeof e === "object" && Boolean(e.lineId) && Boolean(e.galaxusOrderDbId)).map((e) => ({ ...e, unitIndex: Number(e.unitIndex) || 0 }));
  } catch {
    return [];
  }
}

/** A pair enters a carton once: the same unit of a line, the same shelf pair or the same label is refused the second time. */
export function addToSession(session: ScanSessionEntry[], entry: ScanSessionEntry): { ok: true; session: ScanSessionEntry[] } | { ok: false; message: string } {
  if (findDuplicate(boxLane, session, entry)) return { ok: false, message: "Cette paire est déjà dans un carton." };
  return { ok: true, session: [...session, entry] };
}

/** What the carton route is told is already packed: every pair of the shared session, so it never gives the same unit twice. */
export function sessionPayload(session: ScanSessionEntry[]): { galaxusOrderId: string; galaxusOrderLineId: string; unitIndex: number; supplierPid: string; gtin: string | null; scanCode: string }[] {
  return session.map((e) => ({ galaxusOrderId: e.galaxusOrderId, galaxusOrderLineId: e.lineId, unitIndex: e.unitIndex, supplierPid: e.supplierPid, gtin: e.gtin, scanCode: e.scanCode }));
}

export const boxUnitOf = (e: ScanSessionEntry): BoxUnit => ({
  orderDbId: e.galaxusOrderDbId,
  orderId: e.galaxusOrderId,
  lineId: e.lineId,
  unitIndex: e.unitIndex,
  supplierPid: e.supplierPid,
  gtin: e.gtin,
  deliveryNote: Boolean(e.physicalDeliveryNoteRequired),
  scanCode: e.scanCode,
});

/** The cartons of the shared session as parcels of this screen; the board gives the photo when it knows the unit. */
export function boxEntriesOf(session: ScanSessionEntry[], rows: ShippingRow[]): PackEntry[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return session.map((e) => {
    const key = sessionUnitKey(e);
    const boxKey = e.boxKey ?? LEGACY_BOX;
    const row: ShippingRow = byKey.get(key) ?? {
      channel: BOX_CHANNEL,
      channelLabel: "Galaxus entrepôt",
      orderRef: e.galaxusOrderId,
      orderKey: e.galaxusOrderDbId,
      lineRef: e.lineId,
      productName: e.productName ?? e.supplierPid ?? "Paire",
      sizeLabel: e.sizeEU,
      gtin: e.gtin,
      sku: e.supplierPid || null,
      imageUrl: rows.find((r) => r.channel === BOX_CHANNEL && r.lineRef === e.lineId)?.imageUrl ?? null,
      customerName: null,
      countryCode: null,
      express: false,
      orderDate: e.orderDate,
      labelScreen: "/warehouse/emballage",
      key,
      unitNo: e.unitIndex + 1,
      unitCount: e.unitIndex + 1,
      step: "OTHER_STOCK",
      pair: null,
      tracking: null,
      supplierRef: null,
      eta: null,
      late: false,
      ageDays: 0,
      purchasedAt: null,
      bookState: null,
      blocked: null,
      note: null,
    };
    const label = boxKey === LEGACY_BOX || !e.boxLabel ? "Autre adresse" : e.boxLabel;
    return {
      key,
      parcel: sessionParcelKey(e),
      parcelLabel: e.station ? `${label} · ${e.stationLabel ?? e.station}` : label,
      at: e.scannedAt,
      row,
      unitId: e.warehouseUnitId ?? null,
      box: boxUnitOf(e),
      station: e.station ? { id: e.station, label: e.stationLabel ?? e.station } : null,
    };
  });
}

// ───────────────────────────── The customer parcels: shared like the cartons ─────────────────────────────

/**
 * The parcels of customer orders (Shopify, Galaxus direct, Decathlon) are open cartons of kind ORDER on the same
 * server tables: an order's parcel is open on ONE station, every other station sees it (read-only) and the
 * server refuses a second station's pair for it. The browser keeps a copy under the desk's old key.
 */
export const ORDER_STORAGE_KEY = "warehouse.emballage.v1";

/** One pair in an open customer parcel, as the desk stores it; `station` (a string here) is set on another station's pair only. */
export type OrderEntry = Omit<PackEntry, "station"> & CartonTransient;

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const asOrderEntry = (raw: unknown): OrderEntry | null => (isObject(raw) && raw.key && raw.parcel && isObject(raw.row) && !raw.box ? (raw as unknown as OrderEntry) : null);

const unitIndexOf = (e: Pick<OrderEntry, "key" | "row">): number => {
  const last = Number(e.key.split(":").pop());
  return Number.isInteger(last) && last >= 0 ? last : Math.max(0, (e.row.unitNo ?? 1) - 1);
};

export const orderLane: Lane<OrderEntry> = {
  kind: "ORDER",
  storageKey: ORDER_STORAGE_KEY,
  pendingKey: "warehouse.emballage.pending.v1",
  toItem: (e) => ({
    kind: "ORDER",
    channel: e.row.channel,
    boxKey: e.parcel,
    boxLabel: e.parcelLabel,
    orderKey: String(e.row.orderKey ?? e.row.orderRef),
    lineRef: e.row.lineRef,
    // The row key is channel:line:index, the index being the unit's position in its line.
    unitIndex: unitIndexOf(e),
    unitId: e.unitId,
    labelCode: null,
    payload: e,
  }),
  parse: asOrderEntry,
  fromRow: (row) => {
    const parsed = asOrderEntry(row.payload);
    return parsed ? stripTransient(parsed) : null;
  },
};

/** The customer parcels of the shared session as the desk shows them; another station's pairs say who holds them. */
export const orderEntriesOf = (entries: readonly OrderEntry[]): PackEntry[] =>
  entries.map(({ serverId: _id, station, stationLabel, ...e }) => ({ ...e, station: station ? { id: station, label: stationLabel ?? station } : null }));
