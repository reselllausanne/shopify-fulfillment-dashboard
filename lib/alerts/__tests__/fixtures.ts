import { DEFAULT_CONFIG, type AlertsConfig } from "../rules";
import { HOUR, MIN } from "../time";
import type { AlertUnit, LoopBeat, LoopName, Snapshot } from "../types";

/** A Thursday noon in winter: Zurich is UTC+1, so 13:00 there. */
export const NOW = new Date("2026-12-10T12:00:00.000Z");
export const ago = (ms: number, from: Date = NOW) => new Date(from.getTime() - ms);
export const hAgo = (h: number) => ago(h * HOUR);
export const mAgo = (m: number) => ago(m * MIN);

export const CFG: AlertsConfig = { ...DEFAULT_CONFIG };

let seq = 0;
export function unit(o: Partial<AlertUnit> = {}): AlertUnit {
  seq += 1;
  return {
    id: `u${seq}`,
    channel: "SHOPIFY",
    orderRef: "#8123",
    lineRef: `gid://shopify/LineItem/${seq}`,
    unitIndex: 0,
    productName: "Dunk Low",
    sizeLabel: "42",
    sku: "DD1391-100",
    express: false,
    orderedAt: hAgo(1),
    state: "ORDERED",
    stateAt: hAgo(1),
    supplierName: null,
    supplierRef: null,
    tracking: null,
    eta: null,
    purchasedAt: null,
    supplyCancelledAt: null,
    ...o,
  };
}

const beat = (enabled: boolean, lastAt: Date | null = null): LoopBeat => ({ enabled, lastAt, failStreaks: {} });

export function loops(o: Partial<Record<LoopName, Partial<LoopBeat>>> = {}): Record<LoopName, LoopBeat> {
  const base: Record<LoopName, LoopBeat> = { orderbook: beat(false), stockxSync: beat(false), mail: beat(false), inbound: beat(false) };
  for (const k of Object.keys(o) as LoopName[]) base[k] = { ...base[k], ...o[k] };
  return base;
}

/** Everything quiet: loops off, nothing open. */
export function snap(o: Partial<Snapshot> = {}): Snapshot {
  return {
    units: [],
    galaxusLines: {},
    shipmentsDelr: [],
    missingOrders: [],
    heartbeats: { startedAt: hAgo(10), loops: loops() },
    halt: null,
    feedRuns: [],
    jobRuns: [],
    partial: false,
    ...o,
  };
}

/** A process environment made of the given variables only. */
export const env = (o: Record<string, string> = {}) => o as unknown as NodeJS.ProcessEnv;
