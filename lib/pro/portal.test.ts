import { describe, expect, it } from "vitest";
import { buildDraftInput, parseProOrder } from "./portal";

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
  it("turns an offer into a per-pair discount and flags it", () => {
    const input = buildDraftInput(order(150), variants);
    expect(input.lineItems[0].appliedDiscount).toMatchObject({ valueType: "FIXED_AMOUNT", value: 50 });
    expect(input.tags).toContain("offre");
  });
  it("refuses a pair that is gone and a missing name", () => {
    expect(() => buildDraftInput(order(null), new Map())).toThrow(/disponible/);
    expect(() => parseProOrder({ lines: [] })).toThrow(/nom/);
  });
});
