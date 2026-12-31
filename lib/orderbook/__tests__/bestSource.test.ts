import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  buildBestSource,
  buyerLineKey,
  compareOffers,
  findBestSource,
  gtinSpellings,
  laneFitsExpress,
  laneOfDeliveryType,
  loadSupplierRows,
  parseLineId,
  pickBest,
  sizeVerdict,
  stockxLanes,
  stockxLiveOf,
  stockxReference,
  type BestSourceDb,
  type BestSourceOffer,
  type BookLine,
  type SupplierRow,
} from "../bestSource";

const NOW = new Date("2026-12-10T12:00:00Z");
const HOURS_AGO = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const row = (patch: Partial<SupplierRow> & Pick<SupplierRow, "supplierVariantId">): SupplierRow => ({
  id: patch.supplierVariantId,
  providerKey: null,
  gtin: "0194513902217",
  price: 100,
  stock: 1,
  sizeRaw: "42.5",
  sizeNormalized: null,
  supplierBrand: "Nike",
  supplierProductName: "Nike Dunk Low Panda",
  manualLock: false,
  manualStock: null,
  manualNote: null,
  deliveryType: null,
  standardBuyPrice: null,
  expressBuyPrice: null,
  lastSyncAt: HOURS_AGO(2),
  updatedAt: HOURS_AGO(2),
  ...patch,
});

const STX = row({ supplierVariantId: "stx_dunk-42", providerKey: "STX_0194513902217", price: 250, deliveryType: "express_expedited", standardBuyPrice: 210, expressBuyPrice: 250, stock: 5 });
const NER = row({ supplierVariantId: "ner:DD1391-42.5", price: 190, stock: 1 });
const GLD = row({ supplierVariantId: "gld_0194513902217", price: 120, stock: 3 });

const line = (patch: Partial<BookLine> = {}): BookLine => ({
  unitId: "u1",
  channel: "SHOPIFY",
  orderRef: "#8101",
  lineRef: "gid://shopify/LineItem/16000000001",
  unitIndex: 0,
  productName: "Nike Dunk Low Panda",
  sizeLabel: "42.5",
  gtin: "0194513902217",
  express: false,
  state: "ORDERED",
  ...patch,
});

describe("barcodes, lanes and sizes", () => {
  it("spells a barcode every way it may be stored", () => {
    expect(gtinSpellings("0194513902217")).toEqual(["194513902217", "0194513902217", "00194513902217"]);
    expect(gtinSpellings("194513902217")).toEqual(["194513902217", "0194513902217", "00194513902217"]);
    expect(gtinSpellings("40123455")).toEqual(["40123455", "000040123455", "0000040123455", "00000040123455"]);
    expect(gtinSpellings("12")).toEqual([]);
    expect(gtinSpellings(null)).toEqual([]);
  });

  it("reads the StockX lanes of a row", () => {
    expect(stockxLanes(row({ supplierVariantId: "stx_a", price: 230, deliveryType: "express_standard", standardBuyPrice: 200, expressBuyPrice: 240 }))).toEqual([
      { lane: "standard", priceChf: 200 },
      { lane: "expedited", priceChf: 240 },
      { lane: "express", priceChf: 230 },
    ]);
    expect(stockxLanes(row({ supplierVariantId: "stx_b", price: 240, deliveryType: "express_expedited", expressBuyPrice: 240 }))).toEqual([{ lane: "expedited", priceChf: 240 }]);
    expect(stockxLanes(row({ supplierVariantId: "stx_c", price: 199, deliveryType: "standard" }))).toEqual([{ lane: "standard", priceChf: 199 }]);
    expect(stockxLanes(row({ supplierVariantId: "stx_d", price: 199 }))).toEqual([{ lane: null, priceChf: 199 }]);
    expect(stockxLanes(row({ supplierVariantId: "stx_e", price: 0 }))).toEqual([]);
    expect(laneOfDeliveryType("express_nextday")).toBeNull();
  });

  it("knows which StockX lanes arrive in time for an express order", () => {
    expect(laneFitsExpress("expedited", "SHOPIFY")).toBe(true);
    expect(laneFitsExpress("express", "SHOPIFY")).toBe(false);
    expect(laneFitsExpress("express", "GALAXUS")).toBe(true);
    expect(laneFitsExpress("standard", "GALAXUS")).toBe(false);
    expect(laneFitsExpress(null, "SHOPIFY")).toBeNull();
  });

  it("flags only a size that is clearly another one", () => {
    expect(sizeVerdict("42.5", "42.5")).toBe(true);
    expect(sizeVerdict("42.5", "EU 42.5")).toBe(true);
    expect(sizeVerdict("42.5", "44")).toBe(false);
    expect(sizeVerdict("M", "L")).toBe(false);
    expect(sizeVerdict("M", "Medium")).toBe(true);
    // A bare small number may be a US size; thirds and halves are written differently by brands.
    expect(sizeVerdict("42.5", "9")).toBeNull();
    expect(sizeVerdict("42.5", "42 2/3")).toBeNull();
    expect(sizeVerdict("42.5", "US 9")).toBeNull();
    expect(sizeVerdict(null, "42")).toBeNull();
    expect(sizeVerdict("42", null)).toBeNull();
  });
});

