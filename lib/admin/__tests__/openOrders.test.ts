import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { groupOpenOrders, unitStage, type OpenOrderUnit } from "../openOrders";

const NOW = new Date("2026-12-11T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

function unit(over: Partial<OpenOrderUnit>): OpenOrderUnit {
  return {
    channel: "SHOPIFY",
    orderKey: "1001",
    orderRef: "#1001",
    state: "ORDERED",
    orderedAt: daysAgo(1),
    eta: null,
    purchasedAt: null,
    supplierName: null,
    tracking: null,
    express: false,
    customerName: "Anna",
    ...over,
  };
}

describe("open orders", () => {
  it("drops a pair a person declared shipped, keeps one the warehouse scanned out", () => {
    const rows = groupOpenOrders([unit({ orderKey: "a", state: "HANDED_OVER", stateSource: "OPERATOR" }), unit({ orderKey: "b", orderRef: "#1002", state: "HANDED_OVER", stateSource: "SCAN" })], NOW);
    expect(rows.map((r) => r.orderRef)).toEqual(["#1002"]);
  });

  it("gives the Galaxus order id of a direct delivery when it is another number", () => {
    const [row] = groupOpenOrders([unit({ channel: "GALAXUS_DIRECT", orderRef: "208766262", channelOrderId: "208767160" })], NOW);
    expect(row.galaxusRef).toBe("208767160");
  });

  it("maps each pair state to a stage, closed states to none", () => {
    expect(unitStage("ORDERED")).toBe("TO_BUY");
    expect(unitStage("IN_TRANSIT")).toBe("IN_TRANSIT");
    expect(unitStage("PACKED")).toBe("TO_PACK");
    expect(unitStage("HANDED_OVER")).toBe("SHIPPED");
    expect(unitStage("DELIVERED")).toBeNull();
    expect(unitStage("CANCELLED")).toBeNull();
  });

  it("makes one row per order, as far as its slowest pair", () => {
    const rows = groupOpenOrders([unit({ state: "PACKED" }), unit({ state: "BOUGHT", purchasedAt: daysAgo(1) }), unit({ orderKey: "G1", orderRef: "G1", channel: "GALAXUS_DIRECT", state: "LABELLED" })], NOW);
    expect(rows).toHaveLength(2);
    const shop = rows.find((r) => r.channel === "SHOPIFY")!;
    expect(shop).toMatchObject({ items: 2, stage: "BOUGHT", stageLabel: "Acheté", channelLabel: "Shopify", problem: null });
    expect(shop.detailHref).toBe(`/sav/commande?q=${encodeURIComponent(shop.orderName)}`);
    expect(rows.find((r) => r.channel === "GALAXUS_DIRECT")?.stage).toBe("SHIPPED");
  });

  it("puts a late order first, as a problem", () => {
    const rows = groupOpenOrders([unit({ orderKey: "old", orderRef: "#900", orderedAt: daysAgo(20), state: "PACKED" }), unit({ orderKey: "late", orderRef: "#1002", orderedAt: daysAgo(6) })], NOW);
    expect(rows[0]).toMatchObject({ orderRef: "#1002", stage: "PROBLEM", ageDays: 6 });
    expect(rows[0]?.problem).toMatch(/pas achetée/);
    expect(rows[1]?.stage).toBe("TO_PACK");
  });

  it("drops orders with no open pair", () => {
    expect(groupOpenOrders([unit({ state: "DELIVERED" })], NOW)).toEqual([]);
  });
});
