/**
 * Shapes shared by the alert modules. Nothing here touches a database, a file or the network.
 *
 * An alert is something a person must do or know *now* about an order that is late or forgotten. The rules turn
 * a Snapshot (a few cheap reads of our own tables, files and in-memory heartbeats) into a list of alerts; the
 * state module compares that list with what was already sent; the sender pushes only the difference.
 */

export const ALERT_KINDS = [
  "ORDER_NOT_IN_BOOK",
  "TO_BUY",
  "REBUY_PENDING",
  "NO_TRACKING",
  "STX_LATE",
  "ARRIVED_NOT_SHIPPED",
  "NOT_CONFIRMED",
  "GALAXUS_PROMISE",
  "BUYER_HALTED",
  "BOOK_SYNC_STALE",
  "LOOP_SILENT",
  "FEED_FAILED",
  "JOB_STALE",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/** 1 = first warning, 2 = still open after roughly twice the delay. */
export type AlertLevel = 1 | 2;

export type Alert = {
  /** `${kind}:${subjectId}:${level}`, the same alert twice gives the same key; an escalation gives a new one. */
  key: string;
  kind: AlertKind;
  level: AlertLevel;
  /** urgent: express or level 2. warn: the rest. */
  severity: "urgent" | "warn";
  express: boolean;
  /** What a person reads ("#8123"); empty for alerts about the system. */
  orderRef: string;
  /** French, at most 100 characters, readable alone on a phone lock screen. */
  text: string;
  /** When the condition began (order date, state date, promised date…). */
  since: Date;
};

/** One open (not shipped) unit of the order book, the columns the rules read and no more. */
export type AlertUnit = {
  id: string;
  channel: string;
  orderRef: string;
  lineRef: string;
  unitIndex: number;
  productName: string;
  sizeLabel: string | null;
  sku: string | null;
  express: boolean;
  orderedAt: Date;
  state: string;
  stateAt: Date;
  supplierName: string | null;
  supplierRef: string | null;
  tracking: string | null;
  eta: Date | null;
  purchasedAt: Date | null;
  supplyCancelledAt: Date | null;
};

export type GalaxusLineFacts = { arrivalDateEnd: Date | null };

/** A Galaxus shipment that has a parcel number but whose confirmation (DELR) did not go through. */
export type DelrShipment = {
  id: string;
  orderRef: string;
  status: "PENDING" | "ERROR";
  trackingNumber: string;
  /** When the label was made (or the shipment created). */
  since: Date;
};

/** A paid Shopify order or a live Galaxus order that has no unit in the book. */
export type MissingOrder = {
  channel: "SHOPIFY" | "GALAXUS";
  subjectId: string;
  orderRef: string;
  createdAt: Date;
  express: boolean;
};

export type LoopName = "orderbook" | "stockxSync" | "mail" | "inbound";

export type LoopBeat = {
  /** The loop is switched on in this process (its own env flag). */
  enabled: boolean;
  lastAt: Date | null;
  /** Orderbook only: consecutive passes in which each channel failed. */
  failStreaks: Record<string, number>;
};

export type Heartbeats = {
  /** When this process began (the grace period of a loop that never ran yet). */
  startedAt: Date;
  loops: Record<LoopName, LoopBeat>;
};

export type BuyerHalt = { since: Date; reason: string } | null;

export type FeedRunFacts = { scope: string; startedAt: Date; finishedAt: Date | null; success: boolean; errorMessage: string | null };
export type JobRunFacts = { jobName: string; finishedAt: Date; success: boolean };

export type Snapshot = {
  units: AlertUnit[];
  /** Keyed by GalaxusOrderLine id (= OrderBookUnit.lineRef of a Galaxus unit). */
  galaxusLines: Record<string, GalaxusLineFacts>;
  shipmentsDelr: DelrShipment[];
  missingOrders: MissingOrder[];
  heartbeats: Heartbeats;
  halt: BuyerHalt;
  feedRuns: FeedRunFacts[];
  jobRuns: JobRunFacts[];
  /** A read failed or was cut short: absence of an alert proves nothing, so nothing may be resolved. */
  partial: boolean;
};

/** Where the book was last written, how the loops are doing: what the digest says about the system. */
export type SystemStatus = {
  /** null = the loop is switched off here. */
  book: { ok: boolean; at: Date | null } | null;
  stockx: { ok: boolean; at: Date | null } | null;
  mail: { ok: boolean; at: Date | null } | null;
  haltSince: Date | null;
  /** A read failed in this pass: the list may be incomplete. */
  partial?: boolean;
};

export type OpenRow = { key: string };

/** Splits a key built by `alertKey`. */
export function parseKey(key: string): { kind: string; subjectId: string; level: number } {
  const first = key.indexOf(":");
  const last = key.lastIndexOf(":");
  if (first < 0 || last <= first) return { kind: key, subjectId: "", level: 1 };
  return { kind: key.slice(0, first), subjectId: key.slice(first + 1, last), level: Number(key.slice(last + 1)) || 1 };
}

/** Colons separate the three parts of a key: keep them out of the subject. */
export const cleanSubject = (s: string) => s.replace(/:/g, "_");

export const alertKey = (kind: string, subjectId: string, level: number) => `${kind}:${cleanSubject(subjectId)}:${level}`;

/** The same alert whatever its level: `${kind}:${subjectId}`. */
export function subjectOf(key: string): string {
  const p = parseKey(key);
  return `${p.kind}:${p.subjectId}`;
}
