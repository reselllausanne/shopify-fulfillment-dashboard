import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), exec: vi.fn() }));
vi.mock("@/app/lib/prisma", () => ({ prisma: { $queryRawUnsafe: db.query, $executeRawUnsafe: db.exec }, prismaDirect: {} }));
vi.mock("@/galaxus/kickdb/client", async (orig) => ({ ...(await orig<object>()), fetchStockxProductByIdOrSlugRaw: vi.fn() }));

process.env.GOAT_USD_CHF = "0.8";
const { asksFromList, goatUsesOf, isMissingTable, loadGoatOffers, mergeAsks, needsReprice, refreshGoatAsks, refreshGoatLive, rowWithoutGoat } = await import("./goatPrices");
const { withGoatOffer } = await import("./goatLane");
const model = { usdChf: 0.8, shipUsd: 50, vat: 0.081, importFeeChf: 20, minSavingChf: 30, minSavingPct: 0.12 };

beforeEach(() => {
  db.query.mockReset();
  db.exec.mockReset().mockResolvedValue(1);
});

describe("the daily lists", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  it("keeps the pairs on sale, by size", () => {
    const rows = [
      { goat_product_id: 1, size: "9", lowest_ask: 900, available: true, updated_at: "2026-12-28T01:00:00Z" },
      { goat_product_id: 1, size: "10", lowest_ask: 0, available: false },
      { goat_product_id: 1, size: "11", lowest_ask: 900, available: true, updated_at: "2026-12-01T01:00:00Z" },
      { goat_product_id: 2, size: "4Y", lowest_ask: 500, available: true },
    ];
    const m = asksFromList(rows, now);
    expect([...m.get(1)!]).toEqual([["9", 900]]);
    expect([...m.get(2)!]).toEqual([["4", 500]]);
  });
  it("a live price stays while its list price stands", () => {
    const before = { "9": { u: 91, h: 778, l: 1 as const }, "10": { u: 91, h: 778, l: 1 as const } };
    expect(mergeAsks(new Map([["9", 778], ["10", 800]]), new Map(), before)).toEqual({ "9": { u: 91, h: 778, l: 1 }, "10": { u: 101, h: 800 } });
  });
  it("reprices what we sell from GOAT when it moves, and what may now beat StockX", () => {
    const uses = { v: { size: "9", usd: 150, chf: 192.96, stx: null, price: null, stock: 0 } };
    const was = { "9": { u: 150 }, "10": { u: 200 } };
    const still = { "10": { u: 200 } };
    expect(needsReprice(uses, still, was, model)).toBe(true);
    expect(needsReprice(uses, { "9": { u: 170 }, ...still }, was, model)).toBe(true);
    expect(needsReprice(uses, { "9": { u: 140 }, ...still }, was, model)).toBe(true);
    expect(needsReprice(uses, { "9": { u: 151 }, ...still }, was, model)).toBe(false);
    expect(needsReprice(uses, { "9": { u: 150 }, "10": { u: 260 } }, was, model)).toBe(false);
    expect(needsReprice(uses, { "9": { u: 150 } }, was, model)).toBe(false);
    expect(needsReprice(uses, { "9": { u: 150 }, "10": { u: 180 } }, was, model)).toBe(true);
    expect(needsReprice(uses, { "9": { u: 150 }, "11": { u: 180 } }, was, model)).toBe(true);
    expect(needsReprice(null, { "9": { u: 150 } }, null, model)).toBe(true);
    expect(needsReprice(null, {}, null, model)).toBe(false);
  });
  it("a list that answers nothing changes nothing", async () => {
    const client = { get: vi.fn(async () => []) } as never;
    const r = await refreshGoatAsks([{ id: "p", goatId: 1, asks: { "9": { u: 100 } }, inUse: null }], client);
    expect(r).toMatchObject({ read: 0, failed: ["p"], reprice: [] });
    expect(db.exec).not.toHaveBeenCalled();
  });
  it("stores a read and names what must be repriced", async () => {
    const client = { get: vi.fn(async (_p: string, q: { market: string }) => (q.market === "HK" ? [{ goat_product_id: 1, size: "10", lowest_ask: 778, available: true }] : [])) } as never;
    const r = await refreshGoatAsks([{ id: "p", goatId: 1, asks: null, inUse: { v: { size: "9", usd: 100, chf: 150, stx: null, price: null, stock: 0 } } }], client);
    expect(r).toMatchObject({ read: 1, reprice: ["p"] });
    expect(JSON.parse(db.exec.mock.calls[0]![1] as string)).toEqual([{ id: "p", asks: { "10": { u: 98, h: 778 } } }]);
  });
  it("a live read replaces the sizes and keeps the list price for the next day", async () => {
    const r = await refreshGoatLive({ id: "p", goatId: 1, asks: { "9": { u: 98, h: 778 } }, inUse: null }, async () => new Map([["9", 84.6]]));
    expect(r.asks).toEqual({ "9": { u: 85, h: 778, l: 1 } });
  });
});

