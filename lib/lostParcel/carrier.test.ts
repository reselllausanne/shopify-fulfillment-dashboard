import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PAUSE_MS,
  MAX_PAUSE_MS,
  SYSTEMIC_FAILURES,
  classifyTrackingError,
  classifyTrackingFailure,
  pauseUntil,
  readSwissPostParcel,
  retryAfterUntil,
  type CarrierFetch,
} from "./carrier";

/**
 * Answers shaped like the Swiss Post "Track consignments" OpenAPI 0.85.0 (developer.apis.post.ch): MailpieceList
 * for GET /mailpieces/?mailpieceId=, MailpieceEventList for /mailpieces/{mailpieceKey}/events/, ProblemDetail for
 * the errors. The numbers and keys are the examples of that documentation, not real parcels.
 */
const ID = "991234561234567890";
const ID2 = "991234561234567891";

type Res = { ok: boolean; status: number; data: unknown; retryAfter?: string | null };
const res = (status: number, data: unknown): Res => ({ ok: status >= 200 && status < 300, status, data });
const problem = (status: number, detail: string) => res(status, { type: "about:blank", title: "Error", status, detail });
/** A 429 as the HTTP layer hands it up (lib/swissPostHttp.ts): the Retry-After header as sent. */
const tooMany = (retryAfter: string | null): Res => ({ ...problem(429, "Too Many Requests"), retryAfter });

const mailpiece = (over: Record<string, unknown> = {}) => ({
  mailpieceKey: "abc-123",
  mailpieceId: ID,
  preOverLabellingMailpieceId: ID,
  type: "PARCEL",
  product: { code: "PRI", name: "PostPac Priority" },
  status: { status: "ON_GOING_DELIVERY", title: "En cours d'acheminement" },
  lastUpdateTimestamp: "2026-12-08T07:15:00.000+01:00",
  badges: [],
  attributes: { canInvestigationBeStarted: false, userIsSender: true },
  ...over,
});
const list = (...mailpieces: unknown[]) => res(200, { mailpieces, _metadata: { limit: 20, offset: 0, totalCount: mailpieces.length, hasMore: false } });
const event = (timestamp: string, title: string, city = "Daillens") => ({ timestamp, location: { zipCode: "130300", city, country: "CH" }, code: "4000", title });
const events = (...list: unknown[]) => res(200, { events: list });

const fakeApi = (search: Record<string, Res>, eventsByKey: Record<string, Res> = {}) => {
  const api = {
    search: vi.fn(async (id: string) => search[id] ?? problem(404, "The mailpiece could not be found.")),
    events: vi.fn(async (key: string) => eventsByKey[key] ?? res(500, { message: "boom" })),
  } satisfies CarrierFetch;
  return api;
};

describe("why a tracking answer is not a reading", () => {
  it("calls a 400 a refused number", () => {
    const f = classifyTrackingFailure(400, { message: "MailpieceKey decode failed" });
    expect(f.reason).toBe("KEY_REJECTED");
    expect(f.message).toContain("La Poste refuse le numéro de suivi");
    expect(f.message).toContain("MailpieceKey decode failed");
  });
  it("tells access, unknown parcel and outage apart", () => {
    expect(classifyTrackingFailure(401, null).reason).toBe("ACCESS_DENIED");
    expect(classifyTrackingFailure(403, "forbidden").reason).toBe("ACCESS_DENIED");
    expect(classifyTrackingFailure(404, {}).reason).toBe("NOT_FOUND");
    expect(classifyTrackingFailure(502, "bad gateway").reason).toBe("ERROR");
  });
  it("reads the client's exceptions", () => {
    expect(classifyTrackingError(new Error("Missing SWISS_POST_TRACKING_CLIENT_ID or SWISS_POST_TRACKING_CLIENT_SECRET")).reason).toBe("NOT_CONFIGURED");
    expect(classifyTrackingError(new Error('Swiss Post token error 400: {"error":"invalid_scope"}')).reason).toBe("ACCESS_DENIED");
    expect(classifyTrackingError(new Error("Swiss Post API unreachable (connect timeout)")).reason).toBe("ERROR");
  });
});

