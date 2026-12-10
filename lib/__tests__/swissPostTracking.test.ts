import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const httpMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/swissPostHttp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/swissPostHttp")>();
  return { ...actual, swissPostHttpsJsonWithRetry: httpMock };
});

import { fetchSwissPostMailpieceEvents, fetchSwissPostMailpiecesById } from "@/lib/swissPost";
import { findSwissPostMailpiece, pickSwissPostMailpiece, swissPostMailpieceIds, toSwissPostMailpieceId } from "@/lib/swissPostTracking";

/**
 * Shapes from the Swiss Post "Track consignments" OpenAPI 0.85.0 (developer.apis.post.ch). The numbers and keys
 * are the examples of that documentation, not real parcels. Nothing here reaches the network.
 */
const ID = "991234561234567890";
const ID2 = "991234561234567891";

const res = (status: number, data: unknown) => ({ ok: status >= 200 && status < 300, status, data });
const mailpiece = (over: Record<string, unknown> = {}) => ({
  mailpieceKey: "abc-123",
  mailpieceId: ID,
  preOverLabellingMailpieceId: ID,
  type: "PARCEL",
  status: { status: "ON_GOING_DELIVERY", title: "En cours d'acheminement" },
  lastUpdateTimestamp: "2026-12-08T07:15:00.000+01:00",
  badges: [],
  attributes: { canInvestigationBeStarted: false },
  ...over,
});
const list = (...mailpieces: unknown[]) => ({ mailpieces, _metadata: { limit: 20, offset: 0, totalCount: mailpieces.length, hasMore: false } });

describe("parcel numbers as the tracking API wants them", () => {
  it("drops dots, spaces and dashes, keeps domestic and international numbers", () => {
    expect(toSwissPostMailpieceId("99.12.345612.34567890")).toBe(ID);
    expect(toSwissPostMailpieceId(` ${ID} `)).toBe(ID);
    expect(toSwissPostMailpieceId("rr 123 456 789 ch")).toBe("RR123456789CH");
  });
  it("refuses what is not a parcel number", () => {
    expect(toSwissPostMailpieceId("1Z999AA10123456784")).toBeNull();
    expect(toSwissPostMailpieceId("99601234561234")).toBeNull();
    expect(toSwissPostMailpieceId("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB")).toBeNull();
    expect(toSwissPostMailpieceId("")).toBeNull();
    expect(toSwissPostMailpieceId(null)).toBeNull();
    expect(toSwissPostMailpieceId(991234561234567890)).toBeNull();
  });
  it("lists each number once, in order", () => {
    expect(swissPostMailpieceIds([ID, "99.12.345612.34567890", null, "", ID2, "garbage"])).toEqual([ID, ID2]);
  });
});

describe("the mailpiece of a search answer", () => {
  it("gives the key and the status Swiss Post lists for the number", () => {
    expect(pickSwissPostMailpiece(list(mailpiece()), ID)).toEqual({
      mailpieceKey: "abc-123",
      mailpieceId: ID,
      status: "ON_GOING_DELIVERY",
      statusTitle: "En cours d'acheminement",
      lastUpdateAt: "2026-12-08T07:15:00.000+01:00",
    });
  });
  it("prefers the mailpiece carrying the very number, then the one we sent, then the latest updated", () => {
    const other = mailpiece({ mailpieceKey: "abc-other", mailpieceId: ID2, preOverLabellingMailpieceId: ID2, lastUpdateTimestamp: "2026-12-09T10:00:00.000+01:00" });
    expect(pickSwissPostMailpiece(list(other, mailpiece()), ID)?.mailpieceKey).toBe("abc-123");
    const relabelled = mailpiece({ mailpieceKey: "abc-relabelled", mailpieceId: ID2, preOverLabellingMailpieceId: ID });
    expect(pickSwissPostMailpiece(list(other, relabelled), ID)?.mailpieceKey).toBe("abc-relabelled");
    const ours = mailpiece({ mailpieceKey: "abc-ours", attributes: { canInvestigationBeStarted: false, userIsSender: true }, lastUpdateTimestamp: "2026-12-01T10:00:00.000+01:00" });
    const later = mailpiece({ mailpieceKey: "abc-later", lastUpdateTimestamp: "2026-12-09T10:00:00.000+01:00" });
    expect(pickSwissPostMailpiece(list(later, ours), ID)?.mailpieceKey).toBe("abc-ours");
    const old = mailpiece({ mailpieceKey: "abc-old", lastUpdateTimestamp: "2024-03-02T10:00:00.000+01:00" });
    expect(pickSwissPostMailpiece(list(old, later), ID)?.mailpieceKey).toBe("abc-later");
  });
  it("has nothing to give without a list or without a key", () => {
    expect(pickSwissPostMailpiece(list(), ID)).toBeNull();
    expect(pickSwissPostMailpiece(list(mailpiece({ mailpieceKey: "" })), ID)).toBeNull();
    expect(pickSwissPostMailpiece({ status: { status: "DELIVERED" } }, ID)).toBeNull();
    expect(pickSwissPostMailpiece(null, ID)).toBeNull();
  });
});

