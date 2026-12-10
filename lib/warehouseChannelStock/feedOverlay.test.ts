import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const baseLoader = vi.hoisted(() => vi.fn());
const queryRawUnsafe = vi.hoisted(() => vi.fn());
vi.mock("@/shopify/inventory/physicalAvailability", () => ({ loadPhysicalMirrorStockByGtin: baseLoader }));
vi.mock("@/app/lib/prisma", () => ({ prisma: { $queryRawUnsafe: queryRawUnsafe } }));

import { GALAXUS_DELIVERY_ROUTE_48H, galaxusDeliveryRouteIdForBussignyQty, galaxusStockWarehouseFields } from "@/galaxus/warehouse/delivery48h";
import type { PhysicalStockMap } from "@/shopify/inventory/physicalAvailability";
import { loadGalaxusPhysicalStockByGtin, overlayWarehouseStock, readWarehouseEntries, type WarehouseStockEntry } from "./feedOverlay";
import { offerStockWithWarehouse, warehouseOfferTerms } from "./feedRules";

const shop = (rows: Record<string, { qty: number; bussignyQty?: number }>): PhysicalStockMap =>
  new Map(Object.entries(rows).map(([g, r]) => [g, { qty: r.qty, bussignyQty: r.bussignyQty ?? 0, preferredLocationId: "loc", preferredLocationName: "Warehouse Bussigny" }]));
const entries = (rows: Record<string, Partial<WarehouseStockEntry>>) =>
  new Map(Object.entries(rows).map(([k, r]) => [k, { qty: 0, onHand: 0, priceChf: null, ...r }]));

describe("warehouse counts over the Shopify location copy", () => {
  it("replace: the warehouse count is the on-hand quantity; other shops keep theirs; unknown barcodes are untouched", () => {
    const base = shop({ "0196149312345": { qty: 3, bussignyQty: 2 }, "999": { qty: 4, bussignyQty: 4 } });
    const out = overlayWarehouseStock(base, ["0196149312345", "999", "4066749735470"], entries({ "196149312345": { qty: 5, onHand: 5 }, "4066749735470": { qty: 1, onHand: 1, priceChf: 180 } }), {
      combine: "replace",
      route48h: true,
    });
    expect(out.get("0196149312345")).toMatchObject({ qty: 6, bussignyQty: 5, warehouseQty: 5, route48h: true, warehousePriceChf: null });
    expect(out.get("4066749735470")).toMatchObject({ qty: 1, bussignyQty: 1, warehouseQty: 1, route48h: true, warehousePriceChf: 180 });
    expect(out.get("999")).toBe(base.get("999"));
    expect(base.get("0196149312345")?.bussignyQty).toBe(2);
  });

  it("the warehouse saying none left wins over an older Shopify count", () => {
    const out = overlayWarehouseStock(shop({ "196149312345": { qty: 2, bussignyQty: 2 } }), ["196149312345"], entries({ "196149312345": { qty: 0, onHand: 1 } }), { combine: "replace", route48h: true });
    expect(out.has("196149312345")).toBe(false);
    const withShop = overlayWarehouseStock(shop({ "196149312345": { qty: 3, bussignyQty: 2 } }), ["196149312345"], entries({ "196149312345": { qty: 0 } }), { combine: "replace", route48h: true });
    expect(withShop.get("196149312345")).toMatchObject({ qty: 1, bussignyQty: 0, warehouseQty: 0, route48h: false });
  });

  it("max and add are there for a stock that is not counted twice / is counted apart", () => {
    const base = shop({ "196149312345": { qty: 2, bussignyQty: 2 } });
    const e = entries({ "196149312345": { qty: 1, onHand: 1 } });
    expect(overlayWarehouseStock(base, ["196149312345"], e, { combine: "max", route48h: true }).get("196149312345")?.bussignyQty).toBe(2);
    expect(overlayWarehouseStock(base, ["196149312345"], e, { combine: "add", route48h: true }).get("196149312345")?.bussignyQty).toBe(3);
  });

  it("the 2-day route can be held back while the quantity is published", () => {
    const out = overlayWarehouseStock(new Map(), ["196149312345"], entries({ "196149312345": { qty: 2 } }), { combine: "replace", route48h: false });
    expect(out.get("196149312345")).toMatchObject({ bussignyQty: 2, route48h: false });
  });
});

