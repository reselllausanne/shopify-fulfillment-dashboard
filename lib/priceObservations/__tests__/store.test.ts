import { describe, expect, it } from "vitest";
import { listPriceObservations, priceHistory, type PriceDb } from "../store";

type FindManyArgs = { where: Record<string, unknown>; orderBy: unknown; take: number };

/** A client that records the question asked and answers `rows`. */
function fakeDb(rows: unknown[] = []) {
  const asked: FindManyArgs[] = [];
  const db = {
    priceObservation: {
      findMany: async (args: FindManyArgs) => {
        asked.push(args);
        return rows;
      },
    },
  } as unknown as PriceDb;
  return { db, asked };
}

const stored = (over: Record<string, unknown>) => ({
  id: "x",
  gtin: "0036000291452",
  sku: null,
  size: null,
  title: null,
  sourceKind: "shop_page",
  sourceName: "Ochsner",
  url: null,
  price: { toString: () => "119.90" },
  currency: "CHF",
  inStock: true,
  observedAt: new Date("2026-12-09T10:00:00Z"),
  observedBy: null,
  notes: null,
  details: null,
  ...over,
});

describe("listing observations", () => {
  it("refuses a list without a barcode or a source kind: it would sort the whole table", async () => {
    const { db, asked } = fakeDb();
    await expect(listPriceObservations(db, {})).rejects.toThrow(/gtin or a sourceKind/);
    await expect(listPriceObservations(db, { since: new Date("2026-12-10T00:00:00Z") })).rejects.toThrow(/gtin or a sourceKind/);
    expect(asked).toHaveLength(0);
  });

  it("reads on the indexed columns, newest first, at most 300 rows", async () => {
    const { db, asked } = fakeDb();
    const since = new Date("2026-12-10T00:00:00Z");
    await listPriceObservations(db, { sourceKind: "store_manual", since, limit: 5000 });
    expect(asked[0]).toEqual({ where: { sourceKind: "store_manual", observedAt: { gte: since } }, orderBy: { observedAt: "desc" }, take: 300 });
    await listPriceObservations(db, { gtin: "4006381333931" });
    expect(asked[1]).toEqual({ where: { gtin: "4006381333931" }, orderBy: { observedAt: "desc" }, take: 100 });
  });
});

describe("price history of a barcode", () => {
  it("asks for the barcode in its one form over a year, and keeps one line per source, cheapest first", async () => {
    const { db, asked } = fakeDb([
      stored({ id: "a", sourceName: "Ochsner", price: { toString: () => "119.90" } }),
      stored({ id: "b", sourceKind: "store_manual", sourceName: "Foot Locker Flon", price: { toString: () => "99.00" } }),
      stored({ id: "c", sourceName: "Ochsner", price: { toString: () => "139.00" }, observedAt: new Date("2026-12-01T10:00:00Z") }),
    ]);
    const now = new Date("2026-12-10T12:00:00Z");
    const got = await priceHistory(db, "036000291452", { now });
    expect(got.map((o) => o.id)).toEqual(["b", "a"]);
    expect(asked[0].where).toEqual({ gtin: "0036000291452", price: { not: null }, observedAt: { gte: new Date(now.getTime() - 366 * 86_400_000) } });
    expect(asked[0].take).toBe(1000);
  });

  it("answers nothing, without asking the database, for what is not a barcode", async () => {
    const { db, asked } = fakeDb();
    expect(await priceHistory(db, "DD1391-100")).toEqual([]);
    expect(asked).toHaveLength(0);
  });
});
