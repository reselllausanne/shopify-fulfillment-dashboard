import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn() }));

import { decideReturnSyncAction } from "../syncReturnStatuses";

const now = new Date("2026-12-07T12:00:00Z");
const snap = (status: string) => ({ status, closedAt: null, orderCancelledAt: null, financialStatus: "PAID" });

describe("decideReturnSyncAction", () => {
  it("marks returns missing on Shopify", () => {
    expect(decideReturnSyncAction(null, now, now)).toMatchObject({ localStatus: "missing_on_shopify" });
  });

  it("maps terminal Shopify statuses to local statuses", () => {
    expect(decideReturnSyncAction(snap("CANCELED"), now, now)).toMatchObject({ localStatus: "canceled_on_shopify" });
    expect(decideReturnSyncAction(snap("DECLINED"), now, now)).toMatchObject({ localStatus: "declined_on_shopify" });
    expect(decideReturnSyncAction(snap("CLOSED"), now, now)).toMatchObject({ localStatus: "closed_on_shopify" });
  });

  it("keeps open returns and flags old ones as stale", () => {
    expect(decideReturnSyncAction(snap("OPEN"), new Date("2026-12-01T00:00:00Z"), now)).toEqual({ kind: "keep", stale: false });
    expect(decideReturnSyncAction(snap("OPEN"), new Date("2026-09-01T00:00:00Z"), now)).toEqual({ kind: "keep", stale: true });
  });
});
