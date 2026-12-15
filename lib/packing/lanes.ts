import { boxItemOf, PACKING_SESSION_STORAGE_KEY, type CartonItem, type CartonKind, type PackingConflict, type PackingSessionEntry, type SharedCartonEntry } from "./types";

/**
 * A lane is one kind of open carton as one screen stores it: how an entry becomes the columns the server keeps
 * (toItem), how it is read back from the browser's copy (parse) and from the server's list (fromRow).
 * The store (lib/packing/store.ts) and the reconciliation (lib/packing/session.ts) work on any lane:
 *   BOX    the pairs of a Galaxus warehouse carton (PackingSessionEntry, here)
 *   ORDER  the pairs of a customer order's parcel (OrderEntry, app/warehouse/emballage/parcels.ts)
 */

/** What the store adds to an entry: the server's row, and (on another station's pair only) who holds it. */
export type CartonTransient = { serverId?: string; station?: string; stationLabel?: string };

export type Lane<E extends CartonTransient> = {
  kind: CartonKind;
  /** The browser's copy of this station's pairs (an offline cache, never the truth while the server answers). */
  storageKey: string;
  /** Removals and closings the server has not heard yet. */
  pendingKey: string;
  /** The columns the server keeps next to the entry (the entry itself is the payload). */
  toItem(entry: E): CartonItem;
  /** An entry read from the browser's copy; null when it is not one. */
  parse(raw: unknown): E | null;
  /** An entry read from the server's payload, without what the store adds; null when it is not one. */
  fromRow(row: SharedCartonEntry): E | null;
};

export const stripTransient = <E extends CartonTransient>(entry: E): E => {
  const { serverId: _id, station: _s, stationLabel: _l, ...rest } = entry;
  return rest as unknown as E;
};

/** The unit a pair names, whatever the lane: channel, order line, position. */
export const unitKeyOf = (item: Pick<CartonItem, "channel" | "lineRef" | "unitIndex">): string => `${item.channel}:${item.lineRef}:${item.unitIndex}`;

const same = (a: string | null | undefined, b: string | null | undefined): boolean => Boolean(a) && Boolean(b) && String(a).trim() === String(b).trim();

/**
 * The pair of the session that stops this one, and why: the order's parcel is on another station (ORDER), the
 * same shelf pair (UNIT), the same label (LABEL), the same unit of the same line (LINE_UNIT).
 */
export function findHolder<E extends CartonTransient>(lane: Lane<E>, session: readonly E[], entry: E): { holder: E; kind: PackingConflict["kind"] } | null {
  const item = lane.toItem(entry);
  // An order's parcel on another station holds nothing: a pair not sent is free to be scanned here (the server
  // moves the parcel to this station). Only a Galaxus warehouse carton keeps its pairs from every other station.
  const pool = item.kind === "ORDER" ? session.filter((e) => !e.station) : session;
  const hit = (kind: PackingConflict["kind"], test: (other: CartonItem, e: E) => boolean) => {
    const holder = pool.find((e) => test(lane.toItem(e), e));
    return holder ? { holder, kind } : null;
  };
  return hit("UNIT", (o) => same(o.unitId, item.unitId)) ?? hit("LABEL", (o) => same(o.labelCode, item.labelCode)) ?? hit("LINE_UNIT", (o) => unitKeyOf(o) === unitKeyOf(item));
}

const object = (raw: unknown): Record<string, unknown> | null => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null);

/** The Galaxus warehouse carton lane: the scan screen's entries, kept under the scan screen's old storage key. */
export const boxLane: Lane<PackingSessionEntry> = {
  kind: "BOX",
  storageKey: PACKING_SESSION_STORAGE_KEY,
  pendingKey: "scan.packingSession.pending.v1",
  toItem: boxItemOf,
  parse(raw) {
    const e = object(raw);
    if (!e || !e.lineId || !e.galaxusOrderDbId) return null;
    return { ...e, unitIndex: Number(e.unitIndex) || 0 } as unknown as PackingSessionEntry;
  },
  fromRow(row) {
    const payload = object(row.payload);
    if (!payload) return null;
    const { serverId: _id, station: _s, stationLabel: _l, ...entry } = payload as unknown as PackingSessionEntry;
    return {
      ...entry,
      boxKey: entry.boxKey ?? row.boxKey,
      boxLabel: entry.boxLabel ?? row.cartonLabel,
      ...(row.unitId && !entry.warehouseUnitId ? { warehouseUnitId: row.unitId } : {}),
      ...(row.labelCode && !entry.labelCode ? { labelCode: row.labelCode } : {}),
    };
  },
};
