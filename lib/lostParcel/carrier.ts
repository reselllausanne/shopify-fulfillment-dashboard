import { fetchSwissPostMailpieceEvents, fetchSwissPostMailpiecesById } from "@/lib/swissPost";
import { findSwissPostMailpiece, type MailpieceLookup } from "@/lib/swissPostTracking";
import { isTerminalStatus, lastEvent } from "./stuck";

/**
 * What the carrier says about one parcel, read through the Swiss Post "Track consignments" API (lib/swissPost.ts,
 * scope MYSB_MAILPIECE_TRACKING_B2B_READ). Read-only, two GETs per parcel at most, one when the parcel is done:
 *   1. GET /mailpieces/?mailpieceId=<the number on the label>: Swiss Post's own key for the parcel (mailpieceKey)
 *      and its status. Until December 2026 the label number went straight to the detail call, which wants a
 *      mailpieceKey and answered 400 "MailpieceKey decode failed" to every parcel.
 *   2. GET /mailpieces/{mailpieceKey}/events/, only for a parcel not delivered: its newest scan.
 *
 * The answers are read as the OpenAPI schema describes them (lib/swissPostTracking.ts); no real answer has been
 * seen yet. An answer without a status is unreadable, never "stuck": without the status a delivered parcel,
 * silent since its delivery, would look lost.
 *
 * Swiss Post's fair use for this free API: no more requests for a delivered parcel, none after 10 days without a
 * new event, only real parcel numbers, never the same number twice within seconds, slow down when told to. Here
 * each number is asked once, only parcel numbers are sent, and a 429 (too many requests) is a failure of its own
 * that carries the Retry-After. The watch (scan.ts) keeps the rest: a delivered or returned parcel is never asked
 * again, a parcel without news for 10 days neither, and a 429 stops the whole pass until the time Swiss Post gave.
 */

export type CarrierFailure = "KEY_REJECTED" | "NOT_FOUND" | "NO_NUMBER" | "ACCESS_DENIED" | "NOT_CONFIGURED" | "NO_STATUS" | "RATE_LIMITED" | "ERROR";

export type CarrierReading = {
  ok: true;
  /** Our parcel number that Swiss Post knows (the number on the label, without dots). */
  key: string;
  /** Swiss Post's own key for that parcel, the one its detail and events calls take. */
  mailpieceKey: string;
  /** Swiss Post status: NOT_YET_SENT, ON_GOING_DELIVERY, CUSTOMS, WAITING_FOR_PICKUP, DELIVERED, RETURNED… */
  status: string | null;
  statusText: string | null;
  /** Newest carrier event; null when the carrier has none (or when the parcel is already delivered: not read). */
  lastScanAt: Date | null;
  lastScanText: string | null;
};

export type CarrierRead = CarrierReading | { ok: false; reason: CarrierFailure; message: string; /** RATE_LIMITED: the Retry-After Swiss Post sent, as sent. */ retryAfter?: string | null };

type TrackingResponse = { ok: boolean; status: number; data: unknown; retryAfter?: string | null };
export type CarrierFetch = {
  /** GET /mailpieces/?mailpieceId=: the mailpieces known under a parcel number. */
  search: (mailpieceId: string) => Promise<TrackingResponse>;
  /** GET /mailpieces/{mailpieceKey}/events/ */
  events: (mailpieceKey: string) => Promise<TrackingResponse>;
};

export const swissPostFetch: CarrierFetch = {
  search: (id) => fetchSwissPostMailpiecesById(id, "fr"),
  events: (key) => fetchSwissPostMailpieceEvents(key, "fr"),
};

export const FAILURE_WORD: Record<CarrierFailure, string> = {
  KEY_REJECTED: "La Poste refuse le numéro de suivi",
  NOT_FOUND: "colis inconnu de La Poste",
  NO_NUMBER: "aucun numéro de colis La Poste",
  ACCESS_DENIED: "accès à l'API de suivi La Poste refusé",
  NOT_CONFIGURED: "identifiants de l'API de suivi La Poste absents",
  NO_STATUS: "réponse de La Poste sans statut du colis",
  RATE_LIMITED: "La Poste demande de ralentir (trop de requêtes)",
  ERROR: "API de suivi La Poste en erreur",
};

