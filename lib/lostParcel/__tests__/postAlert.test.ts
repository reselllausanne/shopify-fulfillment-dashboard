import { describe, expect, it } from "vitest";
import { postAlertOf } from "../postAlertRules";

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
});
