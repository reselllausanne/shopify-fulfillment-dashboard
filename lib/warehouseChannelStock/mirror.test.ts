import { describe, expect, it, vi } from "vitest";
import type { Query } from "./load";
import { dropTooLarge, runWarehouseChannelMirror } from "./mirror";

/** A database in a few arrays: enough to answer the pass's reads and keep what it writes. */
function world(init: {
  units?: any[];
  stored?: any[];
  mappings?: { gtin: string; providerKey: string }[];
  demand?: { gtin: string; units: number; reservedUnits: number }[];
  tables?: string[];
  /** Rows of the catalogue read (VariantMapping ⨝ SupplierVariant), by barcode spelling; `catalogFails`: the read throws. */
  catalog?: Record<string, unknown>[];
  catalogFails?: boolean;
}) {
  const tables = new Set(init.tables ?? ["WarehouseUnit", "WarehouseChannelStock", "OrderBookUnit"]);
  const stored = new Map<string, any>((init.stored ?? []).map((r) => [r.gtinKey, r]));
  const heartbeats: { error: string | null; report: any }[] = [];
  const catalogReads: unknown[][] = [];
  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("to_regclass")) return [{ ok: [...tables].some((t) => String(params[0]).includes(`"${t}"`)) ? "yes" : null }];
    if (sql.includes('FROM "WarehouseUnit" u')) return init.units ?? [];
    if (sql.includes('"pendingPush" IS NOT NULL')) return [...stored.values()].filter((r) => r.pendingPush).map((r) => ({ ...r, changedAt: String(r.changedAt) }));
    if (sql.includes('FROM "WarehouseChannelStock"')) return [...stored.values()];
    if (sql.includes('JOIN "SupplierVariant"')) {
      catalogReads.push(params);
      if (init.catalogFails) throw new Error("catalogue unreachable");
      return (init.catalog ?? []).filter((r) => (params[0] as string[]).includes(String(r.gtin)));
    }
    if (sql.includes('FROM "VariantMapping"')) return (init.mappings ?? []).filter((m) => (params[0] as string[]).includes(m.gtin));
    if (sql.includes('FROM "OrderBookUnit"')) return (init.demand ?? []).filter((d) => (params[1] as string[]).includes(d.gtin));
    throw new Error(`unexpected read: ${sql.slice(0, 60)}`);
  }) as unknown as Query & ReturnType<typeof vi.fn>;
  let clock = 0;
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO "WarehouseChannelStock"')) {
      for (const r of JSON.parse(String(params[0]))) {
        const was = stored.get(r.gtinKey)?.pendingPush ?? null;
        const pendingPush = [r.pendingPush, was].includes("OFFER") ? "OFFER" : (r.pendingPush ?? was);
        stored.set(r.gtinKey, { ...r, pendingPush, changedAt: (clock += 1) });
      }
    } else if (sql.includes('SET "pendingPush" = NULL')) {
      for (const p of JSON.parse(String(params[0]))) {
        const r = stored.get(p.gtinKey);
        if (r && String(r.changedAt) === p.changedAt) r.pendingPush = null;
      }
    } else if (sql.includes('INSERT INTO "WarehouseChannelStockMeta"')) heartbeats.push({ error: (params[0] as string | null) ?? null, report: JSON.parse(String(params[1])) });
    else throw new Error(`unexpected write: ${sql.slice(0, 60)}`);
    return 1;
  });
  return { q, exec, stored, heartbeats, catalogReads };
}

let n = 0;
const unit = (over: Record<string, unknown> = {}) => ({
  unitId: `u${(n += 1)}`, itemId: "item-a", itemStatus: "ACTIVE", gtin: "196149312345", aliasGtins: [], name: "Nike Dunk Low Panda", brand: "Nike",
  sizeLabel: "EU 42", ownerKind: "OWN", partnerKey: null, presence: "PRESENT", qcState: "PASSED", saleState: "STORAGE_ONLY", condition: "NEW",
  boxCondition: "GOOD", siteCode: "CH01", reserved: false, validatedPrice: null, partnerActive: null, agreementActive: false, receivedAt: "2026-12-01 10:00:00", ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  gtinKey: "196149312345", gtin: "196149312345", name: "Nike Dunk Low Panda", sizeLabel: "EU 42", onHand: 2, held: 0, qty: 2, ownQty: 2, partnerQty: 0,
  priceChf: null, priceSource: "CATALOG", ...over,
});
const MAPPINGS = [{ gtin: "0196149312345", providerKey: "STX_0196149312345" }];
const LIVE = { WAREHOUSE_GALAXUS_MIRROR: "1", WAREHOUSE_SHIP_LIVE: "1" };

