import { findDuplicate, fromServer, reconcile } from "./session";
import {
  PACKING_SESSION_STORAGE_KEY,
  conflictMessage,
  type PackingConflict,
  type PackingSessionEntry,
  type PackingStation,
  type PackingUnitRef,
  type SharedCartonEntry,
} from "./types";

/**
 * This browser's side of the shared packing session (used by /scan and the warehouse Emballage desk).
 *
 * The server holds the open cartons of every station and is the truth. This store reads its list every few
 * seconds, writes every change to it first, and keeps a copy of this station's pairs in the browser (the old
 * `scan.packingSession.entries.v1` key, same shape) so that:
 *   - the screens work when the server cannot be reached, or before the migration is applied (console warning,
 *     behaviour as it was: pairs live in this browser only);
 *   - what was added meanwhile is sent when the server answers again, unless another station took the pair.
 * The copy is never the truth while the server answers: a pair it lists that the server does not is gone.
 */

export const CARTONS_API = "/api/scan-awb/packing-session/cartons";
const PENDING_KEY = "scan.packingSession.pending.v1";
export const POLL_MS = 4000;

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type PackingStoreDeps = {
  fetch: typeof fetch;
  storage: StorageLike | null;
  station: () => PackingStation;
  warn?: (message: string) => void;
  /** A server that does not answer in this time counts as out of reach (default 8 s): a scan never waits longer. */
  timeoutMs?: number;
};

export type PackingSnapshot = {
  /** This station's open pairs: what the screens call the packing session. */
  mine: PackingSessionEntry[];
  /** The pairs of every other station's open cartons (read-only here). */
  others: PackingSessionEntry[];
  /** mine + others: what the carton route must be told, and what no pair may repeat. */
  all: PackingSessionEntry[];
  /** True while the server holds the cartons; false: this browser's copy only (tables absent, or unreachable). */
  shared: boolean;
  /** Something the operator must know (a pair added offline that another station held): shown once, then dismissed. */
  notice: string | null;
};

export type AddOutcome =
  | { ok: true; entry: PackingSessionEntry; shared: boolean }
  | { ok: false; reason: "DUPLICATE"; message: string; heldBy: PackingSessionEntry }
  | { ok: false; reason: "CONFLICT"; conflict: PackingConflict; message: string };

type PendingOp = { kind: "remove" | "close"; refs: PackingUnitRef[] };

/**
 * ok; conflict (409: another carton holds the pair); unavailable (503: tables not installed); rejected (4xx: the
 * server will never take this as sent); error (network, 5xx: try again later).
 */
type Answer<T> = { kind: "ok"; data: T } | { kind: "conflict"; conflict: PackingConflict } | { kind: "unavailable" } | { kind: "rejected"; message: string } | { kind: "error"; message: string };

/** A pair is named by its server row when it has one (a stale name never hits a newer pair of the same unit), else by its order line and position. */
const refOf = (e: PackingSessionEntry): PackingUnitRef => (e.serverId ? { id: e.serverId } : { lineRef: e.lineId, unitIndex: e.unitIndex });
const sameUnit = (a: PackingSessionEntry, b: PackingSessionEntry) => a.lineId === b.lineId && a.unitIndex === b.unitIndex;

export const EMPTY_SNAPSHOT: PackingSnapshot = { mine: [], others: [], all: [], shared: true, notice: null };

