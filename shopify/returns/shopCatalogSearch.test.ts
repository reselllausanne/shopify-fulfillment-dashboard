import { describe, expect, it } from "vitest";
import { normalizeCatalogQuery } from "@/shopify/returns/shopCatalogSearch";

describe("normalizeCatalogQuery", () => {
  it("maps what customers type to how shop titles read", () => {
    expect(normalizeCatalogQuery("Jordan5")).toBe("jordan 5");
    expect(normalizeCatalogQuery("aj11 concord")).toBe("jordan 11 concord");
    expect(normalizeCatalogQuery("AF1 white")).toBe("air force 1 white");
    expect(normalizeCatalogQuery("nb 9060")).toBe("new balance 9060");
  });

  it("leaves model codes and normal words alone", () => {
    expect(normalizeCatalogQuery("  yeezy 350 v2 ")).toBe("yeezy 350 v2");
    expect(normalizeCatalogQuery("dunk low panda")).toBe("dunk low panda");
  });
});
