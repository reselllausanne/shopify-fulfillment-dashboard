import { describe, expect, it, vi } from "vitest";
import type { Query } from "./load";
import { needsPush, orderChanges, resolveDue, retryDue, runWarehouseShopifyLeg, shownDrift, siteKeepsOwnPrice, type ShopifyChange, type ShopifyWriter, type ShownVariant } from "./shopify";

const BUSSIGNY = "gid://shopify/Location/1";

/** A database in a few arrays: the mirror table, the listing states, the location mirror, Shopify's variants by barcode. */
function world(init: {
  table?: any[];
  states?: any[];
  bussigny?: { gtin: string | null; variantId: string; inventoryItemId: string; available: number }[];
  known?: { gtin: string; variantId: string; productId: string | null; inventoryItemId: string }[];
  shopify?: Record<string, { variantId: string; productId: string; inventoryItemId: string } | "AMBIGUOUS" | undefined>;
  tables?: string[];
  failApply?: (gtin: string) => boolean;
}) {
  const tables = new Set(init.tables ?? ["WarehouseChannelStock", "WarehouseShopifyListing"]);
  const states = new Map<string, any>((init.states ?? []).map((s) => [s.gtinKey, { attempts: 0, delivery48h: false, ...s }]));
  const heartbeats: { error: string | null; report: any }[] = [];
  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("to_regclass")) return [{ ok: [...tables].some((t) => String(params[0]).includes(`"${t}"`)) ? "yes" : null }];
    if (sql.includes('FROM "WarehouseChannelStock"')) return init.table ?? [];
    if (sql.includes('FROM "WarehouseShopifyListing"')) return [...states.values()];
    if (sql.includes('FROM "ShopifyVariantLocationStock" s\n  WHERE s."locationId"')) return (init.bussigny ?? []).filter((b) => params[0] === BUSSIGNY && b.available > 0);
    if (sql.includes('UNION ALL')) return (init.known ?? []).filter((k) => (params[0] as string[]).includes(k.gtin));
    throw new Error(`unexpected read: ${sql.slice(0, 80)}`);
  }) as unknown as Query & ReturnType<typeof vi.fn>;
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO "WarehouseShopifyListing"')) {
      for (const r of JSON.parse(String(params[0]))) states.set(r.gtinKey, { attempts: 0, delivery48h: false, qty: null, ...states.get(r.gtinKey), ...r, resolvedAt: "2026-12-19 10:00:00" });
    } else if (sql.includes('"pushedAt" = ')) {
      const s = states.get(params[0] as string);
      Object.assign(s, { qty: params[1], priceChf: params[2], owner: params[3], delivery48h: params[4], lastError: null, attempts: 0, pushedAt: "2026-12-19 10:00:00" });
    } else if (sql.includes('"attempts" = "attempts" + 1')) {
      const s = states.get(params[0] as string);
      s.lastError = params[1];
      s.attempts += 1;
    } else if (sql.includes('INSERT INTO "WarehouseChannelStockMeta"')) heartbeats.push({ error: (params[0] as string | null) ?? null, report: JSON.parse(String(params[1])) });
    else throw new Error(`unexpected write: ${sql.slice(0, 80)}`);
    return 1;
  });
  const applied: ShopifyChange[] = [];
  const zeroed: string[] = [];
  const synced: string[][] = [];
  const lookups: string[] = [];
  const shop: ShopifyWriter = {
    async resolveVariant(gtin) {
      lookups.push(gtin);
      const hit = init.shopify?.[gtin];
      if (!hit) return { error: "NOT_ON_SHOPIFY" };
      if (hit === "AMBIGUOUS") return { error: "AMBIGUOUS" };
      return hit;
    },
    async apply(c) {
      if (init.failApply?.(c.target.gtin)) throw new Error("Shopify said no");
      applied.push(c);
      // Like the real writer: the mirror row follows the push.
      for (const b of init.bussigny ?? []) if (b.variantId === c.variant.variantId) b.available = Math.max(0, c.target.qty);
    },
    async zeroBussigny(v) {
      zeroed.push(v.variantId);
      for (const b of init.bussigny ?? []) if (b.variantId === v.variantId) b.available = 0;
    },
    async syncProducts(ids) {
      synced.push(ids);
    },
  };
  return { q, exec, shop, states, heartbeats, applied, synced, lookups, zeroed };
}