describe("buildBestSource", () => {
  const shopifySale = { channel: "SHOPIFY" as const, saleChf: 300, source: "test", express: false };

  it("ranks every supplier with stock, cheapest landed cost first, with savings against StockX and the margin", () => {
    const r = buildBestSource({ rows: [STX, NER, GLD], gtin: "0194513902217", sizeLabel: "42.5", line: line(), sale: shopifySale, live: null, now: NOW });
    expect(r.offers.map((o) => `${o.supplierKey}:${o.lane ?? "-"}`)).toEqual(["gld:-", "ner:-", "stx:standard", "stx:expedited"]);
    expect(r.stockx).toEqual({ chf: 210, source: "CATALOG", lane: "standard", checkedAt: HOURS_AGO(2).toISOString() });
    const [gld, ner, standard, express] = r.offers;
    expect(gld.cost.basis).toBe("LANDED");
    expect(gld.costChf).toBeGreaterThan(120);
    expect(gld.savingsChf).toBe(Math.round((210 - gld.costChf) * 100) / 100);
    expect(ner.savingsChf).toBe(20);
    expect(standard.savingsChf).toBe(0);
    expect(express.savingsChf).toBe(-40);
    expect(r.best?.key).toBe(gld.key);
    // 300 − 2.9 % − 2.1 % − 190 − 14.50 = 80.50
    expect(ner.margin).toMatchObject({ saleChf: 300, netChf: 285, purchaseChf: 190, shippingChf: 14.5, customsChf: 0, marginChf: 80.5, marginPct: 26.8 });
    expect(r.sale).toMatchObject({ channel: "SHOPIFY", basis: "TTC", saleChf: 300, net: { netChf: 285 } });
    expect(r.line).toMatchObject({ unitId: "u1", channelLabel: "Shopify", orderRef: "#8101" });
    expect(r.assumptions[0]).toContain("Marge nette");
    expect(r.assumptions[1]).toContain("Shopify");
    expect(r.notes).toEqual([]);
  });

  it("leaves out rows without stock or price, and StockX rows locked by hand", () => {
    const rows = [
      row({ supplierVariantId: "wrk_1", price: 80, stock: 0 }),
      row({ supplierVariantId: "ner:2", price: 0, stock: 4 }),
      row({ supplierVariantId: "stx_locked", price: 90, stock: 9, manualLock: true, manualStock: 2 }),
      row({ supplierVariantId: "the_1", price: 170, stock: 0, manualLock: true, manualStock: 2 }),
      row({ supplierVariantId: "the_2", price: 160, stock: 8, manualLock: true, manualStock: 0 }),
    ];
    const r = buildBestSource({ rows, gtin: "0194513902217", sizeLabel: "42.5", line: null, sale: null, live: null, now: NOW });
    expect(r.offers.map((o) => o.key)).toEqual(["the_1:-"]);
    expect(r.offers[0].stock).toBe(2);
    expect(r.offers[0].margin).toBeNull();
    expect(r.stockx).toBeNull();
    expect(r.offers[0].savingsChf).toBeNull();
    expect(r.notes.join(" ")).toContain("StockX bloquée à la main");
  });

  it("for an express order, measures against the express lane and never proposes the slow one first", () => {
    const cheapStandard = row({ supplierVariantId: "stx_x", price: 250, deliveryType: "express_expedited", standardBuyPrice: 150, expressBuyPrice: 250, stock: 5 });
    const r = buildBestSource({ rows: [cheapStandard, NER], gtin: "0194513902217", sizeLabel: "42.5", line: line({ express: true }), sale: { ...shopifySale, express: true }, live: null, now: NOW });
    expect(r.offers[0]).toMatchObject({ supplierKey: "stx", lane: "standard", fitsExpress: false });
    expect(r.stockx).toMatchObject({ chf: 250, lane: "expedited" });
    expect(r.best?.supplierKey).toBe("ner");
    expect(r.best?.savingsChf).toBe(60);
  });

  it("prefers the buyer's live StockX checkout while it is fresh", () => {
    const live = stockxLiveOf({ liveLanes: { STANDARD: 205, EXPRESS: 245, NEXTDAY: 1 }, cheapestChf: 205, chosenLane: "STANDARD", decidedAt: HOURS_AGO(3) });
    const r = buildBestSource({ rows: [STX, NER], gtin: "0194513902217", sizeLabel: "42.5", line: line(), sale: shopifySale, live, now: NOW });
    expect(r.stockx).toEqual({ chf: 205, source: "LIVE", lane: "standard", checkedAt: HOURS_AGO(3).toISOString() });
    expect(r.offers.find((o) => o.supplierKey === "ner")?.savingsChf).toBe(15);

    const old = stockxLiveOf({ liveLanes: { STANDARD: 205 }, cheapestChf: 205, chosenLane: "STANDARD", decidedAt: HOURS_AGO(100) });
    expect(buildBestSource({ rows: [STX], gtin: "0194513902217", sizeLabel: null, line: null, sale: null, live: old, now: NOW }).stockx?.source).toBe("CATALOG");
    // An old live total is still better than nothing.
    expect(buildBestSource({ rows: [NER], gtin: "0194513902217", sizeLabel: null, line: null, sale: null, live: old, now: NOW }).stockx).toMatchObject({ chf: 205, source: "LIVE" });
  });

  it("flags another size behind the same barcode and does not propose it", () => {
    const wrongSize = row({ supplierVariantId: "ner:wrong", price: 100, sizeRaw: "44", stock: 2 });
    const r = buildBestSource({ rows: [wrongSize, NER], gtin: "0194513902217", sizeLabel: "42.5", line: line(), sale: shopifySale, live: null, now: NOW });
    expect(r.offers[0]).toMatchObject({ key: "ner:wrong:-", sizeMatches: false });
    expect(r.best?.key).toBe("ner:DD1391-42.5:-");
    expect(r.notes.join(" ")).toContain("autre taille");
  });

  it("names partners from their record, shows old prices and the scraped shop's link", () => {
    const shop = row({
      supplierVariantId: "wrk_77",
      price: 112,
      stock: 2,
      manualNote: JSON.stringify({ type: "warenkontor_landed_cost", buyChf: 80, shippingChf: 6, landedChf: 86, productUrl: "https://warenkontor.ch/products/dunk" }),
    });
    // A partner feed is no scraped shop: an old price stays an offer, shown as old.
    const oldNer = row({ supplierVariantId: "ner:DD1391-42.5", price: 80, stock: 1, lastSyncAt: HOURS_AGO(80), updatedAt: HOURS_AGO(80) });
    const r = buildBestSource({ rows: [shop, oldNer], gtin: "0194513902217", sizeLabel: "42.5", line: null, sale: null, live: null, partnerNames: new Map([["ner", "NER Sneakers"]]), now: NOW });
    expect(r.offers[0]).toMatchObject({ supplier: "NER Sneakers", costChf: 80, stale: true });
    expect(r.offers[1]).toMatchObject({ supplier: "Warenkontor", costChf: 86, url: "https://warenkontor.ch/products/dunk", stale: false });
    expect(r.notes.join(" ")).toContain("plus de deux jours");
  });

  it("leaves out a scraped shop the stock rule no longer counts (not read for too long), killed scrapers included", () => {
    // The default stock rule (inventory/availableStock.ts): 2 days, 8 for Reichelt.
    vi.stubEnv("SUPPLIER_STOCK_MAX_AGE_DAYS", "");
    vi.stubEnv("SUPPLIER_STOCK_MAX_AGE_DAYS_REI", "");
    onTestFinished(() => void vi.unstubAllEnvs());
    const rows = [
      row({ supplierVariantId: "wrk_old", price: 60, stock: 2, lastSyncAt: HOURS_AGO(80) }),
      row({ supplierVariantId: "hhv_0194513902217", price: 50, stock: 3, lastSyncAt: HOURS_AGO(40 * 24) }),
      row({ supplierVariantId: "fan_never", price: 55, stock: 1, lastSyncAt: null }),
      row({ supplierVariantId: "wrk_empty", price: 40, stock: 0, lastSyncAt: HOURS_AGO(80) }),
      // Reichelt is scraped weekly: five days is still fresh enough for its stock rule.
      row({ supplierVariantId: "rei_1", price: 95, stock: 1, lastSyncAt: HOURS_AGO(5 * 24) }),
      // A row locked by hand carries its own stock, whatever the scraper did.
      row({ supplierVariantId: "wrk_locked", price: 99, stock: 0, manualLock: true, manualStock: 1, lastSyncAt: HOURS_AGO(30 * 24) }),
      NER,
    ];
    const r = buildBestSource({ rows, gtin: "0194513902217", sizeLabel: "42.5", line: null, sale: null, live: null, now: NOW });
    expect(r.offers.map((o) => o.key)).toEqual(["rei_1:-", "wrk_locked:-", "ner:DD1391-42.5:-"]);
    expect(r.best?.key).toBe("rei_1:-");
    expect(r.notes).toContain("3 boutiques suivies sont laissées de côté : pas relues depuis trop longtemps, leur stock ne compte plus.");
    const one = buildBestSource({ rows: [rows[0], NER], gtin: "0194513902217", sizeLabel: "42.5", line: null, sale: null, live: null, now: NOW });
    expect(one.best?.supplierKey).toBe("ner");
    expect(one.notes).toContain("Une boutique suivie est laissée de côté : pas relue depuis trop longtemps, son stock ne compte plus.");
  });

  it("says why there is nothing: no barcode, no stock, no sale price", () => {
    expect(buildBestSource({ rows: [], gtin: null, sizeLabel: null, line: line({ gtin: null }), sale: { ...shopifySale, saleChf: null }, live: null, now: NOW })).toMatchObject({
      offers: [],
      best: null,
      notes: ["Pas de code-barres sur cette ligne : aucun fournisseur ne peut être cherché. Chercher sur Google.", "Prix de vente inconnu : la marge ne peut pas être calculée."],
    });
    expect(buildBestSource({ rows: [], gtin: "0194513902217", sizeLabel: null, line: null, sale: null, live: null, now: NOW }).notes).toEqual(["Aucun fournisseur connu n'a cette paire en stock. Chercher sur Google."]);
  });

  it("orders ties by stock then freshness, and falls back to the cheapest when nothing fits", () => {
    const o = (key: string, costChf: number, stock: number, seenAt: string): BestSourceOffer =>
      ({ key, costChf, stock, seenAt, sizeMatches: false, fitsExpress: false }) as unknown as BestSourceOffer;
    const list = [o("a", 100, 1, "2026-12-01T00:00:00Z"), o("b", 100, 3, "2026-12-01T00:00:00Z"), o("c", 100, 1, "2026-12-09T00:00:00Z"), o("d", 90, 1, "2026-11-01T00:00:00Z")].sort(compareOffers);
    expect(list.map((x) => x.key)).toEqual(["d", "b", "c", "a"]);
    expect(pickBest(list, true)?.key).toBe("d");
    expect(pickBest([], false)).toBeNull();
    expect(stockxReference([], null, false, null, NOW)).toBeNull();
  });
});

