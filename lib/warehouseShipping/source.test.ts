import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/orderbook/sync", () => ({ syncOrderBook: async () => ({}), getLastSyncReport: () => null, observeAll: async () => ({ observations: [], warnings: [] }) }));

import { NO_SUPPLY, type UnitObservation } from "@/lib/orderbook/types";
import { hitsFromUnits, linesFromUnits, supplyOf, unitFromObservation, type UnitLike } from "./source";

const unit = (patch: Partial<UnitLike> = {}): UnitLike => ({
  channel: "GALAXUS_DIRECT",
  orderRef: "G-1",
  orderKey: "g1",
  channelOrderId: "210000001",
  lineRef: "L1",
  unitIndex: 0,
  productName: "Modèle",
  sizeLabel: "42",
  gtin: "4066749999999",
  sku: null,
  imageUrl: null,
  customerName: "Client",
  countryCode: "CH",
  express: true,
  orderedAt: new Date("2026-12-05T10:00:00Z"),
  state: "ORDERED",
  supplierName: null,
  supplierRef: null,
  tracking: null,
  eta: null,
  purchasedAt: null,
  supplyCancelledAt: null,
  ...patch,
});

describe("a book unit on the shipping screen", () => {
  it("says where the pair stands in the screen's words", () => {
    expect(supplyOf(unit()).stage).toBe("NOT_BOUGHT");
    expect(supplyOf(unit({ supplyCancelledAt: new Date() })).stage).toBe("SUPPLIER_CANCELLED");
    expect(supplyOf(unit({ state: "IN_TRANSIT", supplierName: "STOCKX", supplierRef: "03-A", tracking: "1Z", purchasedAt: new Date("2026-12-01T00:00:00Z") }))).toMatchObject({ stage: "BOUGHT", tracking: "1Z", supplierRef: "03-A", purchasedAt: "2026-12-01T00:00:00.000Z", index: 0 });
    expect(supplyOf(unit({ state: "BOUGHT", supplierName: "NER", supplierRef: "N-1" }))).toMatchObject({ stage: "BOUGHT", supplierName: "NER" });
    expect(supplyOf(unit({ state: "BOUGHT", supplierName: "NER" }))).toMatchObject({ stage: "OTHER_SUPPLIER", supplierName: "NER" });
    expect(supplyOf(unit({ state: "ARRIVED", tracking: "1Z" }))).toMatchObject({ stage: "ARRIVED", tracking: "1Z" });
    for (const state of ["IN_STOCK", "PICKED", "PACKED"] as const) expect(supplyOf(unit({ state }))).toMatchObject({ stage: "IN_STOCK", state });
  });

  it("groups open units per line, in their own order, and counts the whole line", () => {
    const lines = linesFromUnits(
      [unit({ unitIndex: 2 }), unit({ unitIndex: 1, state: "BOUGHT", supplierName: "STOCKX", supplierRef: "03-B" }), unit({ unitIndex: 0, state: "CONFIRMED" }), unit({ lineRef: "L2", channel: "DECATHLON" })],
      new Map([["GALAXUS_DIRECT:L1", 3]])
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ channel: "GALAXUS_DIRECT", channelLabel: "Galaxus direct", labelScreen: "/warehouse/emballage", lineQuantity: 3, express: true, orderDate: "2026-12-05T10:00:00.000Z" });
    expect(lines[0].units.map((u) => [u.index, u.stage])).toEqual([
      [1, "BOUGHT"],
      [2, "NOT_BOUGHT"],
    ]);
    expect(lines[1]).toMatchObject({ channel: "DECATHLON", channelLabel: "Decathlon", lineQuantity: 1 });
  });

  it("groups search results per line, open lines first", () => {
    const hits = hitsFromUnits([
      unit({ lineRef: "L9", orderRef: "G-9", state: "CONFIRMED", orderedAt: new Date("2026-12-07T00:00:00Z") }),
      unit({ unitIndex: 1, state: "CANCELLED" }),
      unit({ unitIndex: 0, state: "BOUGHT" }),
    ]);
    expect(hits.map((h) => [h.orderRef, h.open, h.units.map((u) => u.stateLabel)])).toEqual([
      ["G-1", 1, ["Achetée", "Annulée"]],
      ["G-9", 0, ["Expédition confirmée au canal"]],
    ]);
    expect(hits[0].channelOrderId).toBe("210000001");
  });

  it("shapes a channel reading like a book unit when there is no book", () => {
    const o: UnitObservation = { ...unit(), channel: "SHOPIFY", channelState: "OPEN", channelNote: null, outTracking: null, supply: { ...NO_SUPPLY, stage: "CANCELLED", supplierName: "STOCKX", supplierRef: "03-C" } };
    const u = unitFromObservation(o);
    expect(u).toMatchObject({ state: "ORDERED", supplierRef: "03-C" });
    expect(u.supplyCancelledAt).not.toBeNull();
    expect(supplyOf(u).stage).toBe("SUPPLIER_CANCELLED");
  });
});
