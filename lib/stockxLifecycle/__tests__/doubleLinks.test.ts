import { describe, expect, it } from "vitest";
import { findDoubleLinks, type StockxLinkRow } from "@/lib/stockxLifecycle/doubleLinks";

const row = (over: Partial<StockxLinkRow>): StockxLinkRow => ({
  channel: "shopify",
  id: "1",
  stockxOrderNumber: "03-DOUBLE0001",
  createdAt: new Date("2026-12-01T10:00:00Z"),
  matchType: "STOCKX_AUTO_CHECKOUT",
  stockxStatus: "ORDERED",
  saleRef: "#9001",
  saleSku: "DD1391-100",
  saleSize: "42",
  stockxSku: "DD1391-100",
  stockxSize: "42",
  ...over,
});

describe("findDoubleLinks", () => {
  it("lists only numbers carried by more than one sale, real StockX numbers only", () => {
    const groups = findDoubleLinks([
      row({ id: "a" }),
      row({ id: "b", channel: "galaxus", saleRef: "GX-1 line 1 unit 0" }),
      row({ id: "c", stockxOrderNumber: "03-SINGLE0001" }),
      row({ id: "d", stockxOrderNumber: "LOCAL-1" }),
      row({ id: "e", stockxOrderNumber: "LOCAL-1" }),
    ]);
    expect(groups.map((g) => g.stockxOrderNumber)).toEqual(["03-DOUBLE0001"]);
  });

  it("the earliest buyer-made exact-line link wins, the other becomes to-buy", () => {
    const [g] = findDoubleLinks([
      row({ id: "sweep", channel: "galaxus", matchType: "AUTO_LINK", createdAt: new Date("2026-11-30T10:00:00Z") }),
      row({ id: "late-buyer", channel: "galaxus", createdAt: new Date("2026-12-03T10:00:00Z") }),
      row({ id: "buyer", createdAt: new Date("2026-12-02T10:00:00Z") }),
    ]);
    expect(g.confidence).toBe("buyer");
    expect(g.winner?.id).toBe("buyer");
    expect(g.losers.map((l) => l.id).sort()).toEqual(["late-buyer", "sweep"]);
  });

  it("a buyer link on the wrong size is not an exact line", () => {
    const [g] = findDoubleLinks([
      row({ id: "wrong-size", stockxSize: "44", createdAt: new Date("2026-12-01T10:00:00Z") }),
      row({ id: "right", channel: "galaxus", createdAt: new Date("2026-12-02T10:00:00Z") }),
    ]);
    expect(g.winner?.id).toBe("right");
  });

  it("no buyer-made link: no automatic winner, nothing to release", () => {
    const [g] = findDoubleLinks([row({ id: "a", matchType: "MANUAL" }), row({ id: "b", channel: "galaxus", matchType: "AUTO_LINK" })]);
    expect(g.confidence).toBe("none");
    expect(g.winner).toBeNull();
    expect(g.losers).toEqual([]);
  });

  it("an already cancelled / refunded link is not a loser; one live link left means nothing to do", () => {
    const [g] = findDoubleLinks([
      row({ id: "dead", stockxStatus: "canceled_by_seller", createdAt: new Date("2026-12-01T10:00:00Z") }),
      row({ id: "live", channel: "galaxus", createdAt: new Date("2026-12-02T10:00:00Z") }),
    ]);
    expect(g.alreadyReleased.map((l) => l.id)).toEqual(["dead"]);
    expect(g.losers).toEqual([]);
    expect(g.winner?.id).toBe("live");
  });

  it("a NULL status counts as live", () => {
    const [g] = findDoubleLinks([
      row({ id: "a", stockxStatus: null }),
      row({ id: "b", channel: "galaxus", createdAt: new Date("2026-12-05T10:00:00Z") }),
    ]);
    expect(g.losers.map((l) => l.id)).toEqual(["b"]);
  });
});
