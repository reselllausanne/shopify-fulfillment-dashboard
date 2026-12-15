import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import * as exceptions from "../exceptions";
import * as items from "../items";
import type { CatalogCandidate } from "../types";
import { HAS_DB, admin, closeTestDb, expectCode, makeItem, op, randomGtin, testDb } from "./harness";

/**
 * W-51 — « comme StockX, tous les GTIN du même produit sur la pointure » : an item created or identified from a
 * catalogue candidate carries ALL the known GTINs of that variant as aliases, so scanning any regional code
 * (US UPC, EU EAN, Asia…) finds the same item. Never rebinds a code owned by another item.
 */

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

const candidate = (over: Partial<CatalogCandidate> = {}): CatalogCandidate => ({
  source: "KICKDB",
  gtin: randomGtin(),
  brand: "Nike",
  name: `Dunk Low ${randomUUID().slice(0, 6)}`,
  styleCode: `DD${Math.floor(Math.random() * 1e4)}-100`,
  colorway: "Panda",
  sizeSystem: "US",
  sizeLabel: "US 9",
  sizeEu: "42.5",
  sizeUs: "9",
  imageUrl: null,
  kickdbVariantId: null,
  supplierVariantId: null,
  ...over,
});

const resolved = async (gtin: string) => {
  const r = await items.resolveGtin(testDb(), gtin);
  return r.status === "ITEM" ? r.item.id : r.status;
};

