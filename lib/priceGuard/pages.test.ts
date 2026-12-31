import { describe, expect, it } from "vitest";
import { addUp, checkPage, exactnessLine, exactnessMessage, type ShopSize, type StockxSize } from "./pages";

const shop = (id: string, title: string, price: number, onSale = true, extra: Partial<ShopSize> = {}): ShopSize => ({ id, title, barcode: null, price, onSale, ours: false, ...extra });
const stx = (id: string, sizeEu: string | null, stock: number, price: number | null = 200, extra: Partial<StockxSize> = {}): StockxSize => ({ id, gtins: [], sizeEu, sizeUs: null, stock, price, locked: false, ageMin: 600, ...extra });
const none = new Map<string, string>();
const kinds = (c: ReturnType<typeof checkPage>) => c.faults.map((f) => `${f.kind} ${f.size}`);

describe("the shop against StockX, page by page", () => {
  it("sees a sold-out size without barcode nor record (Saint Laurent 42, #8265)", () => {
    const c = checkPage("saint-laurent-bump", [shop("a", "42", 549), shop("b", "43", 200)], [stx("1", "42", 0), stx("2", "43", 1)], none);
    expect(kinds(c)).toEqual(["sold_out 42"]);
    expect([c.onSale, c.right]).toEqual([2, 1]);
  });

  it("names the other errors: wrong price, size StockX does not have, switched off, missing from the page", () => {
    const c = checkPage("p", [shop("a", "40", 190), shop("b", "41", 200), shop("c", "42", 200, false)], [stx("1", "40", 1), stx("3", "42", 1), stx("4", "44", 1)], none);
    expect(kinds(c)).toEqual(["price 40", "unknown 41", "off 42", "missing 44"]);
  });

  it("believes the record of a size without a readable name, never one that names another size", () => {
    expect(checkPage("p", [shop("a", "Tall", 200)], [stx("1", null, 1)], new Map([["a", "1"]]))).toMatchObject({ right: 1, faults: [] });
    // The 42 2/3 recorded on the 42: the page sells a 42 that nobody has.
    expect(kinds(checkPage("p", [shop("a", "42", 200)], [stx("1", "42 2/3", 1)], new Map([["a", "1"]])))).toEqual(["unknown 42", "missing 42 2/3"]);
  });

  it("leaves our own pairs and fixed prices alone, and a change of a few minutes is on its way", () => {
    const c = checkPage("p", [shop("a", "40", 1, true, { ours: true }), shop("b", "41", 1), shop("c", "42", 1)], [stx("1", "40", 0), stx("2", "41", 1, 200, { locked: true }), stx("3", "42", 1, 200, { ageMin: 5 })], none);
    expect(c).toMatchObject({ onSale: 1, moving: 1, faults: [] });
  });

  it("rings for a shop that stopped following, not for a few late sizes", () => {
    const page = (wrong: number) => checkPage("p", Array.from({ length: 1000 }, (_, i) => shop(`s${i}`, null as never, 200)), Array.from({ length: 1000 }, (_, i) => stx(`x${i}`, null, i < wrong ? 0 : 1)), new Map(Array.from({ length: 1000 }, (_, i) => [`s${i}`, `x${i}`])));
    const good = { checked: 300, wrong: 9 };
    expect(exactnessMessage(addUp([page(8)], good))).toBeNull();
    expect(exactnessMessage(addUp([page(30)], good))?.message).toContain("30 tailles fausses sur 1000");
    expect(exactnessMessage(addUp([page(0)], { checked: 300, wrong: 60 }))?.message).toContain("60 tailles sur 300");
    expect(exactnessLine(addUp([page(8)], good))).toContain("99.2 % right");
  });
});