/**
 * A failure that hits every parcel the same way: after a few in a row with no reading, a pass stops asking.
 * Every label we print is announced to Swiss Post, so parcel after parcel "unknown" means an access problem
 * (credentials not tied to our customer account), not lost numbers. A parcel without a number says nothing of that.
 * A 429 is not counted here: it stops the pass at once (scan.ts).
 */
export const SYSTEMIC_FAILURES: readonly CarrierFailure[] = ["KEY_REJECTED", "NOT_FOUND", "ACCESS_DENIED", "NOT_CONFIGURED", "NO_STATUS"];

/** Without a Retry-After, a 429 pauses the watch this long. */
export const DEFAULT_PAUSE_MS = 60 * 60_000;
/** A Retry-After beyond this is read as this: a garbled date must not switch the watch off for good. */
export const MAX_PAUSE_MS = 7 * 86_400_000;

/** Pure: the time a Retry-After names, read at `at`: seconds ("120") or an HTTP date. Null when absent or unreadable. */
export function retryAfterUntil(raw: string | null | undefined, at: Date): Date | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return new Date(at.getTime() + Number(text) * 1000);
  const t = Date.parse(text);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Pure: no request to Swiss Post before this time, after a 429 received at `at`. */
export function pauseUntil(retryAfter: string | null | undefined, at: Date): Date {
  const asked = retryAfterUntil(retryAfter, at);
  const until = asked ? Math.max(asked.getTime(), at.getTime()) : at.getTime() + DEFAULT_PAUSE_MS;
  return new Date(Math.min(until, at.getTime() + MAX_PAUSE_MS));
}

function messageOf(data: unknown): string {
  if (data === null || data === undefined || data === "") return "";
  if (typeof data === "string") return data.slice(0, 160);
  const d = data as Record<string, unknown>;
  const m = d.message ?? d.error_description ?? d.error ?? d.detail ?? d.title;
  return (typeof m === "string" ? m : JSON.stringify(data)).slice(0, 160);
}

/** Pure: why a tracking answer is not a reading. */
export function classifyTrackingFailure(status: number, data: unknown): { reason: CarrierFailure; message: string } {
  const text = messageOf(data);
  const reason: CarrierFailure =
    status === 429
      ? "RATE_LIMITED"
      : status === 400 || /decode|mailpiece ?key/i.test(text)
        ? "KEY_REJECTED"
        : status === 401 || status === 403
          ? "ACCESS_DENIED"
          : status === 404
            ? "NOT_FOUND"
            : "ERROR";
  return { reason, message: `${FAILURE_WORD[reason]} (HTTP ${status}${text ? ` : ${text}` : ""})` };
}

/** Pure: an exception from the tracking client (no credentials, token refused, network). */
export function classifyTrackingError(err: unknown): { reason: CarrierFailure; message: string } {
  const text = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  if (/^Missing SWISS_POST/i.test(text)) return { reason: "NOT_CONFIGURED", message: `${FAILURE_WORD.NOT_CONFIGURED} (${text})` };
  if (/token error 429/i.test(text)) return { reason: "RATE_LIMITED", message: `${FAILURE_WORD.RATE_LIMITED} (${text})` };
  if (/token error (400|401|403)|invalid_scope|invalid_client|unauthorized_client/i.test(text)) return { reason: "ACCESS_DENIED", message: `${FAILURE_WORD.ACCESS_DENIED} (${text})` };
  return { reason: "ERROR", message: `${FAILURE_WORD.ERROR} : ${text}` };
}

