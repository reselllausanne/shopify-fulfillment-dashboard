import { entryRefKey, type PackingSessionEntry, type SharedCartonEntry } from "./types";

/**
 * The session of open cartons as a screen sees it, and how this browser's copy meets the server's list.
 * Pure: no storage, no network (the browser store, lib/packing/store.ts, does both).
 */

const same = (a: string | null | undefined, b: string | null | undefined): boolean => Boolean(a) && Boolean(b) && String(a).trim() === String(b).trim();

/** The pair of the session that blocks this one: same unit of the same line, same shelf pair, same label. */
export function findDuplicate(session: readonly PackingSessionEntry[], entry: PackingSessionEntry): PackingSessionEntry | null {
  return (
    session.find(
      (e) =>
        (e.lineId === entry.lineId && e.unitIndex === entry.unitIndex) ||
        same(e.warehouseUnitId, entry.warehouseUnitId) ||
        same(e.labelCode, entry.labelCode)
    ) ?? null
  );
}

/** A pair of the server's list as the screens store it; those of another station carry who holds them. */
export function fromServer(e: SharedCartonEntry, station: string): PackingSessionEntry {
  const own = e.station === station;
  const { station: _s, stationLabel: _l, ...entry } = e.entry;
  return {
    ...entry,
    boxKey: entry.boxKey ?? e.boxKey,
    boxLabel: entry.boxLabel ?? e.cartonLabel,
    ...(e.unitId && !entry.warehouseUnitId ? { warehouseUnitId: e.unitId } : {}),
    ...(e.labelCode && !entry.labelCode ? { labelCode: e.labelCode } : {}),
    serverId: e.id,
    ...(own ? {} : { station: e.station, stationLabel: e.stationLabel }),
  };
}

export type Dropped = { entry: PackingSessionEntry; heldBy: SharedCartonEntry };

export type Reconciled = {
  /** This station's open pairs: the server's, then the ones only this browser knows yet. */
  mine: PackingSessionEntry[];
  /** The pairs of every other station's open cartons. */
  others: PackingSessionEntry[];
  /** Pairs only this browser has (added offline, or before the server held cartons): to send. */
  toPush: PackingSessionEntry[];
  /** Pairs this browser added offline that another station's carton holds now: not kept. */
  dropped: Dropped[];
};

/**
 * The server is the truth. A pair this browser holds with a server id that the server no longer lists was sent or
 * taken out elsewhere: it leaves. A pair without a server id was never confirmed: it is sent, unless the server
 * already has it in this station's carton (the answer was lost) or another station's carton holds it (dropped).
 */
export function reconcile(input: { local: readonly PackingSessionEntry[]; server: readonly SharedCartonEntry[]; station: string }): Reconciled {
  const mineOnServer = input.server.filter((s) => s.station === input.station);
  const foreign = input.server.filter((s) => s.station !== input.station);
  const mineKeys = new Set(mineOnServer.map((s) => entryRefKey({ lineId: s.lineRef, unitIndex: s.unitIndex })));
  const toPush: PackingSessionEntry[] = [];
  const dropped: Dropped[] = [];
  for (const entry of input.local.filter((e) => !e.serverId)) {
    if (mineKeys.has(entryRefKey(entry))) continue;
    const heldBy = foreign.find((s) => (s.lineRef === entry.lineId && s.unitIndex === entry.unitIndex) || same(s.unitId, entry.warehouseUnitId) || same(s.labelCode, entry.labelCode));
    if (heldBy) dropped.push({ entry, heldBy });
    else toPush.push(entry);
  }
  return {
    mine: [...mineOnServer.map((s) => fromServer(s, input.station)), ...toPush],
    others: foreign.map((s) => fromServer(s, input.station)),
    toPush,
    dropped,
  };
}
