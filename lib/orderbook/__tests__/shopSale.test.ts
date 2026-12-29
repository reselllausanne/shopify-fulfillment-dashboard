import { describe, expect, it, vi } from "vitest";
import { loadElsewhereTags, shopSaleTag } from "../elsewhereTag";
import { otherSupplier } from "../feeders/common";
import { runShopOrderPass } from "../shopOrderAlert";
import { scrapedShopOf, shopOrderMessage, shopSaleFromRow, shopSalesOf, type ShopAlertUnit } from "../shopSale";

const NOW = new Date("2026-12-29T12:00:00Z");
const URL = "https://www.companys.com/de-ch/p/hemd-123";
const row = (o: object = {}, note: object = {}) => ({
  providerKey: "CPY_4066001",
  stock: 3,
  lastSyncAt: new Date("2026-12-29T01:30:00Z"),
  manualNote: JSON.stringify({ productUrl: URL, buyChf: 69.9, shopSize: "M", ...note }),
  ...o,
});
const sale = shopSaleFromRow(row())!;
const db = (rows: unknown[]) => ({ priceObservation: { findMany: async () => [] }, supplierVariant: { findMany: vi.fn(async () => rows) } });
const unit = (o: Partial<ShopAlertUnit> = {}): ShopAlertUnit => ({ id: "u1", lineRef: "l1", sku: "CPY_4066001", sizeLabel: "M", orderRef: "211500001", productName: "Hemd", orderedAt: NOW, ...o });

describe("an article sold from a shop we read each night", () => {
  it("is ours to buy, never « another supplier »", () => {
    for (const key of ["CPY_4066001", "TLY_7612958160328", "cpy_4066001"]) {
      expect(otherSupplier({ providerKey: key, supplierPid: key, supplierVariantId: null })).toBeNull();
    }
    expect(otherSupplier({ providerKey: "NER_4066001", supplierPid: null, supplierVariantId: null })).toBe("NER");
    expect([scrapedShopOf("TLY_1"), scrapedShopOf("STX_1"), scrapedShopOf("CPYX_1"), scrapedShopOf(null)]).toEqual(["Tally Weijl", null, null, null]);
  });

  it("carries the shop's page, price and size, or nothing", () => {
    expect(sale).toEqual({ shop: "Companys", url: URL, buyChf: 69.9, shopSize: "M", onSale: true, readAt: "2026-12-29T01:30:00.000Z" });
    expect(shopSaleFromRow(row({ stock: 0 }))?.onSale).toBe(false);
    expect(shopSaleFromRow(row({}, { productUrl: "javascript:alert(1)" }))).toBeNull();
    expect(shopSaleFromRow(row({}, { buyChf: null }))).toBeNull();
    expect(shopSaleFromRow(row({ manualNote: "typed by a person" }))).toBeNull();
  });

  it("the row of « À acheter » links to it; the other rows cost no read", async () => {
    const d = db([row()]);
    const line = { id: "u1", gtin: "4066001", sku: "CPY_4066001", productName: "Hemd", sizeLabel: "M", saleChf: null };
    expect((await loadElsewhereTags(d as never, [line], { now: NOW })).get("u1")).toMatchObject({ source: "shop", url: URL, label: "À acheter chez Companys 70 CHF · M", fits: null });
    expect((await shopSalesOf(d, [{ id: "u2", sku: "STX_1" }])).size).toBe(0);
    expect(d.supplierVariant.findMany).toHaveBeenCalledTimes(1);
    expect(shopSaleTag(sale, 60, NOW).fits).toBe(false);
  });
});

describe("the phone", () => {
  const deps = (units: ShopAlertUnit[], toBuy: string[]) => ({
    openUnits: async () => units,
    sales: async (us: ShopAlertUnit[]) => new Map(us.map((u) => [u.id, sale])),
    toBuy: vi.fn(async () => new Set(toBuy)),
    notify: vi.fn(async () => true),
  });

  it("rings once for a line of two pieces, not for a bought one, an old one or another supplier", async () => {
    const old = new Date(NOW.getTime() - 73 * 3_600_000);
    const d = deps([unit(), unit({ id: "u2" }), unit({ id: "b", lineRef: "l2" }), unit({ id: "o", lineRef: "l3", orderedAt: old }), unit({ id: "s", lineRef: "l4", sku: "STX_1" })], ["u1", "u2", "o", "s"]);
    expect(await runShopOrderPass(d, NOW)).toEqual({ fromShops: 3, sent: 1 });
    expect(d.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "À acheter chez Companys : 211500001", click: URL, dedupeKey: "shop-order:l1", message: expect.stringContaining("2 × Hemd · taille M\n69.90 CHF pièce.") }));
  });

  it("does not build the to-do list when no order comes from these shops", async () => {
    const d = deps([unit({ sku: "STX_1" })], ["u1"]);
    expect(await runShopOrderPass(d, NOW)).toEqual({ fromShops: 0, sent: 0 });
    expect(d.toBuy).not.toHaveBeenCalled();
  });

  it("warns when the shop was almost out at the last read", () => {
    expect(shopOrderMessage(unit(), 1, { ...sale, onSale: false }).message).toContain("stock bas à la dernière lecture");
  });
});
