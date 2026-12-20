import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleFacts, SiblingRow } from "./plan";

const GTIN = "196149312347";
const OLD = "0886737123459";

const state = {
  articles: [] as ArticleFacts[],
  mirror: new Map<string, { qty: number; onHand: number; priceChf: number | null }>(),
  siblings: new Map<string, SiblingRow[]>(),
  prior: new Map<string, { state: string; masterSeenAt: Date | null; productSentAt: Date | null; stateSince: Date | null }>(),
  lastUpload: null as Date | null,
};

vi.mock("@/lib/warehouseChannelStock/load", () => ({ tableExists: async () => true }));
vi.mock("@/lib/warehouseChannelStock/catalogPrice", () => ({ loadCatalogPrices: async () => new Map() }));
vi.mock("./load", () => ({
  loadArticles: async () => state.articles,
  loadMirror: async () => state.mirror,
  loadSiblings: async () => state.siblings,
  loadKickdb: async () => new Map(),
  loadEnrichments: async () => new Map(),
  loadPriorStatus: async () => state.prior,
  loadLastProductUpload: async () => state.lastUpload,
}));

import { resetMasterPatchClock, runWarehouseCatalogPass } from "./bridge";

function article(gtin: string, over: Partial<ArticleFacts> = {}): ArticleFacts {
  return {
    gtinKey: gtin.replace(/^0+/, ""),
    gtin,
    name: "Nike Dunk Low Panda",
    brand: "Nike",
    styleCode: "DD1391-100",
    colorway: null,
    sizeLabel: "42",
    sizeEu: "42",
    imageUrl: "https://img.example/a.jpg",
    productFamily: "FOOTWEAR",
    kickdbVariantId: null,
    pairs: 1,
    owners: ["OWN"],
    skipReasons: {},
    ...over,
  };
}

function ourRow(gtin: string, over: Partial<SiblingRow> = {}): SiblingRow {
  return {
    supplierVariantId: `whs:${gtin}`,
    providerKey: `WHS_${gtin}`,
    supplierKey: "whs",
    mappingGtin: gtin,
    mappingStatus: "SUPPLIER_GTIN",
    price: 110,
    stock: 1,
    brand: "Nike",
    name: "Nike Dunk Low Panda",
    productType: "Sneakers",
    colorway: null,
    gender: null,
    sizeRaw: "EU 42",
    images: ["https://img.example/a.jpg"],
    rawImages: ["https://img.example/a.jpg"],
    inMaster: true,
    inOffer: false,
    stockQty: null,
    ...over,
  };
}

function harness() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return 0;
  });
  const patchMaster = vi.fn(async (_keys: string[]) => {});
  const push = vi.fn(async (_keys: string[]) => {});
  const sql = (re: RegExp) => calls.filter((c) => re.test(c.sql));
  return { exec, patchMaster, push, sql, q: vi.fn(async () => []) as any };
}

const LIVE = { WAREHOUSE_GALAXUS_CATALOG: "live", WAREHOUSE_GALAXUS_MIRROR: "live", WAREHOUSE_SHIP_LIVE: "1" };

