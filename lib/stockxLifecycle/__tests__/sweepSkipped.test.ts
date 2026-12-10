/**
 * Stale cancel sweep (STOCKX_CANCEL_SWEEP=1) picks up the lines a re-buy attempt SKIPPED (buyer_guard, not_buyable,
 * another path running), inside the re-buy window, idempotently: one attempt per cooldown, skipped attempts never
 * use the checkout budget, an old order is retried only while the order or the cancel is inside the window.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mem } from "./memoryPrisma";

vi.mock("@/app/lib/prisma", async () => ({ prisma: (await import("./memoryPrisma")).mem.prisma }));

const h = vi.hoisted(() => ({
  attempt: vi.fn(),
}));
vi.mock("@/lib/shopifyAdmin", () => ({
  shopifyGraphQL: vi.fn(async () => ({ data: { order: { cancelledAt: null, displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED" } } })),
}));
vi.mock("@/lib/stockxDelayRebuy/attemptCancelRebuy", () => ({ attemptCancelRebuy: (...a: unknown[]) => h.attempt(...a) }));
vi.mock("@/lib/stockxDelayRebuy/sendCustomer", () => ({ sendCustomerDelayMail: vi.fn(async () => ({ sent: false })) }));

import { runStaleCancelSweep } from "@/lib/stockxDelayRebuy/sweepStaleCancelled";

const H = 3_600_000;
const DAY = 24 * H;
const ago = (ms: number) => new Date(Date.now() - ms);

async function seedMatch(id: string, over: Record<string, unknown> = {}, cancelledAgoMs = 2 * DAY) {
  await mem.prisma.orderMatch.create({
    data: {
      id,
      supplierSource: "STOCKX",
      shopifyOrderId: `o-${id}`,
      shopifyOrderName: `#${id}`,
      shopifyLineItemId: `li-${id}`,
      shopifyProductTitle: "Nike Dunk Low",
      shopifySizeEU: "42",
      shopifyCreatedAt: ago(5 * DAY),
      stockxOrderNumber: `03-OLD${id}`,
      stockxStatus: "CANCELLED",
      updatedAt: ago(cancelledAgoMs),
      ...over,
    },
  });
  await mem.prisma.stockxOrderAlert.create({ data: { scope: "shopify", alertType: "CANCELLED", refKey: id, sentAt: ago(cancelledAgoMs) } });
}
const sweepRows = (id: string) => mem.tables.stockxOrderAlert.rows.filter((r) => r.alertType === "CANCEL_SWEEP" && String(r.refKey).startsWith(`${id}|`));
/** Move every sweep row 7 h into the past (cooldown over). Waits 2 ms: the row key embeds the run's millisecond. */
const ageSweepRows = async () => {
  await new Promise((r) => setTimeout(r, 2));
  for (const x of mem.tables.stockxOrderAlert.rows) if (x.alertType === "CANCEL_SWEEP") x.sentAt = new Date(x.sentAt.getTime() - 7 * H);
};
const skipped = (reason: string) => ({ ok: true, skipped: true, reason, matchId: "x", detail: `${reason}: test` });

beforeEach(() => {
  mem.reset();
  h.attempt.mockReset();
  process.env.STOCKX_CANCEL_SWEEP = "1";
  process.env.STOCKX_AUTO_REBUY_ON_CANCEL = "1";
  delete process.env.SAV_NTFY_TOPIC;
});

