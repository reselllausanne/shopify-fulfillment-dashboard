import { describe, expect, it } from "vitest";
import { filterRebuyHits, type PrebuyGmailHit, type PrebuyStxHit } from "./prebuyDedupe";

const gmail = (date: string, subject = "Order confirmed"): PrebuyGmailHit => ({ provider: "STOCKX", date, subject, from: "stockx", matchedTokens: ["x"] });
const stx = (orderNumber: string, purchaseDate: string | null): PrebuyStxHit => ({
  account: "galaxus",
  orderNumber,
  purchaseDate,
  styleId: "DD1391-100",
  urlKey: "nike-dunk-low",
  title: "Nike Dunk Low",
  sizeEU: "42",
  chainId: null,
  orderId: null,
  amount: 120,
});

describe("filterRebuyHits", () => {
  const rebuyOf = { stockxOrderNumber: "01-OLD", purchasedAt: "2026-12-01T10:00:00Z" };

  it("drops the cancelled buy itself: same order number, receipt at or before its purchase", () => {
    const r = filterRebuyHits(
      {
        gmailHits: [gmail("2026-12-01T10:00:30Z"), gmail("2026-11-30T09:00:00Z")],
        stxCandidates: [stx("01-OLD", "2026-12-01T10:00:00Z"), stx("01-OTHER", "2026-11-20T00:00:00Z")],
      },
      rebuyOf
    );
    expect(r.gmailHits).toEqual([]);
    expect(r.stxCandidates).toEqual([]);
  });

  it("keeps a purchase made after the cancellation: that one is a real possible duplicate", () => {
    const r = filterRebuyHits(
      {
        gmailHits: [gmail("2026-12-03T12:00:00Z")],
        stxCandidates: [stx("01-NEW", "2026-12-03T11:59:00Z"), stx("01-OLD", "2026-12-01T10:00:00Z")],
      },
      rebuyOf
    );
    expect(r.gmailHits).toHaveLength(1);
    expect(r.stxCandidates.map((c) => c.orderNumber)).toEqual(["01-NEW"]);
  });

  it("without a purchase date only the order number is excluded (fail closed on dates)", () => {
    const r = filterRebuyHits(
      { gmailHits: [gmail("2026-11-01T00:00:00Z")], stxCandidates: [stx("01-OLD", null), stx("01-X", null)] },
      { stockxOrderNumber: "01-OLD", purchasedAt: null }
    );
    expect(r.gmailHits).toHaveLength(1);
    expect(r.stxCandidates.map((c) => c.orderNumber)).toEqual(["01-X"]);
  });
});