describe("runWarehouseCatalogPass", () => {
  beforeEach(() => {
    resetMasterPatchClock();
    state.articles = [];
    state.mirror = new Map();
    state.siblings = new Map();
    state.prior = new Map();
    state.lastUpload = null;
  });

  it("off: touches nothing", async () => {
    const h = harness();
    const r = await runWarehouseCatalogPass({ ...h, env: {} });
    expect(r.skipped).toMatch(/off/);
    expect(h.exec).not.toHaveBeenCalled();
  });

  it("shadow: writes status lines only, marked as simulation", async () => {
    state.articles = [article(GTIN)];
    state.mirror.set(GTIN, { qty: 1, onHand: 1, priceChf: 110 });
    const h = harness();
    const r = await runWarehouseCatalogPass({ ...h, env: { WAREHOUSE_GALAXUS_CATALOG: "shadow", WAREHOUSE_GALAXUS_MIRROR: "live" } });
    expect(r.mode).toBe("shadow");
    expect(h.sql(/INSERT INTO "SupplierVariant"/)).toHaveLength(0);
    expect(h.patchMaster).not.toHaveBeenCalled();
    const status = JSON.parse(String(h.sql(/WarehouseGalaxusStatus" \("gtinKey"/)[0].params[0]));
    expect(status[0]).toMatchObject({ gtinKey: GTIN, state: "WAITING", whsKey: `WHS_${GTIN}` });
    expect(status[0].detail).toMatch(/^\[simulation\]/);
  });

  it("live, new article: row written, product file patched, no price/stock line before Galaxus has the product", async () => {
    state.articles = [article(GTIN)];
    state.mirror.set(GTIN, { qty: 1, onHand: 1, priceChf: 110 });
    const h = harness();
    const r = await runWarehouseCatalogPass({ ...h, env: LIVE });
    expect(r.rowsWritten).toBe(1);
    const sv = JSON.parse(String(h.sql(/INSERT INTO "SupplierVariant"/)[0].params[0]));
    expect(sv[0]).toMatchObject({ supplierVariantId: `whs:${GTIN}`, providerKey: `WHS_${GTIN}`, stock: 1, price: 110 });
    expect(h.sql(/INSERT INTO "VariantMapping"/)).toHaveLength(1);
    expect(h.patchMaster).toHaveBeenCalledWith([`WHS_${GTIN}`]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("live: once a product file went out after our row reached the snapshot, price and stock go even if nothing changed", async () => {
    const seen = new Date("2026-12-19T01:00:00Z");
    state.articles = [article(GTIN)];
    state.mirror.set(GTIN, { qty: 1, onHand: 1, priceChf: 110 });
    state.siblings.set(GTIN, [ourRow(GTIN)]);
    state.prior.set(GTIN, { state: "WAITING", masterSeenAt: seen, productSentAt: null, stateSince: seen });
    state.lastUpload = new Date("2026-12-19T04:30:00Z");
    const h = harness();
    await runWarehouseCatalogPass({ ...h, env: LIVE, now: new Date("2026-12-19T05:00:00Z") });
    expect(h.push).toHaveBeenCalledWith([`WHS_${GTIN}`]);
    expect(h.patchMaster).not.toHaveBeenCalled();
    const status = JSON.parse(String(h.sql(/WarehouseGalaxusStatus" \("gtinKey"/)[0].params[0]));
    expect(status[0].productSentAt).toBe("2026-12-19T04:30:00.000");
  });

  it("live: a row no longer needed (sold out) goes to stock 0 and its zero is pushed", async () => {
    state.articles = [article(GTIN, { pairs: 0 })];
    state.mirror.set(GTIN, { qty: 0, onHand: 0, priceChf: 110 });
    state.siblings.set(GTIN, [ourRow(GTIN, { inOffer: true, stockQty: 1 })]);
    const h = harness();
    const r = await runWarehouseCatalogPass({ ...h, env: LIVE });
    expect(r.rowsZeroed).toBe(1);
    expect(h.sql(/UPDATE "SupplierVariant" SET "stock" = 0/)[0].params[0]).toEqual([`whs:${GTIN}`]);
    expect(h.push).toHaveBeenCalledWith([`WHS_${GTIN}`]);
  });

  it("every article gets a status line, and lines of articles gone are removed", async () => {
    state.articles = [article(GTIN), article(OLD, { gtinKey: "item:x", gtin: "" })];
    state.mirror.set(GTIN, { qty: 1, onHand: 1, priceChf: 110 });
    const h = harness();
    const r = await runWarehouseCatalogPass({ ...h, env: LIVE });
    expect(r.barcodes).toBe(2);
    expect(r.byState.NOT_SELLABLE.barcodes).toBe(1);
    expect(h.sql(/DELETE FROM "WarehouseGalaxusStatus"/)[0].params[0]).toEqual([GTIN, "item:x"]);
    expect(h.sql(/WarehouseChannelStockMeta/)).toHaveLength(1);
  });

  it("a failing step is reported in the heartbeat, the pass goes on", async () => {
    state.articles = [article(GTIN)];
    state.mirror.set(GTIN, { qty: 1, onHand: 1, priceChf: 110 });
    const h = harness();
    h.patchMaster.mockRejectedValueOnce(new Error("snapshot locked"));
    const r = await runWarehouseCatalogPass({ ...h, env: LIVE });
    expect(r.errors.join()).toMatch(/fichier produit: snapshot locked/);
    expect(h.sql(/WarehouseChannelStockMeta/)[0].params[0]).toMatch(/snapshot locked/);
  });
});