describe("reading the offers", () => {
  it("an old ask is no offer, but the link is known", async () => {
    db.query.mockResolvedValue([
      { id: "a", goatId: 1, name: "A", slug: null, asks: { "9": { u: 100 } }, inUse: null, fresh: true },
      { id: "b", goatId: 2, name: "B", slug: null, asks: { "9": { u: 100 } }, inUse: { v: {} }, fresh: false },
    ]);
    const m = await loadGoatOffers(["a", "b"]);
    expect(m.get("a")).toEqual({ offer: { goatId: 1, name: "A", slug: null, asks: { "9": { usd: 100 } } }, used: false });
    expect(m.get("b")).toEqual({ offer: null, used: true });
  });
  it("switched off: no offer at all", async () => {
    vi.stubEnv("GOAT_OFFERS", "0");
    db.query.mockResolvedValue([{ id: "a", goatId: 1, name: "A", slug: null, asks: { "9": { u: 100 } }, inUse: null, fresh: true }]);
    expect((await loadGoatOffers(["a"])).get("a")!.offer).toBeNull();
    vi.unstubAllEnvs();
  });
  it("a database failure is an error, not « no GOAT »: prices would jump back and forth", async () => {
    db.query.mockRejectedValue(new Error("connection reset"));
    await expect(loadGoatOffers(["a"])).rejects.toThrow("connection reset");
    expect(isMissingTable({ code: "P2010", meta: { code: "42P01" } })).toBe(true);
    expect(isMissingTable(new Error("connection reset"))).toBe(false);
  });
  it("before the migration: StockX alone", async () => {
    db.query.mockRejectedValue({ code: "P2010", meta: { code: "42P01" }, message: 'relation "GoatProductLink" does not exist' });
    expect((await loadGoatOffers(["a"])).size).toBe(0);
  });
});

describe("what is in use", () => {
  it("remembers what StockX alone would give", () => {
    const v = (id: string, size: string, prices: object[]) => ({ id, size, size_type: "us m", sizes: [{ type: "us m", size: `US M ${size}` }], prices });
    const p = { id: "p1", title: "Nike Dunk", brand: "Nike", variants: [v("a", "9", [{ type: "standard", price: 220, asks: 4 }]), v("b", "10", [])] };
    const uses = goatUsesOf(withGoatOffer(p, { goatId: 1, name: "Nike Dunk", slug: null, asks: { "9": { usd: 150 }, "10": { usd: 150 } } }, model))!;
    expect(uses.a).toMatchObject({ size: "9", usd: 150, chf: 192.96, stock: 4 });
    expect(uses.a!.stx).toBeGreaterThan(220);
    expect(uses.b).toMatchObject({ stx: null, price: null, stock: 0 });
    expect(goatUsesOf(p)).toBeNull();
    expect(rowWithoutGoat({ price: 192.96, standardBuyPrice: 192.96, stock: 1 }, uses.b)).toEqual({ price: null, standardBuyPrice: null, stock: 0 });
    expect(rowWithoutGoat({ price: 5, standardBuyPrice: 5 }, uses.a)).not.toHaveProperty("stock");
  });
});