describe("too many requests (429)", () => {
  it("is a failure of its own, never counted with the access failures", () => {
    expect(classifyTrackingFailure(429, { detail: "Too Many Requests" })).toMatchObject({ reason: "RATE_LIMITED", message: expect.stringContaining("La Poste demande de ralentir") });
    expect(classifyTrackingError(new Error('Swiss Post token error 429: {"error":"too_many_requests"}')).reason).toBe("RATE_LIMITED");
    expect(SYSTEMIC_FAILURES).not.toContain("RATE_LIMITED");
  });

  it("on the search: stops at once, never tries the next number, keeps the Retry-After", async () => {
    const api = fakeApi({ [ID]: tooMany("120"), [ID2]: list(mailpiece({ mailpieceId: ID2 })) });
    const r = await readSwissPostParcel([ID, ID2], api);
    expect(r).toEqual({ ok: false, reason: "RATE_LIMITED", message: expect.stringContaining("HTTP 429"), retryAfter: "120" });
    expect(api.search).toHaveBeenCalledTimes(1);
    expect(api.events).not.toHaveBeenCalled();
  });

  it("on the events: keeps the Retry-After too, an HTTP date as well as seconds", async () => {
    const date = "Thu, 10 Dec 2026 09:30:00 GMT";
    const r = await readSwissPostParcel([ID], fakeApi({ [ID]: list(mailpiece()) }, { "abc-123": tooMany(date) }));
    expect(r).toMatchObject({ ok: false, reason: "RATE_LIMITED", retryAfter: date });
    const bare = await readSwissPostParcel([ID], fakeApi({ [ID]: tooMany(null) }));
    expect(bare).toMatchObject({ ok: false, reason: "RATE_LIMITED", retryAfter: null });
  });

  it("reads Retry-After as seconds or as an HTTP date", () => {
    const at = new Date("2026-12-10T08:30:00Z");
    expect(retryAfterUntil("120", at)?.toISOString()).toBe("2026-12-10T08:32:00.000Z");
    expect(retryAfterUntil(" 0 ", at)?.toISOString()).toBe("2026-12-10T08:30:00.000Z");
    expect(retryAfterUntil("Thu, 10 Dec 2026 09:30:00 GMT", at)?.toISOString()).toBe("2026-12-10T09:30:00.000Z");
    expect(retryAfterUntil("", at)).toBeNull();
    expect(retryAfterUntil(null, at)).toBeNull();
    expect(retryAfterUntil("soon", at)).toBeNull();
  });

  it("pauses as long as Swiss Post says, an hour when it says nothing, never in the past, a week at most", () => {
    const at = new Date("2026-12-10T08:30:00Z");
    expect(pauseUntil("600", at).toISOString()).toBe("2026-12-10T08:40:00.000Z");
    expect(pauseUntil(null, at).getTime()).toBe(at.getTime() + DEFAULT_PAUSE_MS);
    expect(pauseUntil("soon", at).getTime()).toBe(at.getTime() + DEFAULT_PAUSE_MS);
    expect(pauseUntil("Wed, 09 Dec 2026 08:00:00 GMT", at).toISOString()).toBe(at.toISOString());
    expect(pauseUntil(String(30 * 86_400), at).getTime()).toBe(at.getTime() + MAX_PAUSE_MS);
  });
});

