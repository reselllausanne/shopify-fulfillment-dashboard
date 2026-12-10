import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { statusIsFresh } from "./stockxOpsAlerts";

describe("ops alerts: a past ETA is a delay only when the StockX status is fresh", () => {
  const now = Date.parse("2026-12-10T02:00:00Z");
  it("status refreshed within 48 h counts", () => {
    expect(statusIsFresh(new Date(now - 47 * 3600_000), now)).toBe(true);
    expect(statusIsFresh(new Date(now - 60_000).toISOString(), now)).toBe(true);
  });
  it("older or missing refresh is a stale status, not a delay", () => {
    expect(statusIsFresh(new Date(now - 49 * 3600_000), now)).toBe(false);
    expect(statusIsFresh(null, now)).toBe(false);
  });
});
