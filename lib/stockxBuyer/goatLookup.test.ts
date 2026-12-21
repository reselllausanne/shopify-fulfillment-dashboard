import { describe, expect, it, vi } from "vitest";

// pckt's cached GOAT catalogue, faked: one women's style, sizes on GOAT's women's chart.
vi.mock("@/pckt/config", () => ({ stxDataSource: () => "pckt" }));
vi.mock("@/pckt/client", () => ({
  pcktClient: () => ({
    get: async (path: string) =>
      path.endsWith("/search")
        ? [{ id: 1, sku: "HQ7002 300", slug: "vomero-18-hq7002-300", title: "Nike Wmns Vomero 18 GORE-TEX", link: "https://goat.sjv.io/c/1?u=https:%2F%2Fgoat.com%2Fsneakers%2Fvomero-18-hq7002-300" }]
        : { goat_id: 1, sku: "HQ7002 300", slug: "vomero-18-hq7002-300", title: "Nike Wmns Vomero 18 GORE-TEX", variants: [{ size: "7.5W", lowest_ask: 300, available: true }, { size: "9W", lowest_ask: 145, available: true }] },
  }),
}));

const { lookupGoatAsk } = await import("./goatWatch");

describe("lookupGoatAsk through pckt", () => {
  it("a women's style on GOAT is sized on the women's chart, even when our title does not say so", async () => {
    const a = await lookupGoatAsk({ sku: "HQ7002-300-40.5", sizeEU: "40.5", title: "Nike Vomero 18 Gore-Tex Seaweed" });
    expect(a).toMatchObject({ kind: "ask", askUsd: 145, sizeUs: "9W", url: "https://goat.com/sneakers/vomero-18-hq7002-300" });
  });

  it("no ask at the size: said, with the product found", async () => {
    const a = await lookupGoatAsk({ sku: "HQ7002-300", sizeEU: "36", title: "Nike Vomero 18 (Women's)" });
    expect(a).toMatchObject({ kind: "none", reason: "no_ask", slug: "vomero-18-hq7002-300" });
  });
});
