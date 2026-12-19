import { describe, expect, it } from "vitest";
import { applyReading, batches, isUndeliverableReturn, planPass, platformOf, readingsOf, stopReasonFor, undeliverableReturnId } from "../rules";

const DAY = 86_400_000;
const now = new Date("2026-12-16T18:00:00Z");
const row = (over: Partial<Parameters<typeof stopReasonFor>[0]> = {}) => ({
  key: "991234561234567890",
  shippedAt: new Date(now.getTime() - 3 * DAY),
  status: null as string | null,
  lastEventAt: null as Date | null,
  checkedAt: null as Date | null,
  stoppedAt: null as Date | null,
  ...over,
});

describe("stopReasonFor (Swiss Post fair use)", () => {
  it("asks at least once about a parcel never read", () => {
    expect(stopReasonFor(row(), now)).toBeNull();
  });
  it("never asks again after delivered or returned", () => {
    expect(stopReasonFor(row({ status: "DELIVERED", checkedAt: now }), now)).toBe("DELIVERED");
    expect(stopReasonFor(row({ status: "RETURNED", checkedAt: now }), now)).toBe("RETURNED");
  });
  it("stops after 10 days without news, 14 when waiting at a post office", () => {
    const old = new Date(now.getTime() - 11 * DAY);
    expect(stopReasonFor(row({ status: "ON_GOING_DELIVERY", checkedAt: now, lastEventAt: old, shippedAt: old }), now)).toBe("SILENT");
    expect(stopReasonFor(row({ status: "WAITING_FOR_PICKUP", checkedAt: now, lastEventAt: old, shippedAt: old }), now)).toBeNull();
    expect(stopReasonFor(row({ status: "WAITING_FOR_PICKUP", checkedAt: now, lastEventAt: new Date(now.getTime() - 15 * DAY), shippedAt: old }), now)).toBe("SILENT");
  });
  it("counts the silence from the departure when Swiss Post never gave an event", () => {
    expect(stopReasonFor(row({ checkedAt: now, shippedAt: new Date(now.getTime() - 12 * DAY) }), now)).toBe("SILENT");
    expect(stopReasonFor(row({ checkedAt: now, shippedAt: new Date(now.getTime() - 5 * DAY) }), now)).toBeNull();
  });
  it("drops a parcel sent more than 60 days ago", () => {
    expect(stopReasonFor(row({ shippedAt: new Date(now.getTime() - 61 * DAY) }), now)).toBe("TOO_OLD");
  });
});

describe("planPass", () => {
  it("splits ask and stop, never-read first, and respects the cap", () => {
    const a = row({ key: "a", checkedAt: new Date(now.getTime() - DAY) });
    const b = row({ key: "b" });
    const c = row({ key: "c", status: "DELIVERED", checkedAt: now });
    const d = row({ key: "d", stoppedAt: now });
    const plan = planPass([a, b, c, d], now, 10);
    expect(plan.ask.map((r) => r.key)).toEqual(["b", "a"]);
    expect(plan.stop).toEqual([{ row: c, reason: "DELIVERED" }]);
    expect(planPass([a, b], now, 1).ask.map((r) => r.key)).toEqual(["b"]);
  });
});

describe("batches", () => {
  it("cuts 50 a call", () => {
    const ids = Array.from({ length: 120 }, (_, i) => String(i));
    expect(batches(ids).map((b) => b.length)).toEqual([50, 50, 20]);
    expect(batches([])).toEqual([]);
  });
});

describe("readingsOf", () => {
  it("reads the Swiss Post list, the latest mailpiece of a number counts", () => {
    const data = {
      mailpieces: [
        { mailpieceId: "99.12.345612.34567890", status: { status: "DELIVERED", title: "Distribué" }, lastUpdateTimestamp: "2026-12-10T10:00:00Z" },
        { mailpieceId: "991234561234567890", status: { status: "ON_GOING_DELIVERY", title: "En cours" }, lastUpdateTimestamp: "2026-12-14T10:00:00Z" },
        { mailpieceId: "991111111111111111", status: { status: "RETURNED", title: "Retour à l'expéditeur" }, lastUpdateTimestamp: "2026-12-15T08:00:00Z" },
        { nothing: true },
      ],
    };
    const r = readingsOf(data);
    expect(r.get("991234561234567890")).toEqual({ status: "ON_GOING_DELIVERY", statusTitle: "En cours", lastEventAt: new Date("2026-12-14T10:00:00Z"), sentBack: true });
    expect(r.get("991111111111111111")?.status).toBe("RETURNED");
    expect(r.get("991111111111111111")?.sentBack).toBe(false);
    expect(readingsOf(null).size).toBe(0);
  });
});

describe("applyReading", () => {
  it("marks the first 'returned' and stops asking after a final status", () => {
    const a = applyReading(row({ status: "WAITING_FOR_PICKUP" }), { status: "RETURNED", statusTitle: "Retour", lastEventAt: new Date("2026-12-15T08:00:00Z"), sentBack: false }, now);
    expect(a.nowReturned).toBe(true);
    expect(a.stopReason).toBe("RETURNED");
    expect(a.stoppedAt).toEqual(now);
    const again = applyReading(row({ status: "RETURNED" }), { status: "RETURNED", statusTitle: "Retour", lastEventAt: null, sentBack: false }, now);
    expect(again.nowReturned).toBe(false);
  });
  it("a customer sending the parcel back is not an undeliverable parcel", () => {
    const a = applyReading(row({ status: "DELIVERED" }), { status: "RETURNED", statusTitle: "Retour", lastEventAt: null, sentBack: true }, now);
    expect(a.nowReturned).toBe(false);
  });
  it("only counts the check when Swiss Post does not know the number", () => {
    const a = applyReading(row({ status: "ON_GOING_DELIVERY", lastEventAt: new Date("2026-12-14T10:00:00Z") }), null, now);
    expect(a).toMatchObject({ status: "ON_GOING_DELIVERY", lastEventAt: new Date("2026-12-14T10:00:00Z"), checkedAt: now, stoppedAt: null, nowReturned: false });
  });
});

describe("return file identity", () => {
  it("one platform per channel, one id per parcel", () => {
    expect(platformOf("SHOPIFY")).toBe("shopify");
    expect(platformOf("GALAXUS_DIRECT")).toBe("galaxus");
    expect(platformOf("GALAXUS_WAREHOUSE")).toBe("galaxus");
    expect(platformOf("DECATHLON")).toBe("decathlon");
    expect(undeliverableReturnId("991234561234567890")).toBe("undeliverable:991234561234567890");
    expect(isUndeliverableReturn({ externalReturnId: "undeliverable:x", rawJson: null })).toBe(true);
    expect(isUndeliverableReturn({ externalReturnId: "gid://shopify/Return/1", rawJson: { kind: "UNDELIVERABLE" } })).toBe(true);
    expect(isUndeliverableReturn({ externalReturnId: "gid://shopify/Return/1", rawJson: {} })).toBe(false);
  });
});
