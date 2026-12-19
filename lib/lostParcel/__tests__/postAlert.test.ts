import { describe, expect, it } from "vitest";
import { latestPostStatus, postAlertOf } from "../postAlertRules";

const now = new Date("2026-12-14T10:00:00Z");
const s = (status: string, lastUpdateAt: string) => ({ status, title: status, lastUpdateAt });

describe("postAlertOf", () => {
  it("says nothing for a delivered or a moving parcel", () => {
    expect(postAlertOf(s("DELIVERED", "2026-12-01T10:00:00Z"), new Date("2026-12-01"), now)).toBeNull();
    expect(postAlertOf(s("ON_GOING_DELIVERY", "2026-12-11T10:00:00Z"), new Date("2026-12-01"), now)).toBeNull();
  });
  it("flags silent, never posted, uncollected and returned parcels", () => {
    expect(postAlertOf(s("ON_GOING_DELIVERY", "2026-12-07T10:00:00Z"), new Date("2026-12-01"), now)?.kind).toBe("STUCK");
    expect(postAlertOf(null, new Date("2026-12-07"), now)?.kind).toBe("NOT_POSTED");
    expect(postAlertOf(s("WAITING_FOR_PICKUP", "2026-12-07T10:00:00Z"), new Date("2026-12-01"), now)?.kind).toBe("PICKUP");
    expect(postAlertOf(s("RETURNED", "2026-12-14T09:00:00Z"), new Date("2026-12-10"), now)?.kind).toBe("RETURNED");
  });
  it("a parcel delivered, then on the move again under the same number, is a return (2026-12-15, 996015781700009594)", () => {
    const st = latestPostStatus([
      { status: "DELIVERED", title: "Distribué", lastUpdateAt: "2026-12-01T10:18:47Z" },
      { status: "ON_GOING_DELIVERY", title: "En déplacement", lastUpdateAt: "2026-12-02T18:15:15Z" },
    ]);
    expect(st).toMatchObject({ status: "ON_GOING_DELIVERY", sentBack: true });
    expect(postAlertOf(st, new Date("2026-11-24"), new Date("2026-12-15"))?.kind).toBe("RETURNED");
    expect(latestPostStatus([{ status: "DELIVERED", title: null, lastUpdateAt: "2026-12-01T10:00:00Z" }]).sentBack).toBeUndefined();
  });
});

describe("post alerts with the departure scan", () => {
  const now = new Date("2026-12-22T10:00:00Z");
  it("a labelled parcel never scanned at the door is its own alert after one business day", () => {
    const a = postAlertOf(null, new Date("2026-12-18T10:00:00Z"), now, { handedOverAt: null, watched: true });
    expect(a?.kind).toBe("NOT_HANDED_OVER");
    expect(postAlertOf(null, new Date("2026-12-22T08:00:00Z"), now, { handedOverAt: null, watched: true })).toBeNull();
  });
  it("counts « never received by La Poste » from the hand-over, not the label", () => {
    // Label on the 16th, handed over on the 18th: 2 business days by the 22nd (21, 22) → not yet.
    expect(postAlertOf(null, new Date("2026-12-16T10:00:00Z"), now, { handedOverAt: new Date("2026-12-18T15:00:00Z"), watched: true })).toBeNull();
    expect(postAlertOf(null, new Date("2026-12-16T10:00:00Z"), now, { handedOverAt: new Date("2026-12-17T15:00:00Z"), watched: true })?.kind).toBe("NOT_POSTED");
  });
  it("parcels from before the door existed keep the old rule", () => {
    expect(postAlertOf(null, new Date("2026-12-10T10:00:00Z"), now, { handedOverAt: null, watched: false })?.kind).toBe("NOT_POSTED");
  });
});