d("W-51 — all GTINs of a variant resolve to the same item (candidate data)", () => {
  it("an item created from a candidate with 3 GTINs: scanning each one finds it", async () => {
    const [a, b, c] = [randomGtin(), randomGtin(), randomGtin()];
    const { item, created, gtinLinks } = await items.createItemFromCandidate(testDb(), candidate({ gtin: a, altGtins: [b, c] }), null, admin);
    expect(created).toBe(true);
    expect(gtinLinks?.linked.sort()).toEqual([b, c].sort()); // the primary one is the item's own
    expect(gtinLinks?.conflicts).toEqual([]);
    for (const g of [a, b, c]) expect(await resolved(g), g).toBe(item.id);
    expect((await items.listItemGtins(testDb(), item.id)).map((x) => x.gtin).sort()).toEqual([a, b, c].sort());
    // The primary GTIN stays the first one.
    expect((await items.listItemGtins(testDb(), item.id))[0]).toMatchObject({ gtin: a, primary: true });
  });

  it("zero-padded forms of a code are the same trade item (UPC-12 / EAN-13), no duplicate alias", async () => {
    const upc = randomGtin().slice(1); // 12 digits (checksum is of the 13-digit form, so build a valid UPC-12 from it)
    const ean = `0${upc}`;
    const { item } = await items.createItemFromCandidate(testDb(), candidate({ gtin: ean, altGtins: [upc] }), null, admin);
    expect(await resolved(upc)).toBe(item.id);
    expect(await resolved(ean)).toBe(item.id);
    expect((await items.listItemGtins(testDb(), item.id)).length).toBeLessThanOrEqual(1);
  });

  it("replaying the same candidate changes nothing (idempotent) and returns the same item", async () => {
    const [a, b] = [randomGtin(), randomGtin()];
    const cand = candidate({ gtin: a, altGtins: [b] });
    const first = await items.createItemFromCandidate(testDb(), cand, null, admin);
    const replay = await items.createItemFromCandidate(testDb(), cand, null, admin);
    expect(replay.created).toBe(false);
    expect(replay.item.id).toBe(first.item.id);
    expect(replay.gtinLinks).toMatchObject({ linked: [], conflicts: [] });
    expect(replay.gtinLinks?.already).toEqual([b]);
    expect((await items.listItemGtins(testDb(), first.item.id)).length).toBe(2);
  });

  it("identifying an EXISTING item from a candidate that brings a new regional code links it too (backfill)", async () => {
    const [a, b] = [randomGtin(), randomGtin()];
    const existing = await makeItem(testDb(), { gtin: a });
    const r = await items.createItemFromCandidate(testDb(), candidate({ gtin: a, altGtins: [b] }), null, admin);
    expect(r.created).toBe(false);
    expect(r.item.id).toBe(existing.id);
    expect(r.gtinLinks?.linked).toEqual([b]);
    expect(await resolved(b)).toBe(existing.id);
  });

  it("a code owned by ANOTHER item is never rebound: reported as a conflict and as a discrepancy, the rest is linked", async () => {
    const [a, b, taken] = [randomGtin(), randomGtin(), randomGtin()];
    const other = await makeItem(testDb(), { gtin: taken, name: "Autre modèle", sizeLabel: "44" });
    const { item, gtinLinks } = await items.createItemFromCandidate(testDb(), candidate({ gtin: a, altGtins: [taken, b] }), null, admin);
    expect(gtinLinks?.linked).toEqual([b]);
    expect(gtinLinks?.conflicts).toEqual([{ gtin: taken, ownerItemId: other.id, ownerItemName: "Autre modèle", ownerSizeLabel: "44", ownerStatus: "ACTIVE" }]);
    expect(await resolved(taken)).toBe(other.id); // still the first owner
    expect(await resolved(b)).toBe(item.id);
    const ex = await testDb().$queryRaw<{ type: string; rawCode: string; details: any }[]>`
      SELECT "type", "rawCode", "details" FROM "WarehouseException" WHERE "opKey" = ${`gtin-link-conflict:${item.id}:${taken.replace(/^0+/, "")}`}`;
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ type: "AMBIGUOUS_GTIN", rawCode: taken, details: { kind: "GTIN_LINK_CONFLICT", itemId: item.id, ownerItemId: other.id } });
    // Replay: still one discrepancy (idempotent), same report.
    const replay = await items.createItemFromCandidate(testDb(), candidate({ gtin: a, altGtins: [taken, b] }), null, admin);
    expect(replay.gtinLinks?.conflicts).toHaveLength(1);
    expect(
      await testDb().$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "WarehouseException" WHERE "opKey" = ${`gtin-link-conflict:${item.id}:${taken.replace(/^0+/, "")}`}`
    ).toEqual([{ n: 1 }]);
    expect(exceptions.EXCEPTION_LABELS.AMBIGUOUS_GTIN).toBe("GTIN ambigu");
  });

  it("unusable codes are skipped (carton code, bad check digit, junk), never linked", async () => {
    const good = randomGtin();
    const badSum = `${good.slice(0, 12)}${(Number(good[12]) + 1) % 10}`;
    const { item, gtinLinks } = await items.createItemFromCandidate(testDb(), candidate({ gtin: randomGtin(), altGtins: [good, badSum, "12x4", "10012345678902"] }), null, admin);
    expect(gtinLinks?.linked).toContain(good);
    expect(gtinLinks?.skipped.map((s) => s.reason).sort()).toEqual(["CHECKSUM", "INVALID", "PACKAGING"].sort());
    expect(await resolved(badSum)).toBe("UNKNOWN");
    expect((await items.listItemGtins(testDb(), item.id)).length).toBe(2);
  });

  it("the scanned code is registered too, even with an odd check digit, and a taken one is reported", async () => {
    const odd = randomGtin(); // valid; make an invalid-checksum 13-digit code out of it
    const scanned = `${odd.slice(0, 12)}${(Number(odd[12]) + 3) % 10}`;
    const { item } = await items.createItemFromCandidate(testDb(), candidate(), scanned, admin);
    expect(await resolved(scanned)).toBe(item.id);
    const taken = randomGtin();
    await makeItem(testDb(), { gtin: taken });
    const r = await items.createItemFromCandidate(testDb(), candidate(), taken, admin);
    expect(r.gtinLinks?.conflicts.map((c) => c.gtin)).toEqual([taken]);
  });
});

d("W-51 — GTINs the catalogue tables know for the same variant (read only)", () => {
  async function seedCatalog() {
    const db = testDb();
    const tag = randomUUID().slice(0, 8);
    const productId = randomUUID();
    const mkVariant = async (sizeUs: string, sizeEu: string, gtin: string | null, ean: string | null) => {
      const id = randomUUID();
      await db.$executeRaw`INSERT INTO "KickDBVariant" ("id", "kickdbVariantId", "productId", "sizeUs", "sizeEu", "gtin", "ean", "updatedAt")
        VALUES (${id}, ${`kv-${id}`}, ${productId}, ${sizeUs}, ${sizeEu}, ${gtin}, ${ean}, now())`;
      return id;
    };
    await db.$executeRaw`INSERT INTO "KickDBProduct" ("id", "kickdbProductId", "styleId", "name", "brand", "colorway", "updatedAt")
      VALUES (${productId}, ${`kp-${tag}`}, ${`GL-${tag}`}, ${`Gazelle ${tag}`}, 'adidas', 'Bold', now())`;
    const us = randomGtin();
    const eu = randomGtin();
    const asia = randomGtin();
    const dupRowUpc = randomGtin();
    const otherSizeUpc = randomGtin();
    const v9 = await mkVariant("US M 9", "42 2/3", us, eu);
    const v9dup = await mkVariant("US M 9", "42 2/3", dupRowUpc, null); // duplicated regional row of the same size
    const v10 = await mkVariant("US M 10", "44", otherSizeUpc, randomGtin()); // another size: must never be linked
    const sv = async (supplierVariantId: string, gtin: string) =>
      db.$executeRaw`INSERT INTO "SupplierVariant" ("id", "supplierVariantId", "supplierSku", "gtin", "price", "stock", "sizeRaw", "updatedAt")
        VALUES (${randomUUID()}, ${supplierVariantId}, ${supplierVariantId}, ${gtin}, 100, 1, 'EU 42 2/3', now())`;
    await sv(`ner:${tag}-9`, asia);
    await sv(`stx_${tag}-9`, us);
    const map = async (supplierVariantId: string, kickId: string, gtin: string, status = "SUPPLIER_GTIN") =>
      db.$executeRaw`INSERT INTO "VariantMapping" ("id", "supplierVariantId", "kickdbVariantId", "gtin", "status", "updatedAt")
        VALUES (${randomUUID()}, ${supplierVariantId}, ${kickId}, ${gtin}, ${status}, now())`;
    await map(`ner:${tag}-9`, v9, asia);
    await map(`stx_${tag}-9`, v9, us);
    const pendingGtin = randomGtin();
    await sv(`pending:${tag}`, pendingGtin);
    await map(`pending:${tag}`, v9, pendingGtin, "PENDING_GTIN");
    const cleanup = async () => {
      await db.$executeRaw`DELETE FROM "VariantMapping" WHERE "kickdbVariantId" IN (${v9}, ${v9dup}, ${v10})`;
      await db.$executeRaw`DELETE FROM "SupplierVariant" WHERE "supplierVariantId" LIKE ${`%${tag}%`}`;
      await db.$executeRaw`DELETE FROM "KickDBProduct" WHERE "id" = ${productId}`; // cascades to variants
    };
    return { tag, v9, v9dup, v10, us, eu, asia, dupRowUpc, otherSizeUpc, pendingGtin, nerSupplierVariantId: `ner:${tag}-9`, cleanup };
  }

  it("findVariantGtins from a KickDB row: its UPC + EAN, the duplicated row of the same size, the mapped supplier offers; not another size, not a PENDING mapping", async () => {
    const s = await seedCatalog();
    try {
      const got = (await items.findVariantGtins(testDb(), { kickdbVariantId: s.v9 })).sort();
      expect([...new Set(got)].sort()).toEqual([s.us, s.eu, s.asia, s.dupRowUpc].sort());
      expect(got).not.toContain(s.otherSizeUpc);
      expect(got).not.toContain(s.pendingGtin);
    } finally {
      await s.cleanup();
    }
  });

  it("starting from a supplier row (NER EAN) the same variant GTINs are found through its mapping", async () => {
    const s = await seedCatalog();
    try {
      const got = new Set(await items.findVariantGtins(testDb(), { supplierVariantId: s.nerSupplierVariantId }));
      for (const g of [s.us, s.eu, s.asia, s.dupRowUpc]) expect(got.has(g), g).toBe(true);
      expect(got.has(s.otherSizeUpc)).toBe(false);
    } finally {
      await s.cleanup();
    }
  });

  it("the scan lookup offers the other GTINs on the candidate; creating the item links them all, from either scanned code", async () => {
    const s = await seedCatalog();
    try {
      const lookup = await items.resolveGtin(testDb(), s.us);
      expect(lookup.status).toBe("CANDIDATES");
      if (lookup.status !== "CANDIDATES") return;
      const cand = lookup.candidates.find((c) => c.source === "KICKDB")!;
      expect(cand.altGtins?.slice().sort()).toEqual([s.eu, s.asia, s.dupRowUpc].sort());
      const { item, gtinLinks } = await items.createItemFromCandidate(testDb(), cand, s.us, admin);
      expect(gtinLinks?.conflicts).toEqual([]);
      for (const g of [s.us, s.eu, s.asia, s.dupRowUpc]) expect(await resolved(g), g).toBe(item.id);
      expect(await resolved(s.otherSizeUpc)).not.toBe(item.id);
      // A client that only sends the bare candidate (no altGtins) still gets the full set: the server reads the catalogue.
      const bare = await items.createItemFromCandidate(testDb(), { ...cand, altGtins: undefined }, null, admin);
      expect(bare.item.id).toBe(item.id);
      expect(bare.gtinLinks?.linked).toEqual([]);
      // The sibling KickDB row of the same size resolves to the same item as well, when it is the scanned code.
      expect(await resolved(s.dupRowUpc)).toBe(item.id);
    } finally {
      await s.cleanup();
    }
  });

  it("a supplier-variant candidate (scanned NER EAN, nothing in KickDB by code) also pulls the US UPC", async () => {
    const s = await seedCatalog();
    try {
      const cand = candidate({ source: "SUPPLIER_VARIANT", gtin: s.asia, supplierVariantId: s.nerSupplierVariantId, sizeLabel: "EU 42 2/3", sizeEu: null, sizeUs: null });
      const { item } = await items.createItemFromCandidate(testDb(), cand, null, admin);
      for (const g of [s.us, s.eu, s.asia]) expect(await resolved(g), g).toBe(item.id);
    } finally {
      await s.cleanup();
    }
  });
});

d("W-51 — staff gesture « Lier un autre GTIN »", () => {
  it("links a typed / scanned GTIN, resolves to the item, replays with the same key without a second write", async () => {
    const item = await makeItem(testDb());
    const g = randomGtin();
    const key = op("lg");
    const r = await items.linkItemGtin(testDb(), { opKey: key, itemId: item.id, gtin: g }, admin);
    expect(r).toMatchObject({ linked: true, gtin: g, replayed: false });
    expect(await resolved(g)).toBe(item.id);
    const replay = await items.linkItemGtin(testDb(), { opKey: key, itemId: item.id, gtin: g }, admin);
    expect(replay).toMatchObject({ linked: true, replayed: true });
    // A new gesture for a code already linked here is a no-op, not an error.
    expect(await items.linkItemGtin(testDb(), { opKey: op("lg"), itemId: item.id, gtin: g }, admin)).toMatchObject({ linked: false });
    expect((await items.listItemGtins(testDb(), item.id)).map((x) => x.gtin)).toContain(g);
  });

  it("refuses a GTIN already bound to another item and names it; nothing moves", async () => {
    const [a, b] = [await makeItem(testDb(), { name: "Premier", sizeLabel: "41" }), await makeItem(testDb(), { name: "Second", sizeLabel: "43" })];
    const err = await expectCode(items.linkItemGtin(testDb(), { opKey: op("lg"), itemId: b.id, gtin: a.gtin! }, admin), "GTIN_BOUND_ELSEWHERE");
    expect(err.status).toBe(409);
    expect(err.message).toContain("Premier");
    expect(err.message).toContain("41");
    expect(err.details).toMatchObject({ gtin: a.gtin, ownerItemId: a.id, ownerItemName: "Premier" });
    expect(await resolved(a.gtin!)).toBe(a.id);
    // The padded form of an owned code is the same code.
    await expectCode(items.linkItemGtin(testDb(), { opKey: op("lg"), itemId: b.id, gtin: `0${a.gtin}` }, admin), "GTIN_BOUND_ELSEWHERE");
  });

  it("refuses a bad format, a wrong check digit, a carton code and an unknown or merged item", async () => {
    const item = await makeItem(testDb());
    const good = randomGtin();
    await expectCode(items.linkItemGtin(testDb(), { opKey: op("lg"), itemId: item.id, gtin: "abc" }, admin), "INVALID_INPUT");
    await expectCode(items.linkItemGtin(testDb(), { opKey: op("lg"), itemId: item.id, gtin: `${good.slice(0, 12)}${(Number(good[12]) + 1) % 10}` }, admin), "INVALID_INPUT");
    await expectCode(items.linkItemGtin(testDb(), { opKey: op("lg"), itemId: item.id, gtin: "10012345678902" }, admin), "INVALID_INPUT");
    await expectCode(items.linkItemGtin(testDb(), { opKey: op("lg"), itemId: randomUUID(), gtin: good }, admin), "NOT_FOUND");
    expect(await resolved(good)).toBe("UNKNOWN");
  });
});