describe("stale cancel sweep: skipped re-buys are retried, idempotently", () => {
  it("buyer_guard then ok: one attempt per cooldown, then bought, then nothing more", async () => {
    await seedMatch("1");
    h.attempt.mockResolvedValueOnce(skipped("buyer_guard"));
    const r1 = await runStaleCancelSweep();
    expect(r1.candidates).toBe(1);
    expect(h.attempt).toHaveBeenCalledTimes(1);
    expect(sweepRows("1")[0]!.detail).toContain("buyer_guard");

    // Re-run inside the cooldown: no second attempt (idempotent).
    await runStaleCancelSweep();
    expect(h.attempt).toHaveBeenCalledTimes(1);

    // After the cooldown the skipped line is taken again; the guard is clear now.
    await ageSweepRows();
    h.attempt.mockResolvedValueOnce({ ok: true, bought: true, matchId: "1", newStockxOrderNumber: "03-NEW0000001" });
    const r3 = await runStaleCancelSweep();
    expect(h.attempt).toHaveBeenCalledTimes(2);
    expect(r3.rebought).toEqual(["#1"]);

    // The relink made the row live: the sweep has nothing to do.
    await mem.prisma.orderMatch.update({ where: { id: "1" }, data: { stockxOrderNumber: "03-NEW0000001", stockxStatus: "ORDERED" } });
    await ageSweepRows();
    await runStaleCancelSweep();
    expect(h.attempt).toHaveBeenCalledTimes(2);
  });

  it("not_buyable is retried every cooldown and never uses up the 3-checkout cap", async () => {
    await seedMatch("2");
    h.attempt.mockResolvedValue(skipped("not_buyable"));
    for (let i = 0; i < 5; i += 1) {
      await runStaleCancelSweep();
      await ageSweepRows();
    }
    expect(h.attempt).toHaveBeenCalledTimes(5);
    expect(sweepRows("2").every((r) => !String(r.detail).startsWith("checkout"))).toBe(true);
  });

  it("a skipped line does not eat the one-checkout-per-run slot of the next line", async () => {
    await seedMatch("3", { shopifyCreatedAt: ago(10 * DAY) }, 3 * DAY);
    await seedMatch("4", {}, 2 * DAY);
    h.attempt.mockImplementation(async (id: string) =>
      id === "3" ? skipped("buyer_guard") : { ok: true, bought: true, matchId: id, newStockxOrderNumber: "03-NEW0000004" }
    );
    const r = await runStaleCancelSweep();
    expect(h.attempt).toHaveBeenCalledTimes(2);
    expect(r.rebought).toEqual(["#4"]);
  });

  it("another path holds the claim: skipped, not counted as a checkout, retried after the cooldown", async () => {
    await seedMatch("5");
    h.attempt.mockResolvedValue(skipped("rebuy_in_progress"));
    await runStaleCancelSweep();
    await ageSweepRows();
    await runStaleCancelSweep();
    expect(h.attempt).toHaveBeenCalledTimes(2);
    expect(sweepRows("5").some((r) => String(r.detail).startsWith("checkout"))).toBe(false);
  });

  it("real checkouts that fail stop at 3 per match", async () => {
    await seedMatch("6");
    h.attempt.mockResolvedValue({ ok: false, bought: false, reason: "margin", matchId: "6" });
    for (let i = 0; i < 5; i += 1) {
      await runStaleCancelSweep();
      await ageSweepRows();
    }
    expect(h.attempt).toHaveBeenCalledTimes(3);
  });

  it("the re-buy window: old order + old cancel is left alone, old order + fresh cancel is retried", async () => {
    await seedMatch("7", { shopifyCreatedAt: ago(90 * DAY) }, 70 * DAY);
    await seedMatch("8", { shopifyCreatedAt: ago(90 * DAY) }, 2 * DAY);
    h.attempt.mockResolvedValue(skipped("buyer_guard"));
    await runStaleCancelSweep();
    const attempted = h.attempt.mock.calls.map((c) => c[0]);
    expect(attempted).toEqual(["8"]);
  });

  it("every cancelled spelling is picked up (canceled_by_seller, Refund Issued)", async () => {
    await seedMatch("9", { stockxStatus: "canceled_by_seller" });
    await seedMatch("10", { stockxStatus: "Refund Issued" });
    h.attempt.mockResolvedValue(skipped("buyer_guard"));
    await runStaleCancelSweep();
    expect(h.attempt.mock.calls.map((c) => c[0]).sort()).toEqual(["10", "9"]);
  });
});
