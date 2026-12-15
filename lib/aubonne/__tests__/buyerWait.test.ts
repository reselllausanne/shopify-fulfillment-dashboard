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
    const waits = await aubonneWaitCheck(entries);
    expect(waits(entries[0])).toBeInstanceOf(Date);
    expect(waits(entries[1])).toBeNull();
  });

  it("does not read the stock when no order is recent enough to wait", async () => {
    const waits = await aubonneWaitCheck([{ gtin: "198967960793", orderedAt: new Date(Date.now() - 10 * DAY) }]);
    expect(findMany).not.toHaveBeenCalled();
    expect(waits({ gtin: "198967960793", orderedAt: new Date() })).toBeNull();
  });

  it("makes nothing wait when the stock lookup fails", async () => {
    findMany.mockRejectedValue(new Error("db down"));
    const log = vi.fn();
    const entry = fresh("198967960793");
    expect((await aubonneWaitCheck([entry], log))(entry)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("db down"));
  });
});