const row = (over: Record<string, unknown> = {}) => ({ gtinKey: "196149312345", gtin: "196149312345", name: "Nike Dunk Low Panda", sizeLabel: "EU 42", qty: 1, priceChf: 149, nextOwner: "OWN", ...over });
const live = { WAREHOUSE_SHOPIFY_MIRROR: "live", WAREHOUSE_SHIP_LIVE: "1" };
const V = { variantId: "gid://shopify/ProductVariant/1", productId: "gid://shopify/Product/1", inventoryItemId: "gid://shopify/InventoryItem/1" };

describe("warehouse → Shopify: what must be told", () => {
  it("a new barcode, a count, the 48 h flag, the price in force and the owner each ask for a push; nothing else does", () => {
    const t = { gtinKey: "1", gtin: "1", name: "", sizeLabel: null, qty: 2, priceChf: 120, owner: "NER" };
    expect(needsPush(t, null)).toBe(true);
    expect(needsPush(t, { qty: 2, priceChf: 120, owner: "NER", delivery48h: true })).toBe(false);
    expect(needsPush(t, { qty: 1, priceChf: 120, owner: "NER", delivery48h: true })).toBe(true);
    expect(needsPush(t, { qty: 2, priceChf: 120, owner: "NER", delivery48h: false })).toBe(true);
    expect(needsPush(t, { qty: 2, priceChf: 125, owner: "NER", delivery48h: true })).toBe(true);
    expect(needsPush(t, { qty: 2, priceChf: 120, owner: "TONY", delivery48h: true })).toBe(true);
    // Gone: price and owner no longer matter once Shopify holds zero without them.
    const gone = { ...t, qty: 0, priceChf: null, owner: null };
    expect(needsPush(gone, { qty: 0, priceChf: null, owner: null, delivery48h: false })).toBe(false);
    expect(needsPush({ ...t, qty: 0 }, { qty: 0, priceChf: null, owner: null, delivery48h: false })).toBe(false);
    expect(needsPush(gone, { qty: 0, priceChf: null, owner: null, delivery48h: true })).toBe(true);
  });

  it("pairs leaving go first, then by barcode", () => {
    const c = (gtinKey: string, qty: number, before: number | null): ShopifyChange => ({
      target: { gtinKey, gtin: gtinKey, name: "", sizeLabel: null, qty, priceChf: null, owner: null },
      variant: V,
      before: before == null ? null : { qty: before, priceChf: null, owner: null, delivery48h: before > 0 },
      setPrice: false,
    });
    expect(orderChanges([c("3", 1, null), c("2", 0, 1), c("1", 2, 1), c("0", 0, 3)]).map((x) => x.target.gtinKey)).toEqual(["0", "2", "1", "3"]);
  });

  it("a failing barcode is retried twice at once, then once an hour; an unknown barcode is asked again after a day", () => {
    const base = { gtinKey: "1", gtin: "1", variantId: null, productId: null, inventoryItemId: null, resolveError: null, qty: null, priceChf: null, owner: null, delivery48h: false, lastError: "x", pushedAt: null, attempts: 0 };
    const now = Date.parse("2026-12-19T12:00:00Z");
    expect(retryDue({ ...base, attempts: 2, resolvedAt: "2026-12-19 11:59:00" }, now)).toBe(true);
    expect(retryDue({ ...base, attempts: 3, resolvedAt: "2026-12-19 11:30:00" }, now)).toBe(false);
    expect(retryDue({ ...base, attempts: 3, resolvedAt: "2026-12-19 10:30:00" }, now)).toBe(true);
    expect(resolveDue(undefined, now)).toBe(true);
    expect(resolveDue({ ...base, resolveError: "NOT_ON_SHOPIFY", resolvedAt: "2026-12-19 02:00:00" }, now)).toBe(false);
    expect(resolveDue({ ...base, resolveError: "NOT_ON_SHOPIFY", resolvedAt: "2026-12-18 02:00:00" }, now)).toBe(true);
    expect(resolveDue({ ...base, variantId: "v", productId: "p", inventoryItemId: "i", resolvedAt: "2026-12-01 02:00:00" }, now)).toBe(false);
    // Known variant, unknown page: the price could not be written, so it is asked again.
    expect(resolveDue({ ...base, variantId: "v", inventoryItemId: "i", resolvedAt: "2026-12-01 02:00:00" }, now)).toBe(true);
  });
});