describe("reading one parcel", () => {
  it("finds the parcel by its number, then reads its newest scan with Swiss Post's key", async () => {
    const api = fakeApi(
      { [ID]: list(mailpiece()) },
      { "abc-123": events(event("2026-12-07T18:42:10.000+01:00", "Tri"), event("2026-12-08T07:15:00.000+01:00", "Arrivée au centre colis", "Lausanne")) }
    );
    const r = await readSwissPostParcel([ID], api);
    expect(r).toEqual({
      ok: true,
      key: ID,
      mailpieceKey: "abc-123",
      status: "ON_GOING_DELIVERY",
      statusText: "En cours d'acheminement",
      lastScanAt: new Date("2026-12-08T06:15:00.000Z"),
      lastScanText: "Arrivée au centre colis (Lausanne)",
    });
    expect(api.search).toHaveBeenCalledWith(ID);
    // The events are asked with the mailpieceKey, never with the number on the label (400 "MailpieceKey decode failed").
    expect(api.events).toHaveBeenCalledWith("abc-123");
    expect(api.events).not.toHaveBeenCalledWith(ID);
  });

  it("asks only once for a delivered parcel: the search already gives its status", async () => {
    const api = fakeApi({ [ID]: list(mailpiece({ status: { status: "DELIVERED", title: "Distribué", deliveredTimestamp: "2026-12-08T10:12:00.000+01:00" } })) });
    const r = await readSwissPostParcel([ID], api);
    expect(r).toMatchObject({ ok: true, key: ID, mailpieceKey: "abc-123", status: "DELIVERED", statusText: "Distribué", lastScanAt: null });
    expect(api.search).toHaveBeenCalledTimes(1);
    expect(api.events).not.toHaveBeenCalled();
  });

  it("asks for each parcel number once, without dots, and never sends what is not a number", async () => {
    const api = fakeApi({});
    const r = await readSwissPostParcel([ID, "99.12.345612.34567890", " ", null, "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"], api);
    expect(r).toMatchObject({ ok: false, reason: "NOT_FOUND" });
    expect(SYSTEMIC_FAILURES).toContain("NOT_FOUND");
    expect(SYSTEMIC_FAILURES).not.toContain("NO_NUMBER");
    expect(api.search).toHaveBeenCalledTimes(1);
    expect(api.search).toHaveBeenCalledWith(ID);
  });

  it("uses the second number when Swiss Post does not know the first (404 or an empty list)", async () => {
    const api = fakeApi({ [ID]: list(), [ID2]: list(mailpiece({ mailpieceKey: "abc-124", mailpieceId: ID2, status: { status: "NOT_YET_SENT" } })) }, { "abc-124": events() });
    const r = await readSwissPostParcel([ID, ID2], api);
    expect(r).toMatchObject({ ok: true, key: ID2, mailpieceKey: "abc-124", status: "NOT_YET_SENT", lastScanAt: null });
    const unknownFirst = fakeApi({ [ID2]: list(mailpiece({ mailpieceId: ID2, status: { status: "DELIVERED" } })) });
    expect(await readSwissPostParcel([ID, ID2], unknownFirst)).toMatchObject({ ok: true, key: ID2, status: "DELIVERED" });
  });

  it("says which number Swiss Post does not know", async () => {
    const r = await readSwissPostParcel([ID], fakeApi({}));
    expect(r).toMatchObject({ ok: false, reason: "NOT_FOUND" });
    if (!r.ok) expect(r.message).toBe(`colis inconnu de La Poste (${ID}, HTTP 404)`);
  });

  it("moves on after a refused number, and calls it refused when every number is", async () => {
    const api = fakeApi({ [ID]: problem(400, "Invalid mailpieceId"), [ID2]: problem(400, "Invalid mailpieceId") });
    const r = await readSwissPostParcel([ID, ID2], api);
    expect(r).toMatchObject({ ok: false, reason: "KEY_REJECTED" });
    expect(api.search).toHaveBeenCalledTimes(2);
  });

  it("stops at once on an access problem", async () => {
    const api = fakeApi({ [ID]: problem(403, "Forbidden"), [ID2]: list(mailpiece({ mailpieceId: ID2, status: { status: "DELIVERED" } })) });
    const r = await readSwissPostParcel([ID, ID2], api);
    expect(r).toMatchObject({ ok: false, reason: "ACCESS_DENIED" });
    expect(api.search).toHaveBeenCalledTimes(1);
  });

  it("takes the latest of several parcels that carried the same number", async () => {
    const old = mailpiece({ mailpieceKey: "abc-old", status: { status: "DELIVERED" }, lastUpdateTimestamp: "2024-03-02T10:00:00.000+01:00" });
    const recent = mailpiece({ mailpieceKey: "abc-new", lastUpdateTimestamp: "2026-12-08T07:15:00.000+01:00" });
    const api = fakeApi({ [ID]: list(old, recent) }, { "abc-new": events(event("2026-12-08T07:15:00.000+01:00", "Tri")) });
    expect(await readSwissPostParcel([ID], api)).toMatchObject({ ok: true, mailpieceKey: "abc-new", status: "ON_GOING_DELIVERY" });
  });

  it("does not take an answer without a status for a reading: a delivered parcel would look lost", async () => {
    const api = fakeApi({ [ID]: list(mailpiece({ status: { title: "Distribué" } })) }, { "abc-123": events(event("2026-12-01T10:00:00.000+01:00", "Distribué")) });
    const r = await readSwissPostParcel([ID], api);
    expect(r).toMatchObject({ ok: false, reason: "NO_STATUS" });
    if (!r.ok) expect(r.message).toContain("sans statut");
    expect(api.events).not.toHaveBeenCalled();
  });

  it("calls unreadable an answer that is not a list of mailpieces with a key, and stops there", async () => {
    // The shape the detail call was expected to give: no `mailpieces`, no key.
    const notAList = fakeApi({ [ID]: res(200, { status: { status: "DELIVERED" } }), [ID2]: list(mailpiece({ mailpieceId: ID2 })) });
    expect(await readSwissPostParcel([ID, ID2], notAList)).toMatchObject({ ok: false, reason: "NO_STATUS" });
    expect(notAList.search).toHaveBeenCalledTimes(1);
    const noKey = fakeApi({ [ID]: list(mailpiece({ mailpieceKey: undefined })) });
    expect(await readSwissPostParcel([ID], noKey)).toMatchObject({ ok: false, reason: "NO_STATUS" });
    expect(await readSwissPostParcel([ID], fakeApi({ [ID]: res(200, null) }))).toMatchObject({ ok: false, reason: "NO_STATUS" });
  });

  it("says unreadable, not silent, when the events cannot be read", async () => {
    const api = fakeApi({ [ID]: list(mailpiece()) }, { "abc-123": res(503, "maintenance") });
    expect(await readSwissPostParcel([ID], api)).toMatchObject({ ok: false, reason: "ERROR" });
    // A success that is not a list of events is not "never scanned" either.
    const odd = fakeApi({ [ID]: list(mailpiece()) }, { "abc-123": res(200, { items: [] }) });
    expect(await readSwissPostParcel([ID], odd)).toMatchObject({ ok: false, reason: "NO_STATUS" });
  });

  it("reads an empty list of events as a parcel never scanned", async () => {
    const api = fakeApi({ [ID]: list(mailpiece({ status: { status: "NOT_YET_SENT", title: "Annoncé" } })) }, { "abc-123": events() });
    expect(await readSwissPostParcel([ID], api)).toMatchObject({ ok: true, status: "NOT_YET_SENT", lastScanAt: null, lastScanText: null });
  });

  it("does not call never scanned a parcel Swiss Post says is on its way: no event there is an incomplete answer", async () => {
    // Read as "never scanned", it would be silent since its departure and look lost after 3 business days.
    for (const status of ["ON_GOING_DELIVERY", "CUSTOMS"]) {
      const r = await readSwissPostParcel([ID], fakeApi({ [ID]: list(mailpiece({ status: { status } })) }, { "abc-123": events() }));
      expect(r).toMatchObject({ ok: false, reason: "NO_STATUS" });
      if (!r.ok) expect(r.message).toContain(`statut ${status} sans aucun événement`);
    }
  });

  it("does not call never scanned events whose time cannot be read", async () => {
    const undated = { eventTimestamp: "2026-12-08T07:15:00.000+01:00", code: "4000", title: "Tri" };
    for (const status of ["ON_GOING_DELIVERY", "NOT_YET_SENT"]) {
      const r = await readSwissPostParcel([ID], fakeApi({ [ID]: list(mailpiece({ status: { status } })) }, { "abc-123": events(undated) }));
      expect(r).toMatchObject({ ok: false, reason: "NO_STATUS" });
      if (!r.ok) expect(r.message).toContain("événements sans date lisible");
    }
  });

  it("names missing credentials", async () => {
    const api: CarrierFetch = {
      search: async () => {
        throw new Error("Missing SWISS_POST_TRACKING_CLIENT_ID or SWISS_POST_TRACKING_CLIENT_SECRET");
      },
      events: async () => res(200, { events: [] }),
    };
    expect(await readSwissPostParcel([ID], api)).toMatchObject({ ok: false, reason: "NOT_CONFIGURED" });
  });

  it("has nothing to ask without a parcel number", async () => {
    const api = fakeApi({});
    expect(await readSwissPostParcel([null, "", "1Z999AA10123456784"], api)).toMatchObject({ ok: false, reason: "NO_NUMBER", message: "aucun numéro de colis La Poste" });
    expect(api.search).not.toHaveBeenCalled();
  });
});
