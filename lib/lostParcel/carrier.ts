import { fetchSwissPostMailpieceDetail, fetchSwissPostMailpieceEvents } from "@/lib/swissPost";
import { isTerminalStatus, lastEvent } from "./stuck";

/**
 * What the carrier says about one parcel, read through the Swiss Post business tracking API
 * (lib/swissPost.ts: /mailpieces/{mailpieceKey}/detail, then /events). Read-only: two GETs per parcel at most,
 * one when the parcel is already delivered.
 *
 * Known gap (December 2026): the API answers 400 "MailpieceKey decode failed" to the keys we hold. We store the
 * 18-digit identCode printed on the label; the API wants a mailpieceKey, and the call that turns one into the
 * other is not known yet. Such a parcel is "unreadable", never "stuck": no alert is raised without a carrier
 * reading, and the SAV screen says how many parcels could not be read and why.
 *
 * The answer's shape has never been seen for real (every call so far was refused): an answer without a status is
 * unreadable too. Without the status a delivered parcel, silent since its delivery, would look lost.
 */

export type CarrierFailure = "KEY_REJECTED" | "NOT_FOUND" | "ACCESS_DENIED" | "NOT_CONFIGURED" | "NO_STATUS" | "ERROR";

export type CarrierReading = {
  ok: true;
  /** The key the API accepted. */
  key: string;
  /** Swiss Post status: NOT_YET_SENT, ON_GOING_DELIVERY, CUSTOMS, WAITING_FOR_PICKUP, DELIVERED, RETURNED… */
  status: string | null;
  statusText: string | null;
  /** Newest carrier event; null when the carrier has none (or when the parcel is already delivered: not read). */
  lastScanAt: Date | null;
  lastScanText: string | null;
};

export type CarrierRead = CarrierReading | { ok: false; reason: CarrierFailure; message: string };

type TrackingResponse = { ok: boolean; status: number; data: unknown };
export type CarrierFetch = { detail: (key: string) => Promise<TrackingResponse>; events: (key: string) => Promise<TrackingResponse> };

export const swissPostFetch: CarrierFetch = {
  detail: (key) => fetchSwissPostMailpieceDetail(key, "fr"),
  events: (key) => fetchSwissPostMailpieceEvents(key, "fr"),
};

export const FAILURE_WORD: Record<CarrierFailure, string> = {
  KEY_REJECTED: "La Poste refuse la clé de suivi",
  NOT_FOUND: "colis inconnu de La Poste",
  ACCESS_DENIED: "accès à l'API de suivi La Poste refusé",
  NOT_CONFIGURED: "identifiants de l'API de suivi La Poste absents",
  NO_STATUS: "réponse de La Poste sans statut du colis",
  ERROR: "API de suivi La Poste en erreur",
};

/** A failure that hits every parcel the same way: after a few in a row with no reading, a pass stops asking. */
export const SYSTEMIC_FAILURES: readonly CarrierFailure[] = ["KEY_REJECTED", "ACCESS_DENIED", "NOT_CONFIGURED", "NO_STATUS"];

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
    status === 400 || /decode|mailpiece ?key/i.test(text) ? "KEY_REJECTED" : status === 401 || status === 403 ? "ACCESS_DENIED" : status === 404 ? "NOT_FOUND" : "ERROR";
  return { reason, message: `${FAILURE_WORD[reason]} (HTTP ${status}${text ? ` : ${text}` : ""})` };
}

/** Pure: an exception from the tracking client (no credentials, token refused, network). */
export function classifyTrackingError(err: unknown): { reason: CarrierFailure; message: string } {
  const text = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  if (/^Missing SWISS_POST/i.test(text)) return { reason: "NOT_CONFIGURED", message: `${FAILURE_WORD.NOT_CONFIGURED} (${text})` };
  if (/token error (400|401|403)|invalid_scope|invalid_client|unauthorized_client/i.test(text)) return { reason: "ACCESS_DENIED", message: `${FAILURE_WORD.ACCESS_DENIED} (${text})` };
  return { reason: "ERROR", message: `${FAILURE_WORD.ERROR} : ${text}` };
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Reads one parcel, trying each key we hold for it (label identCode, printed number, barcode) until the API
 * accepts one. A refused or unknown key moves to the next; an access problem or an outage stops at once.
 */
export async function readSwissPostParcel(keys: Array<string | null | undefined>, api: CarrierFetch = swissPostFetch): Promise<CarrierRead> {
  const candidates = [...new Set(keys.map((k) => String(k ?? "").trim()).filter(Boolean))];
  if (candidates.length === 0) return { ok: false, reason: "NOT_FOUND", message: "aucun numéro de colis" };
  let failure: { reason: CarrierFailure; message: string } | null = null;
  for (const key of candidates) {
    let detail: TrackingResponse;
    try {
      detail = await api.detail(key);
    } catch (err) {
      return { ok: false, ...classifyTrackingError(err) };
    }
    if (!detail.ok) {
      failure = classifyTrackingFailure(detail.status, detail.data);
      if (failure.reason === "KEY_REJECTED" || failure.reason === "NOT_FOUND") continue;
      return { ok: false, ...failure };
    }
    const s = (detail.data as { status?: { status?: unknown; title?: unknown } } | null)?.status;
    const status = str(s?.status);
    const statusText = str(s?.title);
    // No status, no verdict: delivered or lost cannot be told apart (unknown answer shape, empty answer).
    if (!status) return { ok: false, reason: "NO_STATUS", message: `${FAILURE_WORD.NO_STATUS} (HTTP ${detail.status})` };
    if (isTerminalStatus(status)) return { ok: true, key, status, statusText, lastScanAt: null, lastScanText: null };
    let events: TrackingResponse;
    try {
      events = await api.events(key);
    } catch (err) {
      return { ok: false, ...classifyTrackingError(err) };
    }
    // Without the events the last scan is unknown: unreadable rather than a guess.
    if (!events.ok) return { ok: false, ...classifyTrackingFailure(events.status, events.data) };
    const last = lastEvent(events.data);
    return { ok: true, key, status, statusText, lastScanAt: last?.at ?? null, lastScanText: last?.text ?? null };
  }
  return { ok: false, ...(failure ?? { reason: "ERROR" as const, message: FAILURE_WORD.ERROR }) };
}