describe("warehouse → Shopify: one pass", () => {
  it("off: nothing read; shadow: variants resolved and differences reported, Shopify never written", async () => {
    const off = world({ table: [row()] });
    expect((await runWarehouseShopifyLeg({ ...off, bussignyLocationId: BUSSIGNY, env: {} })).skipped).toMatch(/off/);
    expect(off.q).not.toHaveBeenCalled();

    const w = world({ table: [row(), row({ gtinKey: "2", gtin: "2", name: "Unknown", qty: 1 })], shopify: { "196149312345": V } });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: { WAREHOUSE_SHOPIFY_MIRROR: "shadow" } });
    expect(r).toMatchObject({ mode: "shadow", targets: 2, resolvedNow: 1, notOnShopify: 1, pending: 1, applied: 0 });
    expect(r.sample[0]).toMatchObject({ gtin: "196149312345", qty: 1, before: null, price: 149, owner: "OWN" });
    expect(w.applied).toEqual([]);
    expect(w.states.get("196149312345")).toMatchObject({ variantId: V.variantId, productId: V.productId, inventoryItemId: V.inventoryItemId, resolveError: null });
    expect(w.states.get("2")).toMatchObject({ variantId: null, resolveError: "NOT_ON_SHOPIFY" });
    expect(w.heartbeats.at(-1)).toMatchObject({ error: null, report: { pending: 1 } });
  });

  it("« live » without WAREHOUSE_SHIP_LIVE still runs as shadow", async () => {
    const w = world({ table: [row()], shopify: { "196149312345": V } });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: { WAREHOUSE_SHOPIFY_MIRROR: "live" } });
    expect(r.mode).toBe("shadow");
    expect(w.applied).toEqual([]);
  });

  it("live: the variant is found in this database first (no Shopify lookup when it already knows the product), the change is written and recorded", async () => {
    const w = world({ table: [row({ nextOwner: "NER", priceChf: 107 })], known: [{ gtin: "0196149312345", ...V }] });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(w.lookups).toEqual([]);
    expect(r).toMatchObject({ mode: "live", resolvedNow: 1, pending: 1, applied: 1, failed: 0 });
    expect(w.applied[0]).toMatchObject({ target: { qty: 1, priceChf: 107, owner: "NER" }, variant: V, before: null, setPrice: true });
    expect(w.states.get("196149312345")).toMatchObject({ qty: 1, priceChf: 107, owner: "NER", delivery48h: true, lastError: null });
    expect(w.synced).toEqual([[V.productId]]);

    // Same table next pass: nothing to do.
    const again = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(again).toMatchObject({ pending: 0, applied: 0 });
    expect(w.applied).toHaveLength(1);
  });

  it("Essentials: Galaxus gets the warehouse 69, the site keeps its 129 (quantity and flags still written)", async () => {
    const w = world({ table: [row({ name: "Fear of God Essentials Fleece Hoodie Light Heather Gray", priceChf: 69 })], known: [{ gtin: "196149312345", ...V }] });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ applied: 1, failed: 0 });
    expect(w.applied[0]).toMatchObject({ target: { qty: 1, priceChf: 69 }, setPrice: false });
    // A later price move on the warehouse side still never rewrites the site price.
    const w2 = world({ table: [row({ name: "Fear of God Essentials Fleece Hoodie Light Heather Gray", priceChf: 59 })], known: [{ gtin: "196149312345", ...V }],
      states: [{ gtinKey: "196149312345", gtin: "196149312345", variantId: V.variantId, productId: V.productId, inventoryItemId: V.inventoryItemId, resolvedAt: "2026-12-19 10:00:00", qty: 1, priceChf: 69, owner: "OWN", delivery48h: true }] });
    await runWarehouseShopifyLeg({ ...w2, bussignyLocationId: BUSSIGNY, env: live });
    expect(w2.applied[0]).toMatchObject({ target: { priceChf: 59 }, setPrice: false });
  });

  it("which products keep their own site price", () => {
    expect(siteKeepsOwnPrice({ name: "Fear of God Essentials Fleece Essential Sweatpant (FW24) Black", gtin: "1" }, null)).toBe(true);
    expect(siteKeepsOwnPrice({ name: "Essentials Shorts Light Oatmeal (SS22)", gtin: "1" }, null)).toBe(true);
    expect(siteKeepsOwnPrice({ name: "Bape Tee", gtin: "1" }, "gid://shopify/Product/15139794682242")).toBe(true); // a lane product id
    expect(siteKeepsOwnPrice({ name: "Birkenstock Arizona Essentials EVA Black", gtin: "1" }, null)).toBe(false);
    expect(siteKeepsOwnPrice({ name: "Crocs Classic Clog Lightning McQueen", gtin: "1" }, null)).toBe(false); // lane without a site price
    expect(siteKeepsOwnPrice({ name: "Nike Dunk Low Panda", gtin: "1" }, V.productId)).toBe(false);
  });

  it("a variant the location mirror knows without its product is asked to Shopify once, then kept", async () => {
    const w = world({ table: [row()], known: [{ gtin: "196149312345", variantId: V.variantId, productId: null, inventoryItemId: V.inventoryItemId }], shopify: { "196149312345": V } });
    await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(w.lookups).toEqual(["196149312345"]);
    expect(w.states.get("196149312345")).toMatchObject({ productId: V.productId });
    await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(w.lookups).toHaveLength(1);
  });

  it("the last pair leaves: zero, no price, no owner; the price is not rewritten", async () => {
    const w = world({
      table: [row({ qty: 0, priceChf: null, nextOwner: null })],
      states: [{ gtinKey: "196149312345", gtin: "196149312345", ...V, resolveError: null, resolvedAt: "2026-12-19 09:00:00", qty: 1, priceChf: 149, owner: "OWN", delivery48h: true, pushedAt: "2026-12-19 09:00:00", lastError: null }],
    });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ pending: 1, applied: 1 });
    expect(w.applied[0]).toMatchObject({ target: { qty: 0 }, before: { qty: 1, priceChf: 149 }, setPrice: false });
    expect(w.states.get("196149312345")).toMatchObject({ qty: 0, priceChf: null, owner: null, delivery48h: false });
  });

  it("a Bussigny quantity for a barcode the warehouse does not publish is an orphan: zeroed, never priced, and once", async () => {
    const w = world({ table: [row()], known: [{ gtin: "196149312345", ...V }], bussigny: [{ gtin: "0888888888888", variantId: "gid://shopify/ProductVariant/9", inventoryItemId: "gid://shopify/InventoryItem/9", available: 2 }] });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ orphans: 1, pending: 2, applied: 2 });
    const orphan = w.applied.find((c) => c.target.orphan)!;
    expect(orphan).toMatchObject({ target: { qty: 0, priceChf: null, owner: null }, variant: { variantId: "gid://shopify/ProductVariant/9" }, setPrice: false });
    expect(w.lookups).toEqual([]);
    // The mirror row now says 0: nothing left to tell. (Shown again later by Shopify: zeroed again, see below.)
    const again = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(again).toMatchObject({ orphans: 0, pending: 0 });
  });

  it("Shopify shows more than the warehouse for a barcode already told: pushed again, downwards only (2026-12-23)", async () => {
    const told = { gtinKey: "196149312345", gtin: "196149312345", ...V, resolveError: null, resolvedAt: "2026-12-21 15:40:00", qty: 0, priceChf: null, owner: null, delivery48h: false, pushedAt: "2026-12-21 15:40:00", lastError: null };
    const w = world({ table: [row({ qty: 0, priceChf: null, nextOwner: null })], states: [told], bussigny: [{ gtin: "196149312345", variantId: V.variantId, inventoryItemId: V.inventoryItemId, available: 1 }] });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ excess: 1, pending: 1, applied: 1 });
    expect(w.applied[0]).toMatchObject({ target: { qty: 0 }, variant: { variantId: V.variantId } });
    // Shopify below the warehouse (a sale on its way): never pushed back up from here.
    const w2 = world({ table: [row({ qty: 1 })], states: [{ ...told, qty: 1, priceChf: 149, owner: "OWN", delivery48h: true }], bussigny: [] });
    expect(await runWarehouseShopifyLeg({ ...w2, bussignyLocationId: BUSSIGNY, env: live })).toMatchObject({ pending: 0, applied: 0 });
  });

  it("Bussigny stock with no warehouse barcode behind it (no barcode, a second page) goes to zero; the pair's own variant stays", async () => {
    const w = world({
      table: [row()],
      states: [{ gtinKey: "196149312345", gtin: "196149312345", ...V, resolveError: null, resolvedAt: "2026-12-21 15:40:00", qty: 1, priceChf: 149, owner: "OWN", delivery48h: true, pushedAt: "2026-12-21 15:40:00", lastError: null }],
      bussigny: [
        { gtin: "196149312345", variantId: V.variantId, inventoryItemId: V.inventoryItemId, available: 1 },
        { gtin: "196149312345", variantId: "gid://shopify/ProductVariant/77", inventoryItemId: "gid://shopify/InventoryItem/77", available: 1 },
        { gtin: null, variantId: "gid://shopify/ProductVariant/88", inventoryItemId: "gid://shopify/InventoryItem/88", available: 4 },
      ],
    });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ strays: 2, pending: 0 });
    expect(w.zeroed.sort()).toEqual(["gid://shopify/ProductVariant/77", "gid://shopify/ProductVariant/88"]);
    expect((await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live })).strays).toBe(0);
    // Shadow: counted, not written.
    const w3 = world({ table: [], bussigny: [{ gtin: null, variantId: "gid://shopify/ProductVariant/88", inventoryItemId: "gid://shopify/InventoryItem/88", available: 4 }] });
    expect(await runWarehouseShopifyLeg({ ...w3, bussignyLocationId: BUSSIGNY, env: { WAREHOUSE_SHOPIFY_MIRROR: "shadow" } })).toMatchObject({ strays: 1 });
    expect(w3.zeroed).toEqual([]);
  });

  it("two barcodes of one size on one page (EU code in the warehouse, US code on Shopify): that page is ours, never zeroed (2026-12-23)", async () => {
    // The pair is in the warehouse under its EU code; the page shows the US code; the old US-code row says 0.
    const eu = { gtinKey: "4066755585779", gtin: "4066755585779", ...V, resolveError: null, resolvedAt: "2026-12-22 17:00:00", qty: 1, priceChf: 149, owner: "OWN", delivery48h: true, pushedAt: "2026-12-22 17:00:00", lastError: null };
    const us = { ...eu, gtinKey: "196472997259", gtin: "196472997259", qty: 0, priceChf: null, owner: null, delivery48h: false, pushedAt: "2026-12-21 15:40:00" };
    const w = world({
      table: [row({ gtinKey: "4066755585779", gtin: "4066755585779" })],
      states: [eu, us],
      bussigny: [{ gtin: "196472997259", variantId: V.variantId, inventoryItemId: V.inventoryItemId, available: 1 }],
    });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ orphans: 0, strays: 0, pending: 0, applied: 0 });
    expect(w.zeroed).toEqual([]);
  });

  it("several warehouse barcodes on one variant: written once, with their summed count, recorded on each", async () => {
    const a = { gtinKey: "4066755585779", gtin: "4066755585779", ...V, resolveError: null, resolvedAt: "2026-12-22 17:00:00", qty: null, priceChf: null, owner: null, delivery48h: false, pushedAt: null, lastError: null };
    const b = { ...a, gtinKey: "196472997259", gtin: "196472997259" };
    const w = world({
      table: [row({ gtinKey: "4066755585779", gtin: "4066755585779", qty: 1 }), row({ gtinKey: "196472997259", gtin: "196472997259", qty: 2 })],
      states: [a, b],
    });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ pending: 1, applied: 1 });
    expect(w.applied[0]).toMatchObject({ target: { qty: 3, gtinKey: "196472997259" }, variant: { variantId: V.variantId } });
    expect(w.states.get("4066755585779")).toMatchObject({ qty: 3, delivery48h: true });
    expect(w.states.get("196472997259")).toMatchObject({ qty: 3, delivery48h: true });
    expect(await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live })).toMatchObject({ pending: 0 });
    // One of the two sells out: the variant goes to the other's count, never to 0.
    const w2 = world({
      table: [row({ gtinKey: "4066755585779", gtin: "4066755585779", qty: 0 }), row({ gtinKey: "196472997259", gtin: "196472997259", qty: 2 })],
      states: [...w.states.values()].map((s) => ({ ...s })),
      bussigny: [{ gtin: "196472997259", variantId: V.variantId, inventoryItemId: V.inventoryItemId, available: 3 }],
    });
    await runWarehouseShopifyLeg({ ...w2, bussignyLocationId: BUSSIGNY, env: live });
    expect(w2.applied.map((c) => c.target.qty)).toEqual([2]);
  });

  it("a barcode still waiting for its variant: the Bussigny row of that barcode is left alone this pass", async () => {
    const w = world({ table: [row()], bussigny: [{ gtin: "196149312345", variantId: V.variantId, inventoryItemId: V.inventoryItemId, available: 1 }] });
    // No known variant, Shopify lookups exhausted: simulate by NOT_ON_SHOPIFY for now → unresolved.
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ orphans: 0, strays: 0 });
    expect(w.zeroed).toEqual([]);
  });

  it("two Shopify variants for one barcode: ambiguous, never written", async () => {
    const w = world({ table: [row()], known: [{ gtin: "196149312345", ...V }, { gtin: "196149312345", ...V, variantId: "gid://shopify/ProductVariant/2" }], shopify: { "196149312345": "AMBIGUOUS" } });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ ambiguous: 1, pending: 0, applied: 0 });
    expect(w.states.get("196149312345")).toMatchObject({ resolveError: "AMBIGUOUS", variantId: null });
  });

  it("two variants in this database but one on Shopify (stale rows): Shopify's answer wins", async () => {
    const w = world({ table: [row()], known: [{ gtin: "196149312345", ...V }, { gtin: "196149312345", ...V, variantId: "gid://shopify/ProductVariant/2" }], shopify: { "196149312345": V as any } });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r).toMatchObject({ ambiguous: 0, resolvedNow: 1 });
    expect(w.lookups).toEqual(["196149312345"]);
  });

  it("a refused write is recorded on its barcode and retried; the others go through; the batch is bounded", async () => {
    const table = [row(), row({ gtinKey: "2", gtin: "2", name: "B" }), row({ gtinKey: "3", gtin: "3", name: "C" })];
    const known = table.map((t, i) => ({ gtin: t.gtin, variantId: `v${i}`, productId: `p${i}`, inventoryItemId: `i${i}` }));
    const w = world({ table, known, failApply: (g) => g === "2" });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: { ...live, WAREHOUSE_SHOPIFY_MIRROR_BATCH: "2" } });
    expect(r).toMatchObject({ pending: 3, applied: 1, failed: 1 });
    expect(r.errors[0]).toMatch(/^2: Shopify said no/);
    expect(w.states.get("2")).toMatchObject({ lastError: "Shopify said no", attempts: 1, qty: null });
    const r2 = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: { ...live, WAREHOUSE_SHOPIFY_MIRROR_BATCH: "2" } });
    expect(r2).toMatchObject({ pending: 2, applied: 1, failed: 1 });
    expect(w.states.get("3")).toMatchObject({ qty: 1 });
  });

  it("a missing table says so, nothing else", async () => {
    const w = world({ table: [row()], tables: ["WarehouseChannelStock"] });
    const r = await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live });
    expect(r.skipped).toMatch(/WarehouseShopifyListing absent/);
    expect(w.exec).not.toHaveBeenCalled();
  });
});

