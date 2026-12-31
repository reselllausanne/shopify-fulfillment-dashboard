import { describe, expect, it, vi } from "vitest";
import { apologyCode, apologyDiscountInput, ensureApologyCode } from "./promo";

describe("apology code", () => {
  it("is the same for a pair whatever the number of tries, different between pairs, easy to read", () => {
    expect(apologyCode("unit-1")).toBe(apologyCode("unit-1"));
    expect(apologyCode("unit-1")).not.toBe(apologyCode("unit-2"));
    expect(apologyCode("unit-1")).toMatch(/^EXCUSE-[A-HJ-NP-Z2-9]{8}$/);
  });

  it("is 10 % on the whole shop, single use, 6 months", () => {
    const d = apologyDiscountInput("EXCUSE-ABCDEFGH", "#8067", new Date("2026-12-23T10:00:00Z"));
    expect(d).toMatchObject({ code: "EXCUSE-ABCDEFGH", usageLimit: 1, appliesOncePerCustomer: true, context: { all: "ALL" }, customerGets: { value: { percentage: 0.1 }, items: { collections: { add: ["gid://shopify/Collection/691564773762"] } } } });
    expect(d.endsAt).toBe("2027-06-24T10:00:00.000Z");
  });

  it("reuses the code an earlier try already made, creates it otherwise, and says when the shop refuses", async () => {
    const existing = vi.fn(async () => ({ data: { codeDiscountNodeByCode: { id: "gid://1" } } }));
    expect(await ensureApologyCode(existing as never, "u1", "#1")).toBe(apologyCode("u1"));
    expect(existing).toHaveBeenCalledTimes(1);

    const created = vi
      .fn()
      .mockResolvedValueOnce({ data: { codeDiscountNodeByCode: null } })
      .mockResolvedValueOnce({ data: { discountCodeBasicCreate: { codeDiscountNode: { id: "gid://2" }, userErrors: [] } } });
    expect(await ensureApologyCode(created as never, "u1", "#1")).toBe(apologyCode("u1"));

    const refused = vi
      .fn()
      .mockResolvedValueOnce({ data: { codeDiscountNodeByCode: null } })
      .mockResolvedValueOnce({ data: { discountCodeBasicCreate: { codeDiscountNode: null, userErrors: [{ message: "Access denied" }] } } });
    await expect(ensureApologyCode(refused as never, "u1", "#1")).rejects.toThrow("Access denied");
  });
});
