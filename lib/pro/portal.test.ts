import { describe, expect, it } from "vitest";
import { buildDraftInput, catalogQuery, parseProOrder } from "./portal";

const id = "gid://shopify/ProductVariant/1";
const variants = new Map([[id, { title: "Pair - 42", price: 200, available: true }]]);
const order = (offer: number | null, quantity = 2) =>
  parseProOrder({ customerName: "Jean Test", email: "a@b.ch", lines: [{ variantId: id, quantity, offer }] });

describe("pro portal draft", () => {
  it("gives 10 % and one line per pair, without the customer's email on the draft", () => {
    const input = buildDraftInput(order(null), variants);
    expect(input.lineItems).toHaveLength(2);
    expect(input.lineItems[0].appliedDiscount).toMatchObject({ valueType: "PERCENTAGE", value: 10 });
    expect(input).not.toHaveProperty("email");
    expect(input.tags).toEqual(["pro-shop"]);
  });
  it("keeps the shop's 10 % on a proposed price too, and flags it", () => {
    const input = buildDraftInput(order(150), variants);
    expect(input.lineItems[0].appliedDiscount).toMatchObject({ valueType: "FIXED_AMOUNT", value: 65 });
    expect(input.note).toContain("Prix client CHF 300.00 · part shop CHF 30.00 · à nous CHF 270.00");
    expect(input.tags).toContain("offre");
  });
  it("asks for every word in the title, a reference by SKU, and never lets typing become a filter", () => {
    const base = "status:active published_status:published inventory_total:>0 ";
    expect(catalogQuery("Air Max Plus").query).toBe(base + "title:air* title:max* title:plus*");
    expect(catalogQuery("jordan4").query).toBe(base + "title:jordan* title:4");
    expect(catalogQuery("GT-2160").query).toBe(base + "title:gt-2160*");
    expect(catalogQuery("FQ8138-001").query).toBe(base + "sku:fq8138-001*");
    expect(catalogQuery("status:draft -nike").query).toBe(base + "title:status* title:draft* title:nike*");
  });
  it("refuses a pair that is gone and a missing name", () => {
    expect(() => buildDraftInput(order(null), new Map())).toThrow(/disponible/);
    expect(() => parseProOrder({ lines: [] })).toThrow(/nom/);
  });
});
