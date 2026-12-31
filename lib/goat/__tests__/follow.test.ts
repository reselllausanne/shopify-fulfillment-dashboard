import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/orderbook/book", () => ({}));
vi.mock("../link", () => ({ linkGoatPurchase: vi.fn() }));
const { goatReadDue } = await import("../follow");

describe("goatReadDue", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();

  it("reads once a day, and waits 6 h after a failure", () => {
    expect(goatReadDue(now, {})).toBe(true);
    expect(goatReadDue(now, { lastOkAt: ago(2), lastTryAt: ago(2) })).toBe(false);
    expect(goatReadDue(now, { lastOkAt: ago(25), lastTryAt: ago(25) })).toBe(true);
    expect(goatReadDue(now, { lastOkAt: ago(30), lastTryAt: ago(1) })).toBe(false);
  });

  it("reads every 2 h while a purchase is on its way", () => {
    expect(goatReadDue(now, { lastOkAt: ago(1), lastTryAt: ago(1) }, true)).toBe(false);
    expect(goatReadDue(now, { lastOkAt: ago(2), lastTryAt: ago(2) }, true)).toBe(true);
    expect(goatReadDue(now, { lastOkAt: ago(50), lastTryAt: ago(1) }, true)).toBe(false);
  });
});