describe("what the stock and price files do with such a row", () => {
  const row = overlayWarehouseStock(new Map(), ["196149312345"], entries({ "196149312345": { qty: 2, priceChf: 199.9 } }), { combine: "replace", route48h: true }).get("196149312345")!;

  it("stock file: Swiss warehouse, its quantity, the 2-day route, although the global 48h switch is off", () => {
    expect(galaxusStockWarehouseFields(Number(row.bussignyQty), "196149312345", { scannedInWarehouse: row.route48h === true })).toEqual({
      warehouseCountry: "CH",
      warehouseId: "",
      deliveryRouteId: GALAXUS_DELIVERY_ROUTE_48H,
      ship48h: true,
      quantity: 2,
    });
    expect(galaxusStockWarehouseFields(2, "196149312345").deliveryRouteId).toBe("");
    expect(galaxusDeliveryRouteIdForBussignyQty(0, "196149312345", { scannedInWarehouse: true })).toBe("");
  });

  it("price file: the row goes out even when the dropship side is empty, at the validated price when there is one", () => {
    expect(warehouseOfferTerms(row)).toEqual({ qty: 2, priceChf: 199.9 });
    expect(offerStockWithWarehouse(0, row)).toBe(2);
    expect(offerStockWithWarehouse(7, row)).toBe(7);
  });

  it("a row the mirror did not touch behaves exactly as before", () => {
    const untouched = { qty: 3, bussignyQty: 3, preferredLocationId: null, preferredLocationName: null };
    expect(warehouseOfferTerms(untouched)).toEqual({ qty: 0, priceChf: null });
    expect(offerStockWithWarehouse(0, untouched)).toBe(0);
    expect(warehouseOfferTerms(undefined)).toEqual({ qty: 0, priceChf: null });
    expect(offerStockWithWarehouse(0, undefined)).toBe(0);
  });
});

describe("reading the table", () => {
  const q = (age: number | null, rows: unknown[] = []) =>
    vi.fn(async (sql: string) => (sql.includes("WarehouseChannelStockMeta") ? (age === null ? [] : [{ age }]) : rows)) as any;

  it("trusts a table the worker refreshed recently", async () => {
    const run = q(60, [{ gtinKey: "196149312345", qty: 2, onHand: 3, priceChf: null }]);
    const got = await readWarehouseEntries(run, ["0196149312345"], 30 * 60_000);
    expect(got?.get("196149312345")).toEqual({ qty: 2, onHand: 3, priceChf: null });
    expect(run.mock.calls[1][1]).toEqual([["196149312345"]]);
  });

  it("ignores a table never filled or left stale", async () => {
    expect(await readWarehouseEntries(q(null), ["196149312345"], 30 * 60_000)).toBeNull();
    expect(await readWarehouseEntries(q(3600), ["196149312345"], 30 * 60_000)).toBeNull();
  });
});

describe("the export's loader", () => {
  const base = shop({ "196149312345": { qty: 1, bussignyQty: 1 } });
  beforeEach(() => {
    baseLoader.mockReset().mockResolvedValue(base);
    queryRawUnsafe.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("switch off or shadow: the Shopify copy, and the table is not even read", async () => {
    expect(await loadGalaxusPhysicalStockByGtin(["196149312345"])).toBe(base);
    vi.stubEnv("WAREHOUSE_GALAXUS_MIRROR", "shadow");
    expect(await loadGalaxusPhysicalStockByGtin(["196149312345"])).toBe(base);
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("live: the warehouse count, on the 2-day route", async () => {
    vi.stubEnv("WAREHOUSE_GALAXUS_MIRROR", "1");
    queryRawUnsafe.mockImplementation(async (sql: string) =>
      sql.includes("WarehouseChannelStockMeta") ? [{ age: 12 }] : [{ gtinKey: "196149312345", qty: 4, onHand: 4, priceChf: null }]
    );
    const out = await loadGalaxusPhysicalStockByGtin(["196149312345"]);
    expect(out.get("196149312345")).toMatchObject({ bussignyQty: 4, warehouseQty: 4, route48h: true });
  });

  it("live but the table is missing or stale: the Shopify copy, no error", async () => {
    vi.stubEnv("WAREHOUSE_GALAXUS_MIRROR", "1");
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    queryRawUnsafe.mockRejectedValue(new Error('relation "WarehouseChannelStockMeta" does not exist'));
    expect(await loadGalaxusPhysicalStockByGtin(["196149312345"])).toBe(base);
    queryRawUnsafe.mockReset().mockResolvedValue([{ age: 99_999 }]);
    expect(await loadGalaxusPhysicalStockByGtin(["196149312345"])).toBe(base);
    quiet.mockRestore();
  });
});