describe("one pass of the warehouse → channel mirror", () => {
  it("switch off: reads nothing, writes nothing", async () => {
    const w = world({ units: [unit()] });
    const push = vi.fn();
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: {} });
    expect(r).toMatchObject({ mode: "off", skipped: "switch off" });
    expect(w.q).not.toHaveBeenCalled();
    expect(w.exec).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("says the table is missing instead of failing", async () => {
    const w = world({ tables: ["WarehouseUnit"] });
    expect((await runWarehouseChannelMirror({ ...w, env: LIVE })).skipped).toMatch(/run the migration/);
    expect(w.exec).not.toHaveBeenCalled();
  });

  it("shadow: the table is written and the change marked, the channel is not told", async () => {
    const w = world({ units: [unit(), unit()], mappings: MAPPINGS });
    const push = vi.fn();
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: { WAREHOUSE_GALAXUS_MIRROR: "shadow" } });
    expect(r).toMatchObject({ mode: "shadow", units: 2, publishedUnits: 2, rows: 1, written: 1, changedGtins: ["196149312345"], pushedProviderKeys: [] });
    expect(w.stored.get("196149312345")).toMatchObject({ qty: 2, onHand: 2, ownQty: 2, pendingPush: "OFFER" });
    expect(w.heartbeats).toEqual([expect.objectContaining({ error: null })]);
    expect(push).not.toHaveBeenCalled();

    // Turning the switch to « live » later publishes what shadow had counted.
    await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(push).toHaveBeenCalledWith({ providerKeys: ["STX_0196149312345"], offerChanged: true });
    expect(w.stored.get("196149312345").pendingPush).toBeNull();
  });

  it("live: a new pair is written and its offer key pushed, price file included", async () => {
    const w = world({ units: [unit()], mappings: MAPPINGS });
    const push = vi.fn(async () => undefined);
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(push).toHaveBeenCalledWith({ providerKeys: ["STX_0196149312345"], offerChanged: true });
    expect(r).toMatchObject({ pendingPush: 1, pushedProviderKeys: ["STX_0196149312345"] });
    expect(w.stored.get("196149312345").pendingPush).toBeNull();
  });

  it("live: a pair sold lowers the quantity (stock file only); nothing moved = nothing written, nothing pushed", async () => {
    const w = world({ units: [unit()], stored: [row()], mappings: MAPPINGS });
    const push = vi.fn(async () => undefined);
    await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(w.stored.get("196149312345")).toMatchObject({ qty: 1 });
    expect(push).toHaveBeenCalledWith({ providerKeys: ["STX_0196149312345"], offerChanged: false });

    push.mockClear();
    const again = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(again).toMatchObject({ written: 0, changedGtins: [] });
    expect(push).not.toHaveBeenCalled();
    expect(w.heartbeats).toHaveLength(2);
  });

  it("live: the last pair gone (sold, out, reserved) leaves the barcode at zero and tells the channel", async () => {
    const w = world({ units: [unit({ reserved: true })], stored: [row({ onHand: 1, qty: 1, ownQty: 1 })], mappings: MAPPINGS });
    const push = vi.fn(async () => undefined);
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(w.stored.get("196149312345")).toMatchObject({ qty: 0, onHand: 0 });
    expect(r.skippedByReason).toEqual({ RESERVED: 1 });
    expect(push).toHaveBeenCalledWith({ providerKeys: ["STX_0196149312345"], offerChanged: true });
  });

  it("live: an open order for the barcode holds the pair back before anyone reserved it", async () => {
    const w = world({ units: [unit()], stored: [row({ onHand: 1, qty: 1, ownQty: 1 })], mappings: MAPPINGS, demand: [{ gtin: "196149312345", units: 1, reservedUnits: 0 }] });
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push: vi.fn(async () => undefined), env: LIVE });
    expect(w.stored.get("196149312345")).toMatchObject({ onHand: 1, held: 1, qty: 0 });
    expect(r).toMatchObject({ heldUnits: 1, publishedUnits: 0, orderBookKnown: true });
  });

  it("without the order book nothing is held, and the report says so", async () => {
    const w = world({ units: [unit()], mappings: MAPPINGS, tables: ["WarehouseUnit", "WarehouseChannelStock"] });
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, env: LIVE });
    expect(r).toMatchObject({ orderBookKnown: false, publishedUnits: 1 });
  });

  it("refuses a pass that would take most of the listing down at once", async () => {
    const stored = Array.from({ length: 30 }, (_, i) => row({ gtinKey: `1961493123${10 + i}`, gtin: `1961493123${10 + i}`, onHand: 1, qty: 1, ownQty: 1 }));
    const w = world({ units: [], stored, mappings: MAPPINGS });
    const push = vi.fn();
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(r.refused).toMatch(/30 to 0/);
    expect(r.written).toBe(0);
    expect(w.stored.get("196149312310")).toMatchObject({ qty: 1 });
    expect(w.heartbeats).toEqual([expect.objectContaining({ error: expect.stringContaining("30 to 0") })]);
    expect(push).not.toHaveBeenCalled();

    const allowed = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: { ...LIVE, WAREHOUSE_GALAXUS_MIRROR_ALLOW_DROP: "1" } });
    expect(allowed.refused).toBeUndefined();
    expect(allowed.written).toBe(30);
  });

  it("a push that fails is reported and tried again at the next pass", async () => {
    const w = world({ units: [unit()], mappings: MAPPINGS });
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push: vi.fn(async () => Promise.reject(new Error("feed queue down"))), env: LIVE });
    expect(r.pushError).toBe("feed queue down");
    expect(w.stored.get("196149312345")).toMatchObject({ qty: 1, pendingPush: "OFFER" });
    expect(w.heartbeats.at(-1)?.error).toBeNull();

    const push = vi.fn(async () => undefined);
    const next = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(next).toMatchObject({ written: 0, changedGtins: [], pendingPush: 1, pushedProviderKeys: ["STX_0196149312345"] });
    expect(w.stored.get("196149312345").pendingPush).toBeNull();
  });

  it("WAREHOUSE_GALAXUS_MIRROR_PUSH=0 writes the table and leaves the feed to its schedule", async () => {
    const w = world({ units: [unit()], mappings: MAPPINGS });
    const push = vi.fn();
    await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: { ...LIVE, WAREHOUSE_GALAXUS_MIRROR_PUSH: "0" } });
    expect(push).not.toHaveBeenCalled();
    expect(w.stored.size).toBe(1);
  });

  it("a barcode the catalogue does not know has nothing to push and does not wait forever", async () => {
    const w = world({ units: [unit()], mappings: [] });
    const push = vi.fn();
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(push).not.toHaveBeenCalled();
    expect(r).toMatchObject({ rowsNotInCatalog: 1, pendingPush: 1, pushedProviderKeys: [] });
    expect(w.stored.get("196149312345").pendingPush).toBeNull();
  });

  describe("catalogue price of our own pairs without a validated price", () => {
    const BC = "4067892061461";
    /** One offer of the catalogue for the barcode: a locked row publishes its manual price as it is. */
    const offer = (price: string) => ({
      id: "00000000-0000-4000-8000-000000000001", gtin: BC, supplierKey: "ner", supplierVariantId: `ner_${BC}`, updatedAt: "2026-12-01T10:00:00.000Z", price: "100.00",
      stock: 3, manualPrice: price, manualStock: 2, manualLock: true, manualNote: null, deliveryType: null, supplierProductName: "adidas Samba OG", supplierBrand: "adidas",
      supplierSku: "S", supplierProductType: null, sizeRaw: "42", hostedImageUrl: "https://img.example/x.jpg", sourceImageUrl: "https://img.example/x.jpg",
      imageSyncStatus: null, images: null, sizeEu: "42", sizeUs: "8.5", productUrlKey: null, productName: "adidas Samba OG", productBrand: "adidas", productRetailPrice: null, partnerKeys: ["ner"],
    });
    const mine = () => unit({ gtin: BC });
    const theirs = (price: number) => unit({ gtin: BC, ownerKind: "PARTNER", partnerKey: "TONY", validatedPrice: price, partnerActive: true, agreementActive: true });

    it("reads it ONCE for all of them (no read per pair), and ranks on it: ours when cheaper, the depositor's when not", async () => {
      const cheaper = world({ units: [mine(), mine(), theirs(180)], catalog: [offer("149.00")] });
      await runWarehouseChannelMirror({ q: cheaper.q, exec: cheaper.exec, env: LIVE });
      expect(cheaper.catalogReads).toHaveLength(1);
      // Ours is the next pair to sell: its price is the catalogue's own (nothing validated to publish).
      expect(cheaper.stored.get(BC)).toMatchObject({ onHand: 3, priceChf: null, priceSource: "CATALOG" });

      const dearer = world({ units: [mine(), mine(), theirs(180)], catalog: [offer("220.00")] });
      await runWarehouseChannelMirror({ q: dearer.q, exec: dearer.exec, env: LIVE });
      expect(dearer.catalogReads).toHaveLength(1);
      expect(dearer.stored.get(BC)).toMatchObject({ onHand: 3, priceChf: 180, priceSource: "WAREHOUSE_PRICE" });
    });

    it("an own pair with no known price sells after the depositor's priced pair", async () => {
      const w = world({ units: [mine(), theirs(180)], catalog: [] });
      await runWarehouseChannelMirror({ q: w.q, exec: w.exec, env: LIVE });
      expect(w.stored.get(BC)).toMatchObject({ priceChf: 180, priceSource: "WAREHOUSE_PRICE" });
    });

    it("asks for nothing when no own pair lacks a validated price", async () => {
      const w = world({ units: [theirs(180), unit({ gtin: BC, validatedPrice: 200 }), unit({ gtin: BC, reserved: true })], catalog: [offer("149.00")] });
      await runWarehouseChannelMirror({ q: w.q, exec: w.exec, env: LIVE });
      expect(w.catalogReads).toHaveLength(0);
      expect(w.stored.get(BC)).toMatchObject({ priceChf: 180 });
    });

    it("cannot read the catalogue: nothing is written and nothing is pushed, the heartbeat says why", async () => {
      const w = world({ units: [mine(), theirs(180)], stored: [row({ gtinKey: BC, gtin: BC, onHand: 1, qty: 1, ownQty: 1 })], catalogFails: true });
      const push = vi.fn(async () => undefined);
      const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
      expect(r.refused).toMatch(/catalogue prices unreadable.*catalogue unreachable/);
      expect(r.written).toBe(0);
      expect(w.stored.get(BC)).toMatchObject({ onHand: 1, qty: 1 });
      expect(w.heartbeats).toEqual([expect.objectContaining({ error: expect.stringContaining("catalogue prices unreadable") })]);
      expect(push).not.toHaveBeenCalled();
    });
  });

  it("a server without the warehouse tables only publishes what a warehouse machine wrote", async () => {
    const w = world({ tables: ["WarehouseChannelStock"], stored: [row({ pendingPush: "STOCK", changedAt: 7 })], mappings: MAPPINGS });
    const push = vi.fn(async () => undefined);
    const r = await runWarehouseChannelMirror({ q: w.q, exec: w.exec, push, env: LIVE });
    expect(r.skipped).toMatch(/warehouse tables absent/);
    expect(push).toHaveBeenCalledWith({ providerKeys: ["STX_0196149312345"], offerChanged: false });
    expect(w.stored.get("196149312345")).toMatchObject({ qty: 2, pendingPush: null });
    expect(w.heartbeats).toEqual([]);
  });

  it("drop guard: small listings and normal sales pass", () => {
    expect(dropTooLarge(19, 0, {})).toBe(false);
    expect(dropTooLarge(200, 150, {})).toBe(false);
    expect(dropTooLarge(200, 99, {})).toBe(true);
  });
});
