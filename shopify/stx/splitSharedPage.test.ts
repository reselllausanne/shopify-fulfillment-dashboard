import { describe, expect, it } from "vitest";
import { planSplit, type PageSize, type ProductSize } from "@/shopify/stx/splitSharedPage";

const on = (title: string, barcode: string, extra: Partial<PageSize> = {}): PageSize => ({
  id: title, title, barcode, ours: false, online: 1, ...extra,
});
const sz = (size: string, barcode: string, inStock = true, price: number | null = 150): ProductSize => ({ size, barcode, inStock, price });

const women = [sz("EU 38", "w38"), sz("EU 40", "w40"), sz("EU 42", "w42", false, null)];
const men = [sz("EU 40", "m40"), sz("EU 42", "m42"), sz("EU 46", "m46")];

describe("planSplit", () => {
  it("moves the sizes only the other product has, keeps the rest", () => {
    const plan = planSplit([on("38", "w38"), on("40", "w40"), on("46", "m46")], women, men);
    expect(plan).toMatchObject({ staying: 2, rebarcode: [], soldOut: [] });
    expect("move" in plan && plan.move.map((s) => s.title)).toEqual(["46"]);
  });

  it("gives a shared size back to the kept product, sold out when it has no ask", () => {
    const plan = planSplit([on("38", "w38"), on("40", "m40"), on("42", "m42")], women, men);
    expect(plan).toMatchObject({
      move: [],
      rebarcode: [{ size: { title: "40" }, barcode: "w40", price: 150 }, { size: { title: "42" }, barcode: "w42", price: null }],
      soldOut: [{ title: "42" }],
    });
  });

  it("moves a size without barcode that only the other product has, leaves an unknown one", () => {
    const plan = planSplit([on("38", "w38"), on("46", ""), on("99", "")], women, men);
    expect("move" in plan && plan.move.map((s) => s.title)).toEqual(["46"]);
    expect(plan).toMatchObject({ staying: 2 });
  });

  it("is not sold out when the same EU size has an ask under its other US size", () => {
    const twice = [sz("EU 38", "w38"), sz("EU 40", "w40", false, null), sz("EU 40", "w40b")];
    expect(planSplit([on("38", "w38"), on("40", "w40")], twice, men)).toMatchObject({ staying: 2, soldOut: [] });
  });

  it("never writes a barcode twice on one page", () => {
    const plan = planSplit([on("40 2/3", "w40"), on("40", "m40")], women, men);
    expect("rebarcode" in plan && plan.rebarcode[0].barcode).toBe("");
  });

  it("refuses our own pairs, and a page that carries no barcode of the kept product", () => {
    expect(planSplit([on("38", "w38"), on("46", "m46", { ours: true })], women, men)).toHaveProperty("refused");
    expect(planSplit([on("40", "m40"), on("46", "m46")], women, men)).toHaveProperty("refused");
    // Our pair on a size of the kept product does not block anything.
    expect(planSplit([on("38", "w38", { ours: true }), on("46", "m46")], women, men)).not.toHaveProperty("refused");
  });
});
