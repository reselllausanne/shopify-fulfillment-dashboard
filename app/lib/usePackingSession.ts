"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { createPackingStore, EMPTY_SNAPSHOT, type PackingSnapshot, type PackingStore } from "@/lib/packing/store";
import type { PackingStation } from "@/lib/packing/types";

/**
 * The shared packing session in React: one store per tab (so /scan and the Emballage desk, in this tab, read the
 * same cartons), the same station for every tab of this browser. See lib/packing/store.ts.
 */

const STATION_KEY = "packing.station.v1";
/** The station the warehouse module registered on this browser, when there is one: its name is the one people know. */
const WAREHOUSE_STATION_KEY = "warehouse.station.v1";

const newId = (): string => {
  const c = typeof crypto !== "undefined" ? crypto : undefined;
  const hex = c && "randomUUID" in c ? c.randomUUID().replace(/-/g, "") : Math.random().toString(16).slice(2) + Date.now().toString(16);
  return `st-${hex.slice(0, 10)}`;
};

/** This browser as a packing station: a stable id, and the name a person reads. */
export function resolveStation(): PackingStation {
  let id = "";
  try {
    id = window.localStorage.getItem(STATION_KEY) ?? "";
    if (!id) {
      id = newId();
      window.localStorage.setItem(STATION_KEY, id);
    }
  } catch {
    id = id || newId();
  }
  let name = "";
  try {
    name = String((JSON.parse(window.localStorage.getItem(WAREHOUSE_STATION_KEY) ?? "null") as { name?: string } | null)?.name ?? "").trim();
  } catch {
    name = "";
  }
  return { id, label: name || `Poste ${id.slice(3, 7).toUpperCase()}` };
}

let store: PackingStore | null = null;

export function getPackingStore(): PackingStore {
  if (!store) {
    const browser = typeof window !== "undefined";
    store = createPackingStore({
      fetch: (input, init) => globalThis.fetch(input, init),
      storage: browser ? window.localStorage : null,
      station: () => resolveStation(),
    });
  }
  return store;
}

/**
 * The open cartons: `mine` (this station's, what the screens call the packing session), `others` (every other
 * station's, read-only), `shared` (false: the server is out of reach or not installed, this browser's copy only).
 * Read again every few seconds, on focus, and when another tab of this browser writes.
 */
export function usePackingSession(): { snapshot: PackingSnapshot; store: PackingStore; station: PackingStation | null } {
  const s = getPackingStore();
  const snapshot = useSyncExternalStore(s.subscribe, s.getSnapshot, () => EMPTY_SNAPSHOT);
  // Read once mounted: the station lives in this browser's storage, which the server render does not have.
  const [station, setStation] = useState<PackingStation | null>(null);
  useEffect(() => setStation(resolveStation()), []);
  useEffect(() => {
    const again = () => void s.refresh();
    window.addEventListener("focus", again);
    window.addEventListener("storage", again);
    return () => {
      window.removeEventListener("focus", again);
      window.removeEventListener("storage", again);
    };
  }, [s]);
  return { snapshot, store: s, station };
}
