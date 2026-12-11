import { afterEach, describe, expect, it } from "vitest";
import { isShopifyMutation, isShopifyReadOnly, shopifyGraphQL } from "./shopifyAdmin";
import { SAV_ACTION_DOCUMENTS } from "./sav/actions";

describe("shop read-only switch", () => {
  afterEach(() => {
    delete process.env.SHOPIFY_READ_ONLY;
  });

  it("tells a change from a read", () => {
    expect(isShopifyMutation("query { shop { name } }")).toBe(false);
    expect(isShopifyMutation("{ shop { name } }")).toBe(false);
    expect(isShopifyMutation("  mutation X($id: ID!) { orderCancel(orderId: $id) { job { id } } }")).toBe(true);
    expect(isShopifyMutation("mutation{ a }")).toBe(true);
    expect(isShopifyMutation("# mutation in a comment\nquery { shop { name } }")).toBe(false);
    expect(isShopifyMutation("query A { shop { name } } mutation B { a }")).toBe(true);
    // A field or argument that merely contains the word is still a read.
    expect(isShopifyMutation("query { node(id: 1) { ... on Order { mutationCount } } }")).toBe(false);
  });

  it("knows the SAV documents: the preview and the bonus lookup read, the others change", () => {
    expect(isShopifyMutation(SAV_ACTION_DOCUMENTS.preview)).toBe(false);
    expect(isShopifyMutation(SAV_ACTION_DOCUMENTS.bonusLookup)).toBe(false);
    expect(isShopifyMutation(SAV_ACTION_DOCUMENTS.refund)).toBe(true);
    expect(isShopifyMutation(SAV_ACTION_DOCUMENTS.cancel)).toBe(true);
    expect(isShopifyMutation(SAV_ACTION_DOCUMENTS.address)).toBe(true);
    expect(isShopifyMutation(SAV_ACTION_DOCUMENTS.bonus)).toBe(true);
  });

  it("is off unless asked", () => {
    expect(isShopifyReadOnly({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isShopifyReadOnly({ SHOPIFY_READ_ONLY: "1" } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(isShopifyReadOnly({ SHOPIFY_READ_ONLY: "0" } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });

  it("refuses a change before anything is sent", async () => {
    process.env.SHOPIFY_READ_ONLY = "1";
    await expect(shopifyGraphQL("mutation { anything }")).rejects.toThrow(/lecture seule/);
  });
});