/** Pure: why a search by parcel number gave no mailpiece. */
export function classifyLookupFailure(lookup: Extract<MailpieceLookup, { ok: false }>): { reason: CarrierFailure; message: string } {
  if (lookup.why === "NO_NUMBER") return { reason: "NO_NUMBER", message: FAILURE_WORD.NO_NUMBER };
  if (lookup.why === "UNKNOWN") return { reason: "NOT_FOUND", message: `${FAILURE_WORD.NOT_FOUND} (${lookup.mailpieceId}, HTTP ${lookup.status})` };
  if (lookup.why === "UNREADABLE") return { reason: "NO_STATUS", message: `${FAILURE_WORD.NO_STATUS} (HTTP ${lookup.status} : pas de liste de colis avec une clé)` };
  return classifyTrackingFailure(lookup.status, lookup.data);
}

/** A failed read; a 429 keeps the Retry-After Swiss Post sent with it. */
function withRetryAfter(failure: { reason: CarrierFailure; message: string }, retryAfter: string | null | undefined): CarrierRead {
  return failure.reason === "RATE_LIMITED" ? { ok: false, ...failure, retryAfter: retryAfter ?? null } : { ok: false, ...failure };
}

/** The events of an events answer (`{ events: [...] }` or a bare list), or null when it holds no list. */
function eventListOf(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  const inner = (data as { events?: unknown } | null)?.events;
  return Array.isArray(inner) ? inner : null;
}

/**
 * Reads one parcel from the numbers we hold for it (label identCode, tracking number written with or without
 * dots). Each parcel number is searched once, until Swiss Post knows one; anything that is not a parcel number
 * (the barcode image of the label, an empty field) is never sent.
 */
export async function readSwissPostParcel(numbers: Array<string | null | undefined>, api: CarrierFetch = swissPostFetch): Promise<CarrierRead> {
  let lookup: MailpieceLookup;
  try {
    lookup = await findSwissPostMailpiece(numbers, api.search);
  } catch (err) {
    return { ok: false, ...classifyTrackingError(err) };
  }
  if (!lookup.ok) return withRetryAfter(classifyLookupFailure(lookup), lookup.retryAfter);
  const { mailpieceKey, status, statusTitle: statusText } = lookup.mailpiece;
  const key = lookup.mailpieceId;
  // No status, no verdict: delivered or lost cannot be told apart.
  if (!status) return { ok: false, reason: "NO_STATUS", message: `${FAILURE_WORD.NO_STATUS} (${key})` };
  if (isTerminalStatus(status)) return { ok: true, key, mailpieceKey, status, statusText, lastScanAt: null, lastScanText: null };
  let events: TrackingResponse;
  try {
    events = await api.events(mailpieceKey);
  } catch (err) {
    return { ok: false, ...classifyTrackingError(err) };
  }
  // Without the events the last scan is unknown: unreadable rather than a guess.
  if (!events.ok) return withRetryAfter(classifyTrackingFailure(events.status, events.data), events.retryAfter);
  // An answer that is not a list of events is not "never scanned": silent since the departure, it would look lost.
  const list = eventListOf(events.data);
  if (!list) return { ok: false, reason: "NO_STATUS", message: `${FAILURE_WORD.NO_STATUS} (HTTP ${events.status} : pas de liste d'événements)` };
  const last = lastEvent(events.data);
  if (!last) {
    // Events whose time cannot be read (a field named otherwise than in the schema) are not "never scanned" either.
    if (list.length > 0) return { ok: false, reason: "NO_STATUS", message: `${FAILURE_WORD.NO_STATUS} (HTTP ${events.status} : événements sans date lisible)` };
    // No event at all goes only with "not yet sent". A parcel Swiss Post says is on its way (or at customs) was
    // scanned: an empty list there is an incomplete answer, and read as "never scanned" it would look lost.
    if (status.toUpperCase() !== "NOT_YET_SENT") return { ok: false, reason: "NO_STATUS", message: `${FAILURE_WORD.NO_STATUS} (statut ${status} sans aucun événement)` };
  }
  return { ok: true, key, mailpieceKey, status, statusText, lastScanAt: last?.at ?? null, lastScanText: last?.text ?? null };
}
