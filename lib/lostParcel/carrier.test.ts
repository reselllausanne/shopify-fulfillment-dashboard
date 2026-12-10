import { describe, expect, it, vi } from "vitest";
import { classifyTrackingError, classifyTrackingFailure, readSwissPostParcel, type CarrierFetch } from "./carrier";

const res = (status: number, data: unknown) => ({ ok: status >= 200 && status < 300, status, data });

const fakeApi = (detail: Record<string, ReturnType<typeof res>>, events: Record<string, ReturnType<typeof res>> = {}) => {
  const api: CarrierFetch = {
    detail: vi.fn(async (key: string) => detail[key] ?? res(400, { message: "MailpieceKey decode failed" })),
    events: vi.fn(async (key: string) => events[key] ?? res(500, { message: "boom" })),
  };
  return api;
};

describe("why a tracking answer is not a reading", () => {
  it("calls the 400 of today a refused key", () => {
    const f = classifyTrackingFailure(400, { message: "MailpieceKey decode failed" });
    expect(f.reason).toBe("KEY_REJECTED");
    expect(f.message).toContain("La Poste refuse la clé de suivi");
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

describe("reading one parcel", () => {
  it("returns the status and the newest scan of a parcel on its way", async () => {
    const api = fakeApi(
      { "996012345612345678": res(200, { status: { status: "ON_GOING_DELIVERY", title: "En cours d'acheminement" } }) },
      { "996012345612345678": res(200, { events: [{ timestamp: "2026-12-07T08:00:00Z", title: "Tri" }, { timestamp: "2026-12-08T09:00:00Z", title: "Arrivée au centre colis" }] }) }
    );
    const r = await readSwissPostParcel(["996012345612345678"], api);
    expect(r).toEqual({
      ok: true,
      key: "996012345612345678",
      status: "ON_GOING_DELIVERY",
      statusText: "En cours d'acheminement",
      lastScanAt: new Date("2026-12-08T09:00:00Z"),
      lastScanText: "Arrivée au centre colis",
    });
  });

  it("does not ask for the events of a delivered parcel", async () => {
    const api = fakeApi({ K: res(200, { status: { status: "DELIVERED", title: "Distribué" } }) });
    const r = await readSwissPostParcel(["K"], api);
    expect(r).toMatchObject({ ok: true, status: "DELIVERED", lastScanAt: null });
    expect(api.events).not.toHaveBeenCalled();
  });

  it("tries every key we hold, once each, before giving up on a refused key", async () => {
    const api = fakeApi({});
    const r = await readSwissPostParcel(["996012345612345678", "996012345612345678", " ", null, "99.60.123456.12345678"], api);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("KEY_REJECTED");
    expect(api.detail).toHaveBeenCalledTimes(2);
  });

  it("uses the second key when the first is refused", async () => {
    const api = fakeApi({ GOOD: res(200, { status: { status: "NOT_YET_SENT" } }) }, { GOOD: res(200, { events: [] }) });
    const r = await readSwissPostParcel(["BAD", "GOOD"], api);
    expect(r).toMatchObject({ ok: true, key: "GOOD", status: "NOT_YET_SENT", lastScanAt: null });
  });

  it("stops at once on an access problem", async () => {
    const api = fakeApi({ A: res(403, { message: "forbidden" }), B: res(200, { status: { status: "DELIVERED" } }) });
    const r = await readSwissPostParcel(["A", "B"], api);
    expect(r).toMatchObject({ ok: false, reason: "ACCESS_DENIED" });
    expect(api.detail).toHaveBeenCalledTimes(1);
  });

  it("does not take an answer without a status for a reading: a delivered parcel would look lost", async () => {
    const api = fakeApi({ K: res(200, { state: "DELIVERED" }), E: res(200, null) }, { K: res(200, { events: [{ timestamp: "2026-12-01T10:00:00Z", title: "Distribué" }] }) });
    const r = await readSwissPostParcel(["K"], api);
    expect(r).toMatchObject({ ok: false, reason: "NO_STATUS" });
    if (!r.ok) expect(r.message).toContain("sans statut");
    expect(api.events).not.toHaveBeenCalled();
    expect(await readSwissPostParcel(["E"], api)).toMatchObject({ ok: false, reason: "NO_STATUS" });
  });

  it("says unreadable, not silent, when the events cannot be read", async () => {
    const api = fakeApi({ K: res(200, { status: { status: "ON_GOING_DELIVERY" } }) }, { K: res(503, "maintenance") });
    const r = await readSwissPostParcel(["K"], api);
    expect(r).toMatchObject({ ok: false, reason: "ERROR" });
  });

  it("names missing credentials", async () => {
    const api: CarrierFetch = {
      detail: async () => {
        throw new Error("Missing SWISS_POST_TRACKING_CLIENT_ID or SWISS_POST_TRACKING_CLIENT_SECRET");
      },
      events: async () => res(200, {}),
    };
    expect(await readSwissPostParcel(["K"], api)).toMatchObject({ ok: false, reason: "NOT_CONFIGURED" });
  });

  it("has nothing to read without a number", async () => {
    expect(await readSwissPostParcel([null, ""], fakeApi({}))).toMatchObject({ ok: false, reason: "NOT_FOUND" });
  });
});