describe("searching our numbers", () => {
  it("does not ask Swiss Post without a parcel number", async () => {
    const search = vi.fn();
    expect(await findSwissPostMailpiece([null, "", "JJD000390007744213"], search)).toMatchObject({ ok: false, why: "NO_NUMBER" });
    expect(search).not.toHaveBeenCalled();
  });
  it("moves on after a refused or unknown number, stops on anything else", async () => {
    const found = await findSwissPostMailpiece([ID, ID2], async (id) => (id === ID ? res(404, { status: 404, detail: "The mailpiece could not be found." }) : res(200, list(mailpiece({ mailpieceId: ID2 })))));
    expect(found).toMatchObject({ ok: true, mailpieceId: ID2, mailpiece: { mailpieceKey: "abc-123" } });
    const refused = await findSwissPostMailpiece([ID, ID2], async () => res(400, { status: 400, detail: "Invalid mailpieceId" }));
    expect(refused).toMatchObject({ ok: false, why: "REFUSED", mailpieceId: ID2, status: 400 });
    const search = vi.fn(async () => res(500, ""));
    expect(await findSwissPostMailpiece([ID, ID2], search)).toMatchObject({ ok: false, why: "HTTP", status: 500 });
    expect(search).toHaveBeenCalledTimes(1);
  });
  it("stops at once on a 429 and keeps its Retry-After for the caller", async () => {
    const search = vi.fn(async () => ({ ...res(429, { status: 429, detail: "Too Many Requests" }), retryAfter: "60" }));
    expect(await findSwissPostMailpiece([ID, ID2], search)).toMatchObject({ ok: false, why: "HTTP", status: 429, mailpieceId: ID, retryAfter: "60" });
    expect(search).toHaveBeenCalledTimes(1);
  });
  it("calls an empty list unknown and an odd success unreadable", async () => {
    expect(await findSwissPostMailpiece([ID], async () => res(200, list()))).toMatchObject({ ok: false, why: "UNKNOWN", mailpieceId: ID });
    expect(await findSwissPostMailpiece([ID], async () => res(200, { status: { status: "DELIVERED" } }))).toMatchObject({ ok: false, why: "UNREADABLE" });
    expect(await findSwissPostMailpiece([ID], async () => res(200, list({ mailpieceId: ID })))).toMatchObject({ ok: false, why: "UNREADABLE" });
  });
});

describe("tracking client requests", () => {
  const sent: Array<Record<string, any>> = [];

  beforeEach(() => {
    sent.length = 0;
    httpMock.mockReset();
    httpMock.mockImplementation(async (opts: Record<string, any>) => {
      sent.push(opts);
      return opts.label === "token" ? res(200, { access_token: "tok", expires_in: 300 }) : res(200, list());
    });
    vi.stubEnv("SWISS_POST_TRACKING_CLIENT_ID", "tracking-id");
    vi.stubEnv("SWISS_POST_TRACKING_CLIENT_SECRET", "tracking-secret");
    vi.stubEnv("SWISS_POST_TRACKING_ENDPOINT", undefined);
    vi.stubEnv("SWISS_POST_TRACKING_SCOPE", undefined);
    vi.stubEnv("SWISS_POST_TOKEN_URL", undefined);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("searches a parcel number with the tracking scope, without dots, in French", async () => {
    await fetchSwissPostMailpiecesById("99.12.345612.34567890", "fr");
    const token = sent.find((o) => o.label === "token");
    const call = sent.find((o) => o.label === "tracking");
    expect(String(token?.body)).toContain("scope=MYSB_MAILPIECE_TRACKING_B2B_READ");
    expect(call).toMatchObject({ method: "GET", url: `https://mysb.apis.post.ch/logistics/mailpiece/tracking/business/v1/mailpieces/?mailpieceId=${ID}` });
    expect(call?.headers).toMatchObject({ accept: "application/json", "accept-language": "fr", authorization: "Bearer tok" });
  });

  it("hands a 429 and its Retry-After up to the caller", async () => {
    httpMock.mockImplementation(async (opts: Record<string, any>) =>
      opts.label === "token" ? res(200, { access_token: "tok", expires_in: 300 }) : { ...res(429, { status: 429, detail: "Too Many Requests" }), retryAfter: "60" }
    );
    expect(await fetchSwissPostMailpiecesById(ID, "fr")).toMatchObject({ ok: false, status: 429, retryAfter: "60" });
  });

  it("asks the events with Swiss Post's key", async () => {
    await fetchSwissPostMailpieceEvents("abc-123", "fr");
    expect(sent.find((o) => o.label === "tracking")?.url).toBe("https://mysb.apis.post.ch/logistics/mailpiece/tracking/business/v1/mailpieces/abc-123/events/");
  });
});