describe("lines and keys", () => {
  it("reads a unit id or a warehouse sale line id", () => {
    expect(parseLineId("5f0c-uuid")).toEqual({ unitId: "5f0c-uuid" });
    expect(parseLineId("SHOPIFY:gid://shopify/LineItem/1")).toEqual({ channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/1" });
    expect(parseLineId("GALAXUS_DIRECT:abc")).toEqual({ channel: "GALAXUS_DIRECT", lineRef: "abc" });
    expect(parseLineId("FOO:bar")).toEqual({ unitId: "FOO:bar" });
    expect(parseLineId("  ")).toBeNull();
  });

  it("names the unit the way the automatic buyer's ledger does", () => {
    expect(buyerLineKey(line())).toBe("shopify:16000000001");
    expect(buyerLineKey(line({ unitIndex: 1 }))).toBe("shopify:16000000001:u1");
    expect(buyerLineKey(line({ channel: "GALAXUS_DIRECT", lineRef: "gl-1", unitIndex: 2 }))).toBe("galaxus:gl-1:2");
    expect(buyerLineKey(line({ channel: "GALAXUS_WAREHOUSE", lineRef: "gl-2" }))).toBe("galaxus:gl-2:0");
    expect(buyerLineKey(line({ channel: "DECATHLON", lineRef: "dl-1" }))).toBeNull();
    expect(buyerLineKey(line({ lineRef: "no digits" }))).toBeNull();
  });
});

describe("findBestSource (reads)", () => {
  function fakeDb(over: Partial<Record<string, unknown>> = {}) {
    const unit = { id: "u1", channel: "SHOPIFY", orderRef: "#8101", lineRef: "gid://shopify/LineItem/16000000001", unitIndex: 0, productName: "Nike Dunk Low Panda", sizeLabel: "42.5", gtin: "0194513902217", express: false, state: "ORDERED" };
    const db = {
      orderBookUnit: { findUnique: vi.fn().mockResolvedValue(unit), count: vi.fn().mockResolvedValue(1) },
      buyerLineVerdict: { findFirst: vi.fn().mockResolvedValue({ sellChf: 300, liveLanes: { STANDARD: 205 }, cheapestChf: 205, chosenLane: "STANDARD", decidedAt: HOURS_AGO(1) }) },
      orderMatch: { findFirst: vi.fn().mockResolvedValue(null) },
      galaxusOrderLine: { findUnique: vi.fn().mockResolvedValue(null) },
      decathlonOrderLine: { findUnique: vi.fn().mockResolvedValue(null) },
      variantMapping: { findMany: vi.fn().mockResolvedValue([{ supplierVariantId: "ner:DD1391-42.5" }, { supplierVariantId: null }]) },
      supplierVariant: { findMany: vi.fn().mockResolvedValue([STX, NER]) },
      partner: { findMany: vi.fn().mockResolvedValue([{ key: "ner", name: "NER Sneakers" }]) },
      ...over,
    };
    return db as typeof db & BestSourceDb;
  }

  it("reads the unit, the buyer's verdict and the suppliers through indexed, bounded queries only", async () => {
    const db = fakeDb();
    const r = await findBestSource(db, { lineId: "u1" }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(db.orderBookUnit.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "u1" } }));
    expect(db.buyerLineVerdict.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { lineKey: "shopify:16000000001" }, orderBy: { decidedAt: "desc" } }));
    const spellings = ["194513902217", "0194513902217", "00194513902217"];
    expect(db.variantMapping.findMany).toHaveBeenCalledWith({ where: { gtin: { in: spellings }, supplierVariantId: { not: null } }, select: { supplierVariantId: true }, take: 50 });
    const svCall = db.supplierVariant.findMany.mock.calls[0][0];
    expect(svCall.where).toEqual({ OR: [{ gtin: { in: spellings } }, { supplierVariantId: { in: ["ner:DD1391-42.5"] } }] });
    expect(svCall.take).toBe(100);
    for (const call of [...db.variantMapping.findMany.mock.calls, ...db.supplierVariant.findMany.mock.calls, ...db.partner.findMany.mock.calls]) {
      expect(JSON.stringify(call)).not.toMatch(/contains|startsWith|endsWith|insensitive|search/);
    }
    expect(db.orderMatch.findFirst).not.toHaveBeenCalled();
    expect(r.sale).toMatchObject({ channel: "SHOPIFY", saleChf: 300, source: "prix relevé par l'acheteur automatique" });
    expect(r.stockx).toMatchObject({ chf: 205, source: "LIVE" });
    expect(r.best).toMatchObject({ supplier: "NER Sneakers", costChf: 190, savingsChf: 15 });
  });

  it("finds a warehouse sale line by channel and line, and a Shopify price on the linked purchase", async () => {
    const db = fakeDb({
      buyerLineVerdict: { findFirst: vi.fn().mockResolvedValue(null) },
      orderMatch: { findFirst: vi.fn().mockResolvedValue({ shopifyTotalPrice: "289.00" }) },
    });
    const r = await findBestSource(db, { lineId: "SHOPIFY:gid://shopify/LineItem/16000000001" }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(db.orderBookUnit.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { channel_lineRef_unitIndex: { channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/16000000001", unitIndex: 0 } } }));
    expect(db.orderMatch.findFirst).toHaveBeenCalledWith({ where: { shopifyLineItemId: { in: ["gid://shopify/LineItem/16000000001", "16000000001"] } }, select: { shopifyTotalPrice: true } });
    expect(r.sale).toMatchObject({ saleChf: 289, source: "ligne Shopify liée à l'achat" });
    expect(r.stockx).toMatchObject({ source: "CATALOG", chf: 210 });

    // The linked purchase keeps the line total: a line of two units sells each at half of it.
    db.orderBookUnit.count.mockResolvedValueOnce(2);
    const two = await findBestSource(db, { lineId: "SHOPIFY:gid://shopify/LineItem/16000000001" }, NOW);
    if (!two.ok) throw new Error(two.error);
    expect(db.orderBookUnit.count).toHaveBeenLastCalledWith({ where: { channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/16000000001" } });
    expect(two.sale?.saleChf).toBe(144.5);
  });

  it("reads the Galaxus and Decathlon line prices", async () => {
    const galaxus = fakeDb({
      orderBookUnit: { findUnique: vi.fn().mockResolvedValue({ id: "u2", channel: "GALAXUS_DIRECT", orderRef: "212684778", lineRef: "gl-1", unitIndex: 1, productName: "Dunk", sizeLabel: "42.5", gtin: "0194513902217", express: true, state: "ORDERED" }) },
      galaxusOrderLine: { findUnique: vi.fn().mockResolvedValue({ unitNetPrice: "180.50" }) },
    });
    const g = await findBestSource(galaxus, { lineId: "u2" }, NOW);
    if (!g.ok) throw new Error(g.error);
    expect(galaxus.buyerLineVerdict.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { lineKey: "galaxus:gl-1:1" } }));
    expect(galaxus.galaxusOrderLine.findUnique).toHaveBeenCalledWith({ where: { id: "gl-1" }, select: { unitNetPrice: true } });
    expect(g.sale).toMatchObject({ channel: "GALAXUS", basis: "HT", saleChf: 180.5 });

    const decathlon = fakeDb({
      orderBookUnit: { findUnique: vi.fn().mockResolvedValue({ id: "u3", channel: "DECATHLON", orderRef: "D-1", lineRef: "dl-1", unitIndex: 0, productName: "Dunk", sizeLabel: "42.5", gtin: "0194513902217", express: false, state: "ORDERED" }) },
      decathlonOrderLine: { findUnique: vi.fn().mockResolvedValue({ unitPrice: null, lineTotal: "240", quantity: 2 }) },
    });
    const d = await findBestSource(decathlon, { lineId: "u3" }, NOW);
    if (!d.ok) throw new Error(d.error);
    expect(decathlon.buyerLineVerdict.findFirst).not.toHaveBeenCalled();
    expect(d.sale).toMatchObject({ channel: "DECATHLON", saleChf: 120, net: { netChf: 90 } });
  });

  it("still answers when the buyer's verdicts cannot be read", async () => {
    const db = fakeDb({ buyerLineVerdict: { findFirst: vi.fn().mockRejectedValue(new Error("relation does not exist")) }, orderMatch: { findFirst: vi.fn().mockResolvedValue({ shopifyTotalPrice: 280 }) } });
    const r = await findBestSource(db, { lineId: "u1" }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(r.stockx).toMatchObject({ source: "CATALOG" });
    expect(r.sale?.saleChf).toBe(280);
  });

  it("answers 404 for an unknown line, and works on a barcode alone (no partner names is no failure)", async () => {
    const missing = fakeDb({ orderBookUnit: { findUnique: vi.fn().mockResolvedValue(null) } });
    expect(await findBestSource(missing, { lineId: "nope" }, NOW)).toEqual({ ok: false, status: 404, error: "Ligne inconnue dans le carnet de commandes." });
    expect(missing.supplierVariant.findMany).not.toHaveBeenCalled();

    const db = fakeDb({ partner: { findMany: vi.fn().mockRejectedValue(new Error("down")) }, variantMapping: { findMany: vi.fn().mockResolvedValue([]) } });
    const r = await findBestSource(db, { gtin: "194513902217", size: "42.5", channel: "GALAXUS", saleChf: 200, express: true }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(db.orderBookUnit.findUnique).not.toHaveBeenCalled();
    expect(db.supplierVariant.findMany.mock.calls[0][0].where).toEqual({ gtin: { in: ["194513902217", "0194513902217", "00194513902217"] } });
    expect(r.line).toBeNull();
    expect(r.sale).toMatchObject({ channel: "GALAXUS", saleChf: 200, source: "prix saisi" });
    expect(r.stockx).toMatchObject({ lane: "expedited", chf: 250 });
    expect(r.offers.find((o) => o.supplierKey === "ner")?.supplier).toBe("NER");

    const none = fakeDb();
    const n = await findBestSource(none, { gtin: "12" }, NOW);
    if (!n.ok) throw new Error(n.error);
    expect(none.supplierVariant.findMany).not.toHaveBeenCalled();
    expect(n.offers).toEqual([]);
  });
});

describe("best source — the same pair under another barcode", () => {
  const row = (id: string, supplierVariantId: string, gtin: string, price: number) => ({ id, supplierVariantId, providerKey: null, gtin, price, stock: 3, sizeRaw: "L", sizeNormalized: "L", supplierBrand: "Nike", supplierProductName: "Nike Everyday Plus Cushioned Crew Socks", manualLock: false, manualStock: null, manualNote: null, deliveryType: null, standardBuyPrice: null, expressBuyPrice: null, lastSyncAt: new Date(), updatedAt: new Date() });
  function db(kick: boolean) {
    const byGtin: Record<string, unknown[]> = {
      "888408260963": [row("stx-own", "stx:own", "888408260963", 69)],
      "888408260970": [row("stx-other", "stx:other", "888408260970", 69), row("ner-other", "ner:SX6888-100-L", "888408260970", 48)],
    };
    return {
      variantMapping: { findMany: vi.fn().mockResolvedValue([]) },
      supplierVariant: { findMany: vi.fn(async ({ where }: { where: { gtin?: { in: string[] } } }) => [...new Set((where.gtin?.in ?? []).map((g) => g.replace(/^0+/, "")))].flatMap((g) => byGtin[g] ?? [])) },
      ...(kick
        ? {
            kickDBVariant: {
              findMany: vi
                .fn()
                .mockResolvedValueOnce([{ productId: "p", sizeEu: "42-46", sizeUs: "L" }])
                .mockResolvedValueOnce([{ gtin: "888408260963", ean: null }, { gtin: "888408260970", ean: "0888408260970" }]),
            },
          }
        : {}),
    } as unknown as BestSourceDb;
  }

  it("adds the other suppliers of the same model and size, marked, without a second StockX ask", async () => {
    const rows = await loadSupplierRows(db(true), "888408260963");
    expect(rows.map((r) => [r.id, Boolean(r.otherBarcode)])).toEqual([["stx-own", false], ["ner-other", true]]);
    const r = buildBestSource({ rows, gtin: "888408260963", sizeLabel: "L", line: null, sale: null, live: null });
    expect(r.offers.find((o) => o.supplierKey === "ner")).toMatchObject({ otherBarcode: true });
    expect(r.notes.join(" ")).toContain("autre code-barres");
  });

  it("stays on the line's own barcode where KickDB is not given", async () => {
    expect((await loadSupplierRows(db(false), "888408260963")).map((r) => r.id)).toEqual(["stx-own"]);
  });
});

describe("a StockX size on sale at a GOAT price", () => {
  it("shows StockX at its own price and GOAT apart, with its page", async () => {
    const stx = row({ supplierVariantId: "stx_v1", price: 193, standardBuyPrice: 193, deliveryType: "standard" });
    const db = {
      variantMapping: { findMany: vi.fn().mockResolvedValue([]) },
      supplierVariant: { findMany: vi.fn().mockResolvedValue([stx]) },
      $queryRawUnsafe: vi.fn().mockResolvedValue([{ variantId: "v1", goatId: 7, slug: "dunk-low-dd1391-100", name: "Nike Dunk Low 'Panda'", use: { size: "9", usd: 150, chf: 193, stx: 251, price: 251, stock: 4 } }]),
    } as unknown as BestSourceDb;
    const rows = await loadSupplierRows(db, "194513902217");
    const r = buildBestSource({ rows, gtin: "194513902217", sizeLabel: "42.5", line: null, sale: null, live: null, now: NOW });
    expect(r.offers.map((o) => [o.supplier, o.lane, o.costChf, o.url])).toEqual([
      ["GOAT", null, 193, "https://www.goat.com/sneakers/dunk-low-dd1391-100"],
      ["StockX", "standard", 251, null],
    ]);
    expect(r.stockx?.chf).toBe(251);
  });
});
