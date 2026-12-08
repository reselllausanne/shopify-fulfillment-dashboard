import { describe, expect, it } from "vitest";
import { compareStock, countedPairs, gtinKey, toStockScope, type ShopStockLine, type WarehouseStockItem } from "../shopStock";

const item = (id: string, gtins: string[], patch: Partial<WarehouseStockItem> = {}): WarehouseStockItem => ({
  itemId: id,
  name: `Modèle ${id}`,
  brand: "Test",
  sizeLabel: "42",
  imageUrl: null,
  gtins,
  authorizedOwn: 0,
  authorizedPartner: 0,
  storageOnlyOwn: 0,
  storageOnlyPartner: 0,
  held: 0,
  reserved: 0,
  ...patch,
});
const shop = (gtin: string | null, available: number, patch: Partial<ShopStockLine> = {}): ShopStockLine => ({ gtin, sku: null, name: null, sizeLabel: null, locationName: "Warehouse Bussigny", available, ...patch });
const kindOf = (rows: ReturnType<typeof compareStock>["rows"], key: string) => rows.find((r) => r.key === key)?.kind;

describe("stock: warehouse against the shop", () => {
  it("compares barcodes without their leading zeros", () => {
    expect(gtinKey("0196152938473")).toBe("196152938473");
    expect(gtinKey("00196152938473")).toBe(gtinKey("196152938473"));
    expect(gtinKey(null)).toBe("");
    const { rows } = compareStock([item("a", ["196152938473"], { authorizedOwn: 2 })], [shop("0196152938473", 2)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "SAME", gap: 0, counted: 2, shop: { total: 2 } });
  });

  it("counts the pairs the reader asked for", () => {
    const c = { authorizedOwn: 1, authorizedPartner: 2, storageOnlyOwn: 4, storageOnlyPartner: 8, held: 16, reserved: 32 };
    expect(countedPairs(c, "AUTHORIZED")).toBe(3);
    expect(countedPairs(c, "OWN")).toBe(5);
    expect(countedPairs(c, "ALL")).toBe(15);
    expect(toStockScope("own")).toBe("OWN");
    expect(toStockScope("n'importe quoi")).toBe("ALL");
    expect(toStockScope(null)).toBe("ALL");
  });

  it("names each situation", () => {
    const items = [
      item("ready", ["4000000000011"], { authorizedOwn: 2, authorizedPartner: 1 }),
      item("less", ["4000000000028"], { authorizedOwn: 3 }),
      item("more", ["4000000000035"], { authorizedOwn: 1, held: 2 }),
      item("same", ["4000000000042"], { authorizedOwn: 1 }),
      item("held", ["4000000000059"], { held: 4 }),
      item("nocode", [], { authorizedOwn: 2 }),
    ];
    const lines = [shop("4000000000028", 1), shop("4000000000035", 2), shop("4000000000042", 1), shop("4000000000066", 5, { sku: "OLD-42", name: "Ancien stock" }), shop(null, 1, { sku: "SANS-CODE" })];
    const { rows, totals } = compareStock(items, lines);
    expect(kindOf(rows, "ready")).toBe("NOT_IN_SHOP");
    expect(kindOf(rows, "less")).toBe("SHOP_SHOWS_LESS");
    expect(kindOf(rows, "more")).toBe("SHOP_SHOWS_MORE");
    expect(kindOf(rows, "same")).toBe("SAME");
    expect(kindOf(rows, "held")).toBe("NOT_COUNTED");
    expect(kindOf(rows, "nocode")).toBe("NO_BARCODE");
    expect(kindOf(rows, "gtin:4000000000066")).toBe("NOT_IN_WAREHOUSE");
    expect(rows.find((r) => r.kind === "SHOP_NO_BARCODE")).toMatchObject({ sku: "SANS-CODE", gap: -1 });
    expect(rows.find((r) => r.key === "gtin:4000000000066")).toMatchObject({ name: "Ancien stock", sku: "OLD-42", gap: -5 });

    expect(totals.warehouseCounted).toBe(3 + 3 + 1 + 1 + 2);
    expect(totals.shopShown).toBe(1 + 2 + 1 + 5 + 1);
    // ready 3 + less 2 + nocode 2
    expect(totals.pairsMissingInShop).toBe(7);
    // more 1 + old stock 5 + line without barcode 1
    expect(totals.pairsTooManyInShop).toBe(7);
    expect(totals.byKind.NOT_IN_SHOP).toEqual({ articles: 1, pairs: 3 });
    expect(totals.byKind.NOT_COUNTED).toEqual({ articles: 1, pairs: 4 });
    expect(totals.byKind.SAME).toEqual({ articles: 1, pairs: 1 });
    expect(totals.onSite).toEqual({ all: 10, own: 9, authorized: 10, held: 6, reserved: 0 });
  });

  it("the scope changes what is compared, not what the shop shows", () => {
    // The real situation on 2026-12-08: pairs on the shelves, none with the sale right.
    const items = [item("ours", ["4000000000011"], { storageOnlyOwn: 2 }), item("deposit", ["4000000000028"], { storageOnlyPartner: 3 })];
    const lines = [shop("4000000000011", 2), shop("4000000000028", 1)];

    const all = compareStock(items, lines, "ALL");
    expect(kindOf(all.rows, "ours")).toBe("SAME");
    expect(all.rows.find((r) => r.key === "deposit")).toMatchObject({ kind: "SHOP_SHOWS_LESS", counted: 3, gap: 2 });

    const own = compareStock(items, lines, "OWN");
    expect(kindOf(own.rows, "ours")).toBe("SAME");
    expect(own.rows.find((r) => r.key === "deposit")).toMatchObject({ kind: "SHOP_SHOWS_MORE", counted: 0, gap: -1 });

    const authorized = compareStock(items, lines, "AUTHORIZED");
    expect(authorized.rows.every((r) => r.kind === "SHOP_SHOWS_MORE")).toBe(true);
    expect(authorized.totals).toMatchObject({ scope: "AUTHORIZED", warehouseCounted: 0, shopShown: 3, pairsTooManyInShop: 3, onSite: { all: 5, own: 2, authorized: 0 } });
  });

  it("adds up the shop's locations and variants of one article, and counts a shop line once", () => {
    const items = [item("a", ["4000000000011", "04000000000011"], { authorizedOwn: 1 }), item("b", ["4000000000011"], { authorizedOwn: 1 })];
    const lines = [shop("4000000000011", 1), shop("4000000000011", 2, { locationName: "COLD BIEN" }), shop("04000000000011", 1)];
    const { rows, totals } = compareStock(items, lines);
    const a = rows.find((r) => r.key === "a")!;
    expect(a.shop.total).toBe(4);
    expect(a.shop.locations).toEqual([{ name: "Warehouse Bussigny", available: 2 }, { name: "COLD BIEN", available: 2 }]);
    // The second article carrying the same barcode gets none of it.
    expect(rows.find((r) => r.key === "b")!.shop.total).toBe(0);
    expect(totals.shopShown).toBe(4);
  });

  it("ignores empty shop lines and never counts a reserved pair", () => {
    const { rows } = compareStock([item("a", ["4000000000011"], { reserved: 1 })], [shop("4000000000011", 0), shop("4000000000099", 0)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "NOT_COUNTED", gap: 0, counted: 0 });
  });

  it("lists the gaps to act on first", () => {
    const items = [item("same", ["4000000000042"], { authorizedOwn: 1 }), item("ready", ["4000000000011"], { authorizedOwn: 1 }), item("big", ["4000000000073"], { authorizedOwn: 6 })];
    const { rows } = compareStock(items, [shop("4000000000042", 1), shop("4000000000066", 1)]);
    expect(rows.map((r) => r.key)).toEqual(["big", "ready", "gtin:4000000000066", "same"]);
  });
});
