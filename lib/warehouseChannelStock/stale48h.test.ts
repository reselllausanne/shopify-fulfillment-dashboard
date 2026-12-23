import { describe, expect, it } from "vitest";
import { sweepStale48h, type Stale48hShop } from "./stale48h";

function shop(products: Record<string, { physicalInStock: boolean; variants: Array<{ id: string; delivery48h: boolean }> }>, collections: Record<string, string[]>) {
  const written: unknown[] = [];
  const s: Stale48hShop = {
    collectionProductIds: async (h) => collections[h] ?? [],
    readProduct: async (id) => (products[id] ? { status: "ACTIVE", ...products[id]! } : null),
    setFlags: async (w) => {
      written.push(...w);
      return { ok: w.length, errors: [] };
    },
  };
  return { s, written };
}

const q = (rows: Array<{ productId: string | null; variantId: string }>) => (async () => rows) as any;

describe("sweepStale48h", () => {
  it("clears flags left on products the warehouse does not hold, adds the missing ones", async () => {
    const { s, written } = shop(
      {
        P1: { physicalInStock: true, variants: [{ id: "V1", delivery48h: true }, { id: "V2", delivery48h: false }] }, // StockX only
        P2: { physicalInStock: false, variants: [{ id: "V3", delivery48h: false }] }, // on the shelf, flags missing
      },
      { "livraison-48h": ["P1"] }
    );
    const r = await sweepStale48h({ q: q([{ productId: "P2", variantId: "V3" }]), shop: s, live: true });
    expect(r.cleared).toBe(2);
    expect(r.added).toBe(2);
    expect(written).toEqual([
      { ownerId: "P2", key: "physical_in_stock", value: true },
      { ownerId: "V3", key: "delivery_48h", value: true },
      { ownerId: "P1", key: "physical_in_stock", value: false },
      { ownerId: "V1", key: "delivery_48h", value: false },
    ]);
  });

  it("keeps a product whose listing row lost its product id", async () => {
    const { s } = shop({ P1: { physicalInStock: true, variants: [{ id: "V1", delivery48h: true }] } }, { "soldes-48h": ["P1"] });
    const r = await sweepStale48h({ q: q([{ productId: "PX", variantId: "V1" }]), shop: s, live: false });
    expect(r.writes).toEqual([]);
  });

  it("refuses when the warehouse table is empty or the change is too big", async () => {
    const { s, written } = shop({ P1: { physicalInStock: true, variants: [{ id: "V1", delivery48h: true }] } }, { "livraison-48h": ["P1"] });
    const empty = await sweepStale48h({ q: q([]), shop: s, live: true });
    expect(empty.refused).toMatch(/no pair/);
    const capped = await sweepStale48h({ q: q([{ productId: "P9", variantId: "V9" }]), shop: s, live: true, maxWrites: 1 });
    expect(capped.refused).toMatch(/cap/);
    expect(written).toEqual([]);
  });
});
