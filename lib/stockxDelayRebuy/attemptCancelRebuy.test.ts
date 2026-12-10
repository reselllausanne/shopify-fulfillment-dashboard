import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const buildDelayRebuyCase = vi.fn();
const runCheckout = vi.fn();
const liveBuyGuard = vi.fn();
const recordSpend = vi.fn();

vi.mock("@/app/lib/prisma", () => ({ prisma: { orderMatch: { findUnique: (...a: unknown[]) => findUnique(...a) } } }));
vi.mock("@/lib/stockxDelayRebuy/buildCase", () => ({ buildDelayRebuyCase: (...a: unknown[]) => buildDelayRebuyCase(...a) }));
vi.mock("@/lib/stockxCheckout", () => ({ runStockxAutoCheckoutForOrder: (...a: unknown[]) => runCheckout(...a) }));
vi.mock("@/lib/stockxBuyer/liveBuyGuard", () => ({ liveBuyGuard: (...a: unknown[]) => liveBuyGuard(...a) }));
vi.mock("@/lib/stockxBuyer/externalSpend", () => ({ recordExternalSpendFromItems: (...a: unknown[]) => recordSpend(...a) }));

import { attemptCancelRebuy } from "@/lib/stockxDelayRebuy/attemptCancelRebuy";

const MATCH = {
  id: "m1",
  shopifyOrderName: "#1001",
  shopifyLineItemId: "li1",
  stockxOrderNumber: "OLD",
  stockxStatus: "CANCELED",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("STOCKX_AUTO_REBUY_ON_CANCEL", "1");
  findUnique.mockResolvedValue(MATCH);
  buildDelayRebuyCase.mockResolvedValue({ precheck: { status: "buyable", detail: "ok" }, slug: "slug-x", sizeEU: "42", rebuyLane: "express" });
});

describe("attemptCancelRebuy buyer guard", () => {
  it("blocked guard: no checkout, skipped with the reason recorded", async () => {
    liveBuyGuard.mockResolvedValue({ allowed: false, code: "halted", message: "Buyer halted: card declined." });
    const r = await attemptCancelRebuy("m1");
    expect(runCheckout).not.toHaveBeenCalled();
    expect(recordSpend).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: true, skipped: true, reason: "buyer_guard", matchId: "m1", shopifyOrderName: "#1001" });
    expect(r.bought).toBeUndefined();
    expect(r.detail).toContain("halted");
    expect(r.detail).toContain("card declined");
  });

  it("guard is never forced, even when the caller passes force", async () => {
    liveBuyGuard.mockResolvedValue({ allowed: false, code: "spend_cap", message: "Spend cap reached" });
    await attemptCancelRebuy("m1", { force: true });
    expect(liveBuyGuard).toHaveBeenCalledWith();
    expect(runCheckout).not.toHaveBeenCalled();
  });

  it("allowed guard: checkout runs and the spend is recorded", async () => {
    liveBuyGuard.mockResolvedValue({ allowed: true });
    runCheckout.mockResolvedValue({ kind: "easy_buy", stockxOrderNumber: "NEW1", totalChf: 210, link: { orderMatchId: "m2", metafieldsOk: true } });
    const r = await attemptCancelRebuy("m1");
    expect(runCheckout).toHaveBeenCalledTimes(1);
    expect(runCheckout).toHaveBeenCalledWith(expect.objectContaining({ orderName: "#1001", allowRebuyOfCancelled: true, dryRun: false }));
    expect(recordSpend).toHaveBeenCalledWith("cron:cancel_rebuy", [expect.objectContaining({ orderName: "#1001" })]);
    expect(r).toMatchObject({ ok: true, bought: true, newStockxOrderNumber: "NEW1" });
  });

  it("dry run never reaches the guard or the checkout", async () => {
    const r = await attemptCancelRebuy("m1", { dryRun: true });
    expect(liveBuyGuard).not.toHaveBeenCalled();
    expect(runCheckout).not.toHaveBeenCalled();
    expect(r).toMatchObject({ skipped: true, reason: "dry_run" });
  });

  it("not buyable: guard not consulted", async () => {
    buildDelayRebuyCase.mockResolvedValue({ precheck: { status: "not_buyable", detail: "x" } });
    const r = await attemptCancelRebuy("m1");
    expect(liveBuyGuard).not.toHaveBeenCalled();
    expect(runCheckout).not.toHaveBeenCalled();
    expect(r.reason).toBe("not_buyable");
  });

  it("another path holds the line's re-buy claim: a skip, no spend, not counted as a checkout", async () => {
    liveBuyGuard.mockResolvedValue({ allowed: true });
    runCheckout.mockResolvedValue({ kind: "skipped", reason: "already_matched", detail: "rebuy_in_progress shopify:1:rebuy:m1:OLD" });
    const r = await attemptCancelRebuy("m1");
    expect(recordSpend).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: true, skipped: true, reason: "rebuy_in_progress" });
    expect(r.bought).toBeUndefined();
  });
});
