import { findHolder, unitKeyOf, type CartonTransient, type Lane } from "./lanes";
import type { PackingConflict, SharedCartonEntry } from "./types";

/**
 * The session of open cartons as a screen sees it, and how this browser's copy meets the server's list.
 * Pure: no storage, no network (the browser store, lib/packing/store.ts, does both). Works on any lane.
 */

/** The pair of the session that blocks this one (see findHolder), or null. */
export function findDuplicate<E extends CartonTransient>(lane: Lane<E>, session: readonly E[], entry: E): E | null {
  return findHolder(lane, session, entry)?.holder ?? null;
}

/** A pair of the server's list as the screens store it; those of another station carry who holds them. */
export function fromServer<E extends CartonTransient>(lane: Lane<E>, row: SharedCartonEntry, station: string): E | null {
  const entry = lane.fromRow(row);
  if (!entry) return null;
  const own = row.station === station;
  return { ...entry, serverId: row.id, ...(own ? {} : { station: row.station, stationLabel: row.stationLabel }) };
}

export type Dropped<E> = { entry: E; heldBy: SharedCartonEntry; kind: PackingConflict["kind"] };

export type Reconciled<E> = {
  /** This station's open pairs: the server's, then the ones only this browser knows yet. */
  mine: E[];
  /** The pairs of every other station's open cartons. */
  others: E[];
  /** Pairs only this browser has (added offline, or before the server held cartons): to send. */
  toPush: E[];
  /** Pairs this browser added offline that another station's carton holds now: not kept. */
  dropped: Dropped<E>[];
};

const compact = <T>(list: (T | null)[]): T[] => list.filter((x): x is T => x !== null);

const same = (a: string | null | undefined, b: string | null | undefined): boolean => Boolean(a) && Boolean(b) && String(a).trim() === String(b).trim();

/**
 * The server is the truth. A pair this browser holds with a server id that the server no longer lists was sent or
 * taken out elsewhere: it leaves. A pair without a server id was never confirmed: it is sent, unless the server
 * already has it in this station's carton (the answer was lost) or another station's carton holds it (dropped).
 * A pair of a customer order whose parcel another station opened meanwhile is dropped as well (one parcel, one station).
 */
export function reconcile<E extends CartonTransient>(input: { lane: Lane<E>; local: readonly E[]; server: readonly SharedCartonEntry[]; station: string }): Reconciled<E> {
  const { lane } = input;
  const mineOnServer = input.server.filter((s) => s.station === input.station);
  const foreign = input.server.filter((s) => s.station !== input.station);
  const keyOf = (s: SharedCartonEntry) => unitKeyOf({ channel: s.channel, lineRef: s.lineRef, unitIndex: s.unitIndex });
  const mineKeys = new Set(mineOnServer.map(keyOf));
  const toPush: E[] = [];
  const dropped: Dropped<E>[] = [];
  for (const entry of input.local.filter((e) => !e.serverId)) {
    const item = lane.toItem(entry);
    if (mineKeys.has(unitKeyOf(item))) continue;
    const byUnit = foreign.find((s) => keyOf(s) === unitKeyOf(item) || same(s.unitId, item.unitId) || same(s.labelCode, item.labelCode));
    const byOrder = item.kind === "ORDER" ? foreign.find((s) => s.kind === "ORDER" && s.channel === item.channel && s.boxKey === item.boxKey) : undefined;
    const heldBy = byUnit ?? byOrder;
    if (heldBy) dropped.push({ entry, heldBy, kind: byUnit ? "LINE_UNIT" : "ORDER" });
    else toPush.push(entry);
  }
  return {
    mine: [...compact(mineOnServer.map((s) => fromServer(lane, s, input.station))), ...toPush],
    others: compact(foreign.map((s) => fromServer(lane, s, input.station))),
    toPush,
    dropped,
  };
}
