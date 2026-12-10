/**
 * Swiss Post "Track consignments" API (Mailpiece Tracking Business REST API v1, OpenAPI 0.85.0 on
 * developer.apis.post.ch), the pure part: no network, no `process`.
 *
 * The API names a parcel two ways:
 * - the mailpiece ID: the number printed on the label, the one we store (the Barcode API's `identCode`, 18 digits
 *   starting with 99; an international number is 2 letters, 9 digits, 2 letters);
 * - the mailpieceKey: the API's own key, the only one `/mailpieces/{mailpieceKey}/detail` and
 *   `/mailpieces/{mailpieceKey}/events/` take. Given an identCode they answer 400 "MailpieceKey decode failed".
 *
 * `GET /mailpieces/?mailpieceId=<ID>` (same scope MYSB_MAILPIECE_TRACKING_B2B_READ) turns one into the other:
 * `{ mailpieces: [{ mailpieceKey, mailpieceId, status: { status, title, … }, lastUpdateTimestamp, … }], _metadata }`.
 * An ID is "usually unique but not granted" (Swiss Post's words): the list may hold more than one mailpiece.
 */

export type SwissPostMailpiece = {
  mailpieceKey: string;
  mailpieceId: string | null;
  /** NOT_YET_SENT, ON_GOING_DELIVERY, WAITING_FOR_PICKUP, DELIVERED, RETURNED, CUSTOMS */
  status: string | null;
  statusTitle: string | null;
  lastUpdateAt: string | null;
};

const DOMESTIC_ID = /^\d{18}$/;
const INTERNATIONAL_ID = /^[A-Z]{2}\d{9}[A-Z]{2}$/;

/** A parcel number the way the API wants it ("99.12.345612.34567890" gives "991234561234567890"), or null. */
export function toSwissPostMailpieceId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const compact = raw.replace(/[\s.\-]/g, "").toUpperCase();
  return DOMESTIC_ID.test(compact) || INTERNATIONAL_ID.test(compact) ? compact : null;
}

/** Each parcel number once, in order. Anything else (a barcode image, an empty field) is left out. */
export function swissPostMailpieceIds(values: ReadonlyArray<unknown>): string[] {
  const ids: string[] = [];
  for (const v of values) {
    const id = toSwissPostMailpieceId(v);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function listOf(data: unknown): unknown[] | null {
  const list = (data as { mailpieces?: unknown } | null)?.mailpieces;
  return Array.isArray(list) ? list : null;
}

function mailpieceOf(item: unknown): (SwissPostMailpiece & { ids: string[]; userIsSender: boolean }) | null {
  if (!item || typeof item !== "object") return null;
  const m = item as Record<string, unknown>;
  const mailpieceKey = str(m.mailpieceKey);
  if (!mailpieceKey) return null;
  const status = (m.status ?? null) as { status?: unknown; title?: unknown } | null;
  return {
    mailpieceKey,
    mailpieceId: str(m.mailpieceId),
    status: str(status?.status),
    statusTitle: str(status?.title),
    lastUpdateAt: str(m.lastUpdateTimestamp),
    ids: [m.mailpieceId, m.preOverLabellingMailpieceId, m.internationalMailpieceId].map(toSwissPostMailpieceId).filter((v): v is string => v !== null),
    userIsSender: (m.attributes as { userIsSender?: unknown } | null)?.userIsSender === true,
  };
}

const timeOf = (iso: string | null) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
};

/**
 * The mailpiece a search answer is about, or null when it lists none with a key. Several mailpieces for one ID:
 * the one carrying that very number (also before an over-labelling), then the one we sent, then the latest
 * updated (a number used again long ago belongs to a parcel long done).
 */
export function pickSwissPostMailpiece(data: unknown, mailpieceId: string): SwissPostMailpiece | null {
  const wanted = toSwissPostMailpieceId(mailpieceId);
  const all = (listOf(data) ?? []).map(mailpieceOf).filter((m): m is NonNullable<typeof m> => m !== null);
  if (all.length === 0) return null;
  const same = wanted ? all.filter((m) => m.ids.includes(wanted)) : [];
  const pool = same.length > 0 ? same : all;
  const best = [...pool].sort((a, b) => Number(b.userIsSender) - Number(a.userIsSender) || timeOf(b.lastUpdateAt) - timeOf(a.lastUpdateAt))[0];
  return { mailpieceKey: best.mailpieceKey, mailpieceId: best.mailpieceId, status: best.status, statusTitle: best.statusTitle, lastUpdateAt: best.lastUpdateAt };
}

export type MailpieceSearchResponse = { ok: boolean; status: number; data: unknown; /** Retry-After of a 429, as sent. */ retryAfter?: string | null };

/**
 * Why no mailpiece came out of a search:
 * - NO_NUMBER: nothing we hold is a parcel number, Swiss Post was not asked;
 * - REFUSED: the API refused the number (400);
 * - UNKNOWN: the API does not know it (404, or an empty list);
 * - UNREADABLE: a success whose content is not a list of mailpieces with a key;
 * - HTTP: anything else (too many requests, access refused, outage); a 429 keeps its Retry-After.
 */
export type MailpieceLookupFailure = "NO_NUMBER" | "REFUSED" | "UNKNOWN" | "UNREADABLE" | "HTTP";

export type MailpieceLookup =
  | { ok: true; mailpieceId: string; mailpiece: SwissPostMailpiece }
  | { ok: false; why: MailpieceLookupFailure; mailpieceId: string | null; status: number; data: unknown; retryAfter?: string | null };

/**
 * Searches our parcel numbers one after the other, each once, until Swiss Post knows one. A refused or unknown
 * number moves to the next; an unreadable answer, a 429 (too many requests), an access problem or an outage stops
 * at once (the next number would meet the same). Exceptions of `search` (no credentials, token refused, network)
 * are not caught.
 */
export async function findSwissPostMailpiece(
  numbers: ReadonlyArray<unknown>,
  search: (mailpieceId: string) => Promise<MailpieceSearchResponse>
): Promise<MailpieceLookup> {
  let failure: Extract<MailpieceLookup, { ok: false }> = { ok: false, why: "NO_NUMBER", mailpieceId: null, status: 0, data: null };
  for (const id of swissPostMailpieceIds(numbers)) {
    const res = await search(id);
    if (!res.ok) {
      const why: MailpieceLookupFailure = res.status === 400 ? "REFUSED" : res.status === 404 ? "UNKNOWN" : "HTTP";
      failure = { ok: false, why, mailpieceId: id, status: res.status, data: res.data };
      if (why === "HTTP") return { ...failure, retryAfter: res.retryAfter ?? null };
      continue;
    }
    const list = listOf(res.data);
    if (list === null) return { ok: false, why: "UNREADABLE", mailpieceId: id, status: res.status, data: res.data };
    if (list.length === 0) {
      failure = { ok: false, why: "UNKNOWN", mailpieceId: id, status: res.status, data: res.data };
      continue;
    }
    const mailpiece = pickSwissPostMailpiece(res.data, id);
    if (!mailpiece) return { ok: false, why: "UNREADABLE", mailpieceId: id, status: res.status, data: res.data };
    return { ok: true, mailpieceId: id, mailpiece };
  }
  return failure;
}
