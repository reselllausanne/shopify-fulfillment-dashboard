import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  marketplaceReturn: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn(), findMany: vi.fn() },
  marketplaceReturnSyncCursor: { upsert: vi.fn(), updateMany: vi.fn() },
}));
vi.mock("@/app/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn() }));

import { applyShopifyReturnStatusSync, decideReturnSyncAction, maybeAutoSyncShopifyReturnStatuses } from "../syncReturnStatuses";

const now = new Date("2026-12-07T12:00:00Z");
const snap = (status: string, refundedSinceReturn = false) => ({ status, closedAt: null, orderCancelledAt: null, financialStatus: "PAID", refundedSinceReturn });

describe("decideReturnSyncAction", () => {
  it("marks returns missing on Shopify for the SAV", () => {
    expect(decideReturnSyncAction(null, now, now)).toMatchObject({ localStatus: "missing_on_shopify" });
  });

  it("closes by itself a return cancelled or declined on Shopify when no parcel is here", () => {
    expect(decideReturnSyncAction(snap("CANCELED"), now, now, "pending_receipt")).toMatchObject({ localStatus: "canceled" });
    expect(decideReturnSyncAction(snap("DECLINED"), now, now, "pending_receipt")).toMatchObject({ localStatus: "canceled" });
  });

  it("leaves a failed receipt to the SAV (the parcel may be here)", () => {
    expect(decideReturnSyncAction(snap("CANCELED"), now, now, "failed")).toMatchObject({ localStatus: "canceled_on_shopify" });
    expect(decideReturnSyncAction(snap("DECLINED"), now, now, "failed")).toMatchObject({ localStatus: "declined_on_shopify" });
    expect(decideReturnSyncAction(snap("CLOSED", true), now, now, "failed")).toMatchObject({ localStatus: "closed_on_shopify" });
  });

  it("completes a return closed and refunded on Shopify; one closed without refund waits for the SAV", () => {
    expect(decideReturnSyncAction(snap("CLOSED", true), now, now, "pending_receipt")).toMatchObject({ localStatus: "completed" });
    expect(decideReturnSyncAction(snap("CLOSED", false), now, now, "pending_receipt")).toMatchObject({ localStatus: "closed_on_shopify" });
  });

  it("keeps open returns and flags old ones as stale", () => {
    expect(decideReturnSyncAction(snap("OPEN"), new Date("2026-12-01T00:00:00Z"), now)).toEqual({ kind: "keep", stale: false });
    expect(decideReturnSyncAction(snap("OPEN"), new Date("2026-09-01T00:00:00Z"), now)).toEqual({ kind: "keep", stale: true });
  });
});

describe("applyShopifyReturnStatusSync", () => {
  beforeEach(() => vi.clearAllMocks());

  it("ends the file, journals it, and fixes the stored Shopify status", async () => {
    db.marketplaceReturn.findUnique.mockResolvedValue({ localStatus: "pending_receipt", auditLogJson: [{ step: "x" }], rawJson: { return: { id: "R", status: "OPEN" } } });
    db.marketplaceReturn.updateMany.mockResolvedValue({ count: 1 });
    const res = await applyShopifyReturnStatusSync([
      {
        id: "a",
        externalReturnId: "R",
        orderName: "#1",
        createdAt: now,
        localStatus: "pending_receipt",
        shopifyStatus: "CANCELED",
        financialStatus: "PAID",
        action: decideReturnSyncAction(snap("CANCELED"), now, now, "pending_receipt"),
      },
    ]);
    expect(res.updated).toBe(1);
    const call = db.marketplaceReturn.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: "a", localStatus: "pending_receipt" });
    expect(call.data).toMatchObject({ localStatus: "canceled", processStep: "close_done", miraklStatus: "CANCELED", rawJson: { return: { status: "CANCELED" } } });
    expect(call.data.auditLogJson.at(-1)).toMatchObject({ step: "shopify_status_sync", toLocalStatus: "canceled", auto: true });
  });

  it("skips a file the SAV moved in between", async () => {
    db.marketplaceReturn.findUnique.mockResolvedValue({ localStatus: "rejected", auditLogJson: [], rawJson: {} });
    const res = await applyShopifyReturnStatusSync([
      { id: "a", externalReturnId: "R", orderName: "#1", createdAt: now, localStatus: "pending_receipt", shopifyStatus: "CANCELED", financialStatus: null, action: { kind: "set_local_status", localStatus: "canceled", reason: "x" } },
    ]);
    expect(res.updated).toBe(0);
    expect(db.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });
});

describe("maybeAutoSyncShopifyReturnStatuses", () => {
  beforeEach(() => vi.clearAllMocks());

  it("does nothing when another run claimed the hour", async () => {
    db.marketplaceReturnSyncCursor.upsert.mockResolvedValue({});
    db.marketplaceReturnSyncCursor.updateMany.mockResolvedValue({ count: 0 });
    expect(await maybeAutoSyncShopifyReturnStatuses(now)).toEqual({ ran: false });
    expect(db.marketplaceReturn.findMany).not.toHaveBeenCalled();
  });

  it("runs when the hour is free, and never throws", async () => {
    db.marketplaceReturnSyncCursor.upsert.mockResolvedValue({});
    db.marketplaceReturnSyncCursor.updateMany.mockResolvedValue({ count: 1 });
    db.marketplaceReturn.findMany.mockResolvedValue([]);
    expect(await maybeAutoSyncShopifyReturnStatuses(now)).toEqual({ ran: true, updated: 0 });
    db.marketplaceReturnSyncCursor.upsert.mockRejectedValue(new Error("db down"));
    expect(await maybeAutoSyncShopifyReturnStatuses(now)).toMatchObject({ ran: false, error: "db down" });
  });
});
