import { describe, expect, it } from "vitest";
import { lineIsFulfilled, rebuyJobKey, rebuyWindowAllows } from "@/lib/stockxBuyer/rebuyWindow";

const DAY = 86_400_000;
const now = Date.parse("2026-11-29T14:00:00Z");

describe("rebuyJobKey", () => {
  it("changes with the cancelled StockX order number, so a second cancellation gets a new key", () => {
    const first = rebuyJobKey("shopify:123", "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", "01-ABC123");
    const second = rebuyJobKey("shopify:123", "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", "03-XYZ789");
    expect(first).toBe("shopify:123:rebuy:0f1e2d3c:01-ABC123");
    expect(second).not.toBe(first);
    expect(second.startsWith("shopify:123:rebuy:0f1e2d3c")).toBe(true);
  });
  it("tolerates a missing number and strips junk", () => {
    expect(rebuyJobKey("shopify:1", "abcdefgh-0000", null)).toBe("shopify:1:rebuy:abcdefgh");
    expect(rebuyJobKey("shopify:1", "abcdefgh-0000", " 01/AB C ")).toBe("shopify:1:rebuy:abcdefgh:01ABC");
  });
});

describe("rebuy window", () => {
  it("keeps an order inside 60 days", () => {
    const r = rebuyWindowAllows({ orderCreatedAt: now - 34 * DAY, cancelledAt: now - 10 * DAY, now });
    expect(r.ok).toBe(true);
  });

  it("keeps an old order whose StockX cancel is recent", () => {
    const r = rebuyWindowAllows({ orderCreatedAt: now - 90 * DAY, cancelledAt: now - 2 * DAY, now });
    expect(r).toEqual({ ok: true, reason: "cancel_in_window" });
  });

  it("drops a cancel older than the window and says why", () => {
    const r = rebuyWindowAllows({ orderCreatedAt: now - 90 * DAY, cancelledAt: now - 80 * DAY, now });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("window orderDays=90 cancelDays=80");
  });

  it("treats a fulfilled line as shipped and leaves a partial line open", () => {
    expect(lineIsFulfilled("fulfilled")).toBe(true);
    expect(lineIsFulfilled("FULFILLED")).toBe(true);
    expect(lineIsFulfilled("unfulfilled")).toBe(false);
    expect(lineIsFulfilled("partial")).toBe(false);
    expect(lineIsFulfilled(null)).toBe(false);
  });
});