describe("warehouse → Shopify: what the shop really shows (hourly read-back)", () => {
  const right: ShownVariant = { price: 88.89, priceLocked: true, delivery48h: true, owner: "NER", dropship: 0, negativeAt: [] };
  const told = { ...V, gtinKey: "196149312345", gtin: "196149312345", qty: 1, priceChf: 88.89, owner: "NER", delivery48h: true, resolvedAt: "2026-12-21 15:00:00", pushedAt: "2026-12-21 15:16:00" };
  const table = [row({ name: "adidas Samba", priceChf: 88.89, nextOwner: "NER" })];

  it("names what is not ours any more, and leaves alone the prices the site keeps", () => {
    const t = { name: "adidas Samba", gtin: "196149312345", priceChf: 88.89, owner: "NER" };
    expect(shownDrift(t, V.productId, V.variantId, right)).toEqual([]);
    expect(shownDrift(t, V.productId, V.variantId, { ...right, price: 196, priceLocked: false, owner: null, dropship: 1 })).toEqual(["propriétaire", "verrou du prix", "stock StockX ouvert", "prix"]);
    // No price of ours: the StockX price stands, without a lock.
    expect(shownDrift({ ...t, priceChf: null }, V.productId, V.variantId, { ...right, price: 196, priceLocked: false })).toEqual([]);
    expect(shownDrift({ ...t, name: "Fear of God Essentials Hoodie", priceChf: 69 }, V.productId, V.variantId, { ...right, price: 129 })).toEqual([]);
  });

  it("a size told once and undone since is told again, price included; without read-back nobody sees it", async () => {
    const w = world({ table, states: [told] });
    const shown = vi.fn(async () => new Map([[V.variantId, { ...right, price: 196, priceLocked: false, owner: null }]]));
    const exec: any = async (sql: string, params: any[]) => {
      if (sql.includes('SET "qty" = NULL')) {
        for (const k of params[0]) Object.assign(w.states.get(k), { qty: null, priceChf: null });
        return 1;
      }
      return w.exec(sql, params);
    };
    const run = (readBack: boolean) => runWarehouseShopifyLeg({ q: w.q, exec, shop: { ...w.shop, readVariants: shown }, bussignyLocationId: BUSSIGNY, env: live, readBack });
    expect((await run(false)).applied).toBe(0);
    expect(shown).not.toHaveBeenCalled();
    const r = await run(true);
    expect(r).toMatchObject({ drifted: 1, applied: 1 });
    expect(w.applied[0]).toMatchObject({ setPrice: true, target: { priceChf: 88.89, owner: "NER" } });
    expect(w.states.get("196149312345")).toMatchObject({ qty: 1, priceChf: 88.89, owner: "NER" });
  });

  it("a count below zero elsewhere, which hides our pair, goes back to zero", async () => {
    const w = world({ table, states: [told] });
    const cleared: unknown[] = [];
    const shop: ShopifyWriter = { ...w.shop, readVariants: async () => new Map([[V.variantId, { ...right, negativeAt: ["loc-antica"] }]]), clearNegative: async (item, places) => void cleared.push([item, places]) };
    expect(await runWarehouseShopifyLeg({ ...w, shop, bussignyLocationId: BUSSIGNY, env: live, readBack: true })).toMatchObject({ drifted: 0, unhidden: 1, applied: 0 });
    expect(cleared).toEqual([[V.inventoryItemId, ["loc-antica"]]]);
    // « shadow » never writes to the shop.
    await runWarehouseShopifyLeg({ ...w, shop, bussignyLocationId: BUSSIGNY, env: { ...live, WAREHOUSE_SHOPIFY_MIRROR: "shadow" }, readBack: true });
    expect(cleared).toHaveLength(1);
  });

  it("a price recorded as told while the page was unknown is written once the page is known", async () => {
    const w = world({ table, states: [{ ...told, productId: null }], shopify: { "196149312345": V } });
    expect((await runWarehouseShopifyLeg({ ...w, bussignyLocationId: BUSSIGNY, env: live })).applied).toBe(1);
    expect(w.applied[0]).toMatchObject({ setPrice: true, variant: { productId: V.productId } });
  });
});