export function createPackingStore(deps: PackingStoreDeps) {
  let mine: PackingSessionEntry[] = [];
  let others: PackingSessionEntry[] = [];
  let shared: boolean | null = null;
  let notice: string | null = null;
  let snapshot: PackingSnapshot = EMPTY_SNAPSHOT;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let warned: "tables" | "network" | null = null;

  const warn = deps.warn ?? ((m: string) => console.warn(m));

  const publish = () => {
    snapshot = { mine, others, all: [...mine, ...others], shared: shared !== false, notice };
    for (const l of listeners) l();
  };

  /** Everything this store does goes one after the other: a poll never overlaps a scan. */
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.catch(() => undefined);
    return run;
  };

  // ── the browser's copy ──
  /** The stored pairs; anything unreadable is an empty copy; null when there is no storage to read. */
  const readLocal = (): PackingSessionEntry[] | null => {
    if (!deps.storage) return null;
    let raw: string | null;
    try {
      raw = deps.storage.getItem(PACKING_SESSION_STORAGE_KEY);
    } catch {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return (parsed as PackingSessionEntry[]).filter((e) => e && typeof e === "object" && Boolean(e.lineId) && Boolean(e.galaxusOrderDbId)).map((e) => ({ ...e, unitIndex: Number(e.unitIndex) || 0 }));
    } catch {
      return [];
    }
  };
  const writeLocal = () => {
    try {
      deps.storage?.setItem(PACKING_SESSION_STORAGE_KEY, JSON.stringify(mine));
    } catch {
      // the pairs are still on the screen
    }
  };
  const readPending = (): PendingOp[] => {
    try {
      const parsed: unknown = JSON.parse(deps.storage?.getItem(PENDING_KEY) ?? "[]");
      return Array.isArray(parsed) ? (parsed as PendingOp[]) : [];
    } catch {
      return [];
    }
  };
  const writePending = (ops: PendingOp[]) => {
    try {
      if (ops.length) deps.storage?.setItem(PENDING_KEY, JSON.stringify(ops));
      else deps.storage?.removeItem(PENDING_KEY);
    } catch {
      // ignore
    }
  };
  /** Another tab of this browser may have written the copy meanwhile: read it again before every use. */
  const reload = () => {
    mine = readLocal() ?? mine;
  };

  // ── the server ──
  async function call<T>(path: string, init?: RequestInit): Promise<Answer<T>> {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), deps.timeoutMs ?? 8000) : null;
    try {
      const res = await deps.fetch(path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store", ...(ctl ? { signal: ctl.signal } : {}) });
      const body = ((await res.json().catch(() => ({}))) ?? {}) as { ok?: boolean; available?: boolean; error?: string; conflict?: PackingConflict } & Record<string, unknown>;
      if (res.status === 409 && body.conflict) return { kind: "conflict", conflict: body.conflict };
      if (res.status === 503 && body.available === false) return { kind: "unavailable" };
      const message = body.error || `Cartons : réponse ${res.status}.`;
      if (res.status >= 400 && res.status < 500) return { kind: "rejected", message };
      if (!res.ok || body.ok === false) return { kind: "error", message };
      return { kind: "ok", data: body as T };
    } catch (err) {
      return { kind: "error", message: err instanceof Error ? err.message : "Serveur injoignable." };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const post = <T>(path: string, method: string, body: unknown) => call<T>(path, { method, body: JSON.stringify({ station: deps.station(), ...(body as object) }) });

  /** The server did not take the call: this browser's copy carries on, and says why once in the console. */
  const goLocal = (why: "tables" | "network") => {
    shared = false;
    if (warned !== why) {
      warned = why;
      warn(
        why === "tables"
          ? "[packing] Cartons partagés non installés sur cette base (migration packing_cartons non appliquée) : les cartons restent dans ce navigateur, comme avant."
          : "[packing] Serveur des cartons injoignable : les cartons restent dans ce navigateur et seront renvoyés au retour du serveur."
      );
    }
  };
  const goShared = () => {
    shared = true;
    warned = null;
  };

  async function flushPending(): Promise<boolean> {
    let ops = readPending().filter((op) => op && Array.isArray(op.refs) && op.refs.length > 0);
    writePending(ops);
    while (ops.length) {
      const [op] = ops;
      const answer = await post(op.kind === "close" ? `${CARTONS_API}/close` : CARTONS_API, op.kind === "close" ? "POST" : "DELETE", { refs: op.refs });
      if (answer.kind === "unavailable") {
        // Nothing is kept on the server: there is nothing left to remove from it.
        writePending([]);
        goLocal("tables");
        return false;
      }
      if (answer.kind === "error") {
        goLocal("network");
        return false;
      }
      // Done, or refused for good (nothing to remove, unreadable): either way not asked again.
      ops = ops.slice(1);
      writePending(ops);
    }
    return true;
  }

  /** One round: send what the server must know, read what it holds. */
  async function sync(): Promise<void> {
    reload();
    const list = await call<{ entries: SharedCartonEntry[] }>(CARTONS_API, { method: "GET" });
    if (list.kind === "unavailable") {
      goLocal("tables");
      others = [];
      publish();
      return;
    }
    if (list.kind !== "ok") {
      goLocal("network");
      publish();
      return;
    }
    goShared();
    let server = list.data.entries ?? [];
    if (readPending().length) {
      if (!(await flushPending())) {
        publish();
        return;
      }
      const again = await call<{ entries: SharedCartonEntry[] }>(CARTONS_API, { method: "GET" });
      if (again.kind !== "ok") {
        goLocal(again.kind === "unavailable" ? "tables" : "network");
        publish();
        return;
      }
      server = again.data.entries ?? [];
    }
    // Another tab may have written its copy while the server answered: read it again before judging it.
    reload();
    const station = deps.station();
    const judged = mine;
    const merged = reconcile({ local: judged, server, station: station.id });
    const kept = merged.mine.filter((e) => e.serverId);
    // What only this browser knows is sent now; a pair that another station took meanwhile is not kept.
    const lost = merged.dropped.map((d) => conflictMessage({ cartonLabel: d.heldBy.cartonLabel, stationLabel: d.heldBy.stationLabel, sameCarton: false, kind: "LINE_UNIT" }, "fr"));
    const pushed: PackingSessionEntry[] = [];
    let stopped = false;
    for (const entry of merged.toPush) {
      if (stopped) {
        pushed.push(entry);
        continue;
      }
      const sent = await post<{ entry: SharedCartonEntry }>(CARTONS_API, "POST", { boxKey: entry.boxKey ?? "legacy", boxLabel: entry.boxLabel ?? "", entry });
      if (sent.kind === "ok") pushed.push({ ...entry, serverId: sent.data.entry.id });
      else if (sent.kind === "conflict") lost.push(sent.conflict.message);
      else if (sent.kind === "rejected") warn(`[packing] Paire refusée par le serveur, non gardée : ${sent.message}`);
      else {
        // Not delivered: kept, sent at the next round.
        pushed.push(entry);
        stopped = true;
        goLocal(sent.kind === "unavailable" ? "tables" : "network");
      }
    }
    mine = [...kept, ...pushed];
    // A pair another tab of this browser kept (offline) while the pairs above were being sent is not lost.
    for (const late of readLocal() ?? []) if (!late.serverId && !judged.some((e) => sameUnit(e, late)) && !mine.some((e) => sameUnit(e, late))) mine.push(late);
    others = merged.others;
    if (lost.length) notice = `${lost.length} paire${lost.length > 1 ? "s" : ""} retirée${lost.length > 1 ? "s" : ""} de ce poste : ${lost[0]}`;
    writeLocal();
    publish();
  }

  const store = {
    getSnapshot: (): PackingSnapshot => snapshot,

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (listeners.size === 1) store.start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) store.stop();
      };
    },

    start() {
      if (timer) return;
      reload();
      publish();
      void store.refresh();
      timer = setInterval(() => {
        if (typeof document === "undefined" || document.visibilityState === "visible") void store.refresh();
      }, POLL_MS);
    },

    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },

    /** Read the server now (and send what it must know); resolves with what the screens show. */
    refresh(): Promise<PackingSnapshot> {
      return serialize(async () => {
        await sync();
        return snapshot;
      });
    },

    dismissNotice() {
      if (notice === null) return;
      notice = null;
      publish();
    },

    /**
     * A pair enters this station's carton. The server decides: a pair that any open carton already holds (this
     * station's or another's) is refused with the carton and the station named. Without the server the pair is kept
     * in this browser (and sent later).
     */
    add(entry: PackingSessionEntry): Promise<AddOutcome> {
      return serialize(async (): Promise<AddOutcome> => {
        reload();
        const heldBy = findDuplicate([...mine, ...others], entry);
        if (heldBy) {
          const message = heldBy.station ? conflictMessage({ cartonLabel: heldBy.boxLabel ?? "", stationLabel: heldBy.stationLabel ?? "", sameCarton: false, kind: "LINE_UNIT" }, "fr") : "Cette paire est déjà dans un carton.";
          return { ok: false, reason: "DUPLICATE", message, heldBy };
        }
        const { serverId: _id, station: _s, stationLabel: _l, ...clean } = entry;
        if (shared !== false) {
          const sent = await post<{ entry: SharedCartonEntry }>(CARTONS_API, "POST", { boxKey: clean.boxKey ?? "legacy", boxLabel: clean.boxLabel ?? "", entry: clean });
          if (sent.kind === "ok") {
            goShared();
            const stored = { ...clean, serverId: sent.data.entry.id };
            mine = [...mine, stored];
            writeLocal();
            publish();
            return { ok: true, entry: stored, shared: true };
          }
          if (sent.kind === "conflict") {
            // Learn what the other station holds, so the next scan is judged on the real session.
            await sync();
            return { ok: false, reason: "CONFLICT", conflict: sent.conflict, message: sent.conflict.message };
          }
          if (sent.kind !== "rejected") goLocal(sent.kind === "unavailable" ? "tables" : "network");
        }
        mine = [...mine, clean];
        writeLocal();
        publish();
        return { ok: true, entry: clean, shared: false };
      });
    },

    /** Pairs taken out by hand: free for every station again. Pairs of another station's carton may be taken out too (a station that was closed without sending). */
    remove(entries: readonly PackingSessionEntry[]): Promise<{ ok: boolean; message?: string }> {
      return serialize(async () => {
        reload();
        const ownKeys = new Set(entries.filter((e) => !e.station).map((e) => `${e.lineId}:${e.unitIndex}`));
        const foreign = entries.filter((e) => e.station);
        mine = mine.filter((e) => !ownKeys.has(`${e.lineId}:${e.unitIndex}`));
        others = others.filter((o) => !foreign.some((f) => sameUnit(f, o)));
        writeLocal();
        publish();
        const refs = entries.map(refOf);
        if (!refs.length) return { ok: true };
        if (shared === false) {
          if (entries.some((e) => !e.station)) writePending([...readPending(), { kind: "remove", refs: refs.filter((_, i) => !entries[i].station) }]);
          return foreign.length ? { ok: false, message: "Serveur injoignable : les paires d'un autre poste n'ont pas été retirées." } : { ok: true };
        }
        const answer = await post(CARTONS_API, "DELETE", { refs });
        if (answer.kind === "ok") return { ok: true };
        if (answer.kind === "unavailable") {
          goLocal("tables");
          return { ok: true };
        }
        if (answer.kind === "rejected") return { ok: false, message: answer.message };
        if (answer.kind === "conflict") return { ok: false, message: answer.conflict.message };
        goLocal("network");
        const own = refs.filter((_, i) => !entries[i].station);
        if (own.length) writePending([...readPending(), { kind: "remove", refs: own }]);
        return foreign.length ? { ok: false, message: answer.message } : { ok: true };
      });
    },

    /** "The carton is sent" (call it once the shipment is made): its pairs leave every open carton, whatever the screen. */
    close(entries: readonly PackingSessionEntry[], boxKey?: string): Promise<void> {
      return serialize(async () => {
        reload();
        const keys = new Set(entries.map((e) => `${e.lineId}:${e.unitIndex}`));
        mine = mine.filter((e) => !keys.has(`${e.lineId}:${e.unitIndex}`));
        writeLocal();
        publish();
        const refs = entries.map(refOf);
        if (!refs.length && !boxKey) return;
        const body = { ...(boxKey ? { boxKey } : {}), ...(refs.length ? { refs } : {}) };
        if (shared === false) {
          writePending([...readPending(), { kind: "close", refs }]);
          return;
        }
        const answer = await post(`${CARTONS_API}/close`, "POST", body);
        if (answer.kind === "unavailable") goLocal("tables");
        else if (answer.kind === "error") {
          goLocal("network");
          writePending([...readPending(), { kind: "close", refs }]);
        }
      });
    },
  };

  return store;
}

export type PackingStore = ReturnType<typeof createPackingStore>;

export { fromServer };
