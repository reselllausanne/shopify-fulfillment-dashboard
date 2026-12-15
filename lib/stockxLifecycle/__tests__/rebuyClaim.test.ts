/**
 * One cancel re-buy per line at a time: the ops cron, the stale sweep and the supervisor rebuy queue share a
 * claim, so they can never pay for the same cancelled line twice. Real claim code on the in-memory database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mem } from "./memoryPrisma";

vi.mock("@/app/lib/prisma", async () => ({ prisma: (await import("./memoryPrisma")).mem.prisma }));

import {
  REBUY_CLAIM_TTL_MS,
  isRebuyClaimRefusal,
  rebuyClaimKey,
  tryClaimRebuy,
  withRebuyClaim,
} from "@/lib/stockxBuyer/rebuyClaim";

type Res = { kind: string; reason?: string | null; detail?: string | null };
const refuse = (detail: string): Res => ({ kind: "skipped", reason: "already_matched", detail });

async function seedCancelled(num = "03-OLD0000001", status = "CANCELLED") {
  await mem.prisma.orderMatch.create({
    data: { id: "m-1", shopifyOrderId: "o1", shopifyOrderName: "#9001", shopifyLineItemId: "gid://shopify/LineItem/9001", stockxOrderNumber: num, stockxStatus: status },
  });
}
const args = { orderName: "#9001", lineItemId: "gid://shopify/LineItem/9001" };
const deferred = () => {
  let resolve!: (v: Res) => void;
  const promise = new Promise<Res>((r) => (resolve = r));
  return { promise, resolve };
};

beforeEach(() => mem.reset());

describe("cancel re-buy claim", () => {
  it("two paths at once: only one buys, the other is refused and bought nothing", async () => {
    await seedCancelled();
    const run1 = deferred();
    const buy1 = vi.fn(() => run1.promise);
    const buy2 = vi.fn(async (): Promise<Res> => ({ kind: "easy_buy" }));
    const first = withRebuyClaim(args, buy1, refuse);
    await Promise.resolve();
    const second = await withRebuyClaim(args, buy2, refuse);
    expect(buy2).not.toHaveBeenCalled();
    expect(second.kind).toBe("skipped");
    expect(isRebuyClaimRefusal(second.detail)).toBe(true);
    run1.resolve({ kind: "easy_buy" });
    await first;
    expect(buy1).toHaveBeenCalledTimes(1);
  });

  it("a checkout that bought nothing frees the claim: the next path may try", async () => {
    await seedCancelled();
    const failed = await withRebuyClaim(args, async (): Promise<Res> => ({ kind: "needs_human", reason: "margin" }), refuse);
    expect(failed.reason).toBe("margin");
    expect(mem.tables.stockxOrderAlert.rows.filter((r) => r.alertType === "REBUY_CLAIM")).toHaveLength(0);
    const again = vi.fn(async (): Promise<Res> => ({ kind: "easy_buy" }));
    await withRebuyClaim(args, again, refuse);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("a thrown checkout frees the claim too", async () => {
    await seedCancelled();
    await expect(withRebuyClaim(args, async () => Promise.reject(new Error("boom")), refuse)).rejects.toThrow("boom");
    expect(mem.tables.stockxOrderAlert.rows).toHaveLength(0);
  });

  it("a bought line (or paid but not linked) is never claimed again for the same cancelled buy, even after the TTL", async () => {
    await seedCancelled();
    await withRebuyClaim(args, async (): Promise<Res> => ({ kind: "easy_buy" }), refuse);
    const later = vi.fn(async (): Promise<Res> => ({ kind: "easy_buy" }));
    const r = await withRebuyClaim(args, later, refuse);
    expect(later).not.toHaveBeenCalled();
    expect(isRebuyClaimRefusal(r.detail)).toBe(true);
    const key = rebuyClaimKey(mem.tables.orderMatch.rows[0] as any);
    expect(await tryClaimRebuy(key, Date.now() + REBUY_CLAIM_TTL_MS * 10)).toBe("busy");
  });

  it("paid but link failed: the claim stays, no second payment", async () => {
    await seedCancelled();
    await withRebuyClaim(args, async (): Promise<Res> => ({ kind: "needs_human", reason: "link_fail" }), refuse);
    const again = vi.fn(async (): Promise<Res> => ({ kind: "easy_buy" }));
    await withRebuyClaim(args, again, refuse);
    expect(again).not.toHaveBeenCalled();
  });

  it("a crashed worker's claim goes stale after the TTL and exactly one taker wins", async () => {
    await seedCancelled();
    const key = rebuyClaimKey(mem.tables.orderMatch.rows[0] as any);
    const t0 = Date.now();
    expect(await tryClaimRebuy(key, t0)).toBe("claimed");
    expect(await tryClaimRebuy(key, t0 + 60_000)).toBe("busy");
    const late = t0 + REBUY_CLAIM_TTL_MS + 1_000;
    const takers = await Promise.all([tryClaimRebuy(key, late), tryClaimRebuy(key, late)]);
    expect(takers.filter((t) => t === "claimed")).toHaveLength(1);
  });

  it("the key follows the CANCELLED buy: a second cancellation of the same line is a fresh re-buy", async () => {
    await seedCancelled("03-OLD0000001");
    const k1 = rebuyClaimKey(mem.tables.orderMatch.rows[0] as any);
    await withRebuyClaim(args, async (): Promise<Res> => ({ kind: "easy_buy" }), refuse);
    // The re-buy was linked (new number), then THAT buy was cancelled.
    await mem.prisma.orderMatch.update({ where: { id: "m-1" }, data: { stockxOrderNumber: "03-NEW0000002", stockxStatus: "CANCELLED" } });
    const k2 = rebuyClaimKey(mem.tables.orderMatch.rows[0] as any);
    expect(k2).not.toBe(k1);
    const buy = vi.fn(async (): Promise<Res> => ({ kind: "easy_buy" }));
    await withRebuyClaim(args, buy, refuse);
    expect(buy).toHaveBeenCalledTimes(1);
  });

  it("no cancelled buy to replace: no claim, the normal rules apply", async () => {
    await seedCancelled("03-LIVE0000003", "IN_TRANSIT");
    const buy = vi.fn(async (): Promise<Res> => ({ kind: "skipped", reason: "already_matched" }));
    await withRebuyClaim(args, buy, refuse);
    expect(buy).toHaveBeenCalledTimes(1);
    expect(mem.tables.stockxOrderAlert.rows).toHaveLength(0);
    const none = vi.fn(async (): Promise<Res> => ({ kind: "easy_buy" }));
    await withRebuyClaim({ orderName: "#7", lineItemId: "gid://shopify/LineItem/7" }, none, refuse);
    expect(none).toHaveBeenCalledTimes(1);
  });

  it("claim storage down: fail closed, nothing is bought", async () => {
    await seedCancelled();
    const spy = vi.spyOn(mem.prisma.stockxOrderAlert, "create").mockRejectedValueOnce(new Error("db down"));
    const buy = vi.fn(async (): Promise<Res> => ({ kind: "easy_buy" }));
    const r = await withRebuyClaim(args, buy, refuse);
    spy.mockRestore();
    expect(buy).not.toHaveBeenCalled();
    expect(isRebuyClaimRefusal(r.detail)).toBe(true);
  });
});
