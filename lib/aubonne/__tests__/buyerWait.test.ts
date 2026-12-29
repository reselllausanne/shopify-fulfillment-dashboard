import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
vi.mock("@/app/lib/prisma", () => ({ prisma: { aubonneStoreStock: { findMany: (...a: unknown[]) => findMany(...a) } } }));

import { aubonneWaitCheck, aubonneWaitDays, aubonneWaitUntil, shelfSeenRecently } from "@/lib/aubonne/buyerWait";

const DAY = 86_400_000;
const now = Date.parse("2026-12-11T10:00:00Z");
const ago = (days: number) => new Date(now - days * DAY);
const ahead = (days: number) => new Date(now + days * DAY);

describe("aubonneWaitUntil", () => {
  it("waits 3 days from the order", () => {
    expect(aubonneWaitUntil({ orderedAt: ago(1), deadline: ahead(20) }, now, 3)).toEqual(ahead(2));
  });

  it("stops waiting once the 3 days are over", () => {
    expect(aubonneWaitUntil({ orderedAt: ago(3.1), deadline: ahead(18) }, now, 3)).toBeNull();
  });

  it("never delays an express order", () => {
    expect(aubonneWaitUntil({ orderedAt: ago(0), express: true }, now, 3)).toBeNull();
  });

  it("does not wait when StockX would then miss the delivery date", () => {
    expect(aubonneWaitUntil({ orderedAt: ago(0), deadline: ahead(12) }, now, 3)).toBeNull();
  });

  it("can be turned off", () => {
    expect(aubonneWaitUntil({ orderedAt: ago(0) }, now, 0)).toBeNull();
    expect(aubonneWaitDays({ STOCKX_BUYER_AUBONNE_WAIT_DAYS: "0" })).toBe(0);
    expect(aubonneWaitDays({})).toBe(3);
  });

  it("ignores a store check older than 8 days", () => {
    expect(shelfSeenRecently(ago(7), now)).toBe(true);
    expect(shelfSeenRecently(ago(9), now)).toBe(false);
  });
});

describe("aubonneWaitCheck", () => {
  beforeEach(() => {
    findMany.mockReset();
  });

  const fresh = (gtin: string | null) => ({ gtin, orderedAt: new Date() });

  it("makes only the pairs on the Aubonne shelf wait, whatever the GTIN spelling", async () => {
    findMany.mockResolvedValue([{ gtin: "00198967960793" }]);
    const entries = [fresh("198967960793"), fresh("4061234567890")];
    const waits = await aubonneWaitCheck(entries, undefined, {});
    expect(waits(entries[0])).toBeInstanceOf(Date);
    expect(waits(entries[1])).toBeNull();
  });

  it("does not read the stock when no order is recent enough to wait", async () => {
    const waits = await aubonneWaitCheck([{ gtin: "198967960793", orderedAt: new Date(Date.now() - 10 * DAY) }], undefined, {});
    expect(findMany).not.toHaveBeenCalled();
    expect(waits({ gtin: "198967960793", orderedAt: new Date() })).toBeNull();
  });

  it("makes nothing wait when the stock lookup fails", async () => {
    findMany.mockRejectedValue(new Error("db down"));
    const log = vi.fn();
    const entry = fresh("198967960793");
    expect((await aubonneWaitCheck([entry], log, {}))(entry)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("db down"));
  });
});

describe("shelf check (Galaxus line waits for a person's answer)", () => {
  const lineId = "line-1";
  const order = (days: number) => ({ gtin: "198967960793", orderedAt: new Date(Date.now() - days * DAY), express: false, deadline: null, lineId });
  const pending = (orderedDaysAgo: number, deadlineInDays: number | null = null) => ({
    [lineId]: {
      lineId,
      status: "pending" as const,
      orderRef: "215065300",
      title: "Jordan 3",
      size: "45",
      priceChf: 187,
      orderedAt: new Date(Date.now() - orderedDaysAgo * DAY).toISOString(),
      deadline: deadlineInDays == null ? null : new Date(Date.now() + deadlineInDays * DAY).toISOString(),
      at: new Date().toISOString(),
      answeredAt: null,
      // Told when the order came in.
      notifiedAt: new Date(Date.now() - orderedDaysAgo * DAY).toISOString(),
    },
  });

  it("the buyer waits while the check is pending, up to 5 days after the order", async () => {
    const e = order(1);
    const until = (await aubonneWaitCheck([e], undefined, pending(1)))(e);
    expect(until).toBeInstanceOf(Date);
    expect(until!.getTime() - Date.now()).toBeGreaterThan(3 * DAY);
  });

  it("stops waiting after 5 days even without an answer", async () => {
    const e = order(5.5);
    expect(await aubonneWaitCheck([e], undefined, pending(5.5))).toBeTypeOf("function");
    expect((await aubonneWaitCheck([e], undefined, pending(5.5)))(e)).toBeNull();
  });

  it("nobody could be told (phone quota): two days more, then the buyer takes it", async () => {
    const untold = (d: number) => ({ [lineId]: { ...pending(d)[lineId]!, notifiedAt: null } });
    expect((await aubonneWaitCheck([order(5.5)], undefined, untold(5.5)))(order(5.5))).toBeInstanceOf(Date);
    expect((await aubonneWaitCheck([order(7.5)], undefined, untold(7.5)))(order(7.5))).toBeNull();
  });

  it("stops waiting 10 days before the delivery deadline", async () => {
    const e = { ...order(0), deadline: new Date(Date.now() + 8 * DAY) };
    expect((await aubonneWaitCheck([e], undefined, pending(0, 8)))(e)).toBeNull();
  });

  it("a « Pas dispo » answer releases the buyer at once", async () => {
    const checks = pending(1);
    checks[lineId] = { ...checks[lineId], status: "no", answeredAt: new Date().toISOString() };
    const e = order(1);
    expect((await aubonneWaitCheck([e], undefined, checks))(e)).toBeNull();
  });

  it("an express line is never held for a check", async () => {
    const e = { ...order(0), express: true };
    expect((await aubonneWaitCheck([e], undefined, pending(0)))(e)).toBeNull();
  });
});

