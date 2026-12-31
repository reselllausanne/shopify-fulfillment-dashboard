import { describe, expect, it, vi } from "vitest";
import type { DecathlonOfferApi, LiveOffer } from "../api";
import { decathlonMirrorMode } from "../config";
import { applyReadBack, commissionSeen, runDecathlonStockPass } from "../run";
import { statusFrom } from "../status";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

const NOW = new Date("2026-12-28T20:00:00Z");
const LIVE = { WAREHOUSE_DECATHLON_MIRROR: "live", WAREHOUSE_SHIP_LIVE: "1" };
const SKU = "WHS_194955123456";
const nike = { gtinKey: "194955123456", gtin: "0194955123456", name: "Nike Air Force 1", brand: "Nike", sizeLabel: "42", qty: 2, priceChf: 97, nextOwner: null };

function world(over: { rows?: any[]; states?: any[]; at?: string | null; online?: LiveOffer[]; found?: [string, string[]][]; sold?: any[]; blocked?: string[]; refuse?: [string, string][]; write?: any } = {}) {
  const saved: { sql: string; params: any[] }[] = [];
  const q: any = async (sql: string) => {
    if (sql.includes("to_regclass")) return [{ ok: "ProductChannelBlock" }];
    if (sql.includes(`"ProductChannelBlock"`)) return (over.blocked ?? []).map((key) => ({ key }));
    if (sql.includes(`"WarehouseChannelStockMeta" WHERE "id" = 'default'`) && sql.startsWith("SELECT to_char")) return [{ at: over.at === undefined ? "2026-12-28T19:58:00Z" : over.at }];
    if (sql.includes(`FROM "WarehouseChannelStock" s`)) return over.rows ?? [nike];
    if (sql.includes(`"DecathlonOfferSync" WHERE`)) return over.states ?? [];
    if (sql.includes("commission_fee")) return [{ rate: 0.17 }];
    if (sql.includes(`"OrderBookUnit"`)) return over.sold ?? [];
    throw new Error(sql.slice(0, 80));
  };
  const exec: any = async (sql: string, params: any[]) => void saved.push({ sql, params });
  const api: DecathlonOfferApi = {
    listOffers: vi.fn(async () => over.online ?? []),
    findProducts: vi.fn(async () => new Map(over.found ?? [["194955123456", ["0194955123456"]]])),
    writeOffers: over.write ?? vi.fn(async () => ({ done: true, failed: false, importId: "1", errors: new Map(over.refuse ?? []) })),
  };
  const run = (env: Record<string, string> = LIVE, readBack = false) => runDecathlonStockPass({ q, exec, api, readBack, now: NOW, env });
  const heartbeat = () => saved.filter((s) => s.sql.includes("VALUES ('decathlon'")).at(-1)?.params;
  return { api, saved, run, heartbeat };
}

describe("the switch", () => {
  it("is off by default and never live without the shipping switch", () => {
    expect(decathlonMirrorMode({})).toBe("off");
    expect(decathlonMirrorMode({ WAREHOUSE_DECATHLON_MIRROR: "live" })).toBe("shadow");
    expect(decathlonMirrorMode(LIVE)).toBe("live");
  });
});

describe("one pass", () => {
  it("puts a pair of the shelves on sale and remembers what Decathlon accepted", async () => {
    const w = world();
    const r = await w.run();
    expect(r).toMatchObject({ mode: "live", offers: 1, pairs: 2, written: 1, refused: [] });
    expect((w.api.writeOffers as any).mock.calls[0]).toEqual([[{ sku: SKU, ean: "0194955123456", qty: 2, priceChf: expect.any(Number) }], []]);
    expect(w.saved.some((s) => s.sql.includes(`"lastStock"`) && s.params[0].includes(SKU))).toBe(true);
    expect(w.heartbeat()?.[0]).toBeNull();
  });

  it("writes nothing in shadow, nor when nothing changed", async () => {
    const shadow = world();
    expect(await shadow.run({ WAREHOUSE_DECATHLON_MIRROR: "shadow" })).toMatchObject({ mode: "shadow", offers: 1, written: 0 });
    expect(shadow.api.writeOffers).not.toHaveBeenCalled();
    const first = world();
    await first.run();
    const price = (first.api.writeOffers as any).mock.calls[0][0][0].priceChf;
    const same = world({ states: [{ sku: SKU, ean: "0194955123456", productStatus: "KNOWN", stock: 2, price, checkedAt: null }] });
    await same.run();
    expect(same.api.writeOffers).not.toHaveBeenCalled();
    expect(same.api.findProducts).not.toHaveBeenCalled();
  });

  it("sends nothing on an old warehouse count", async () => {
    for (const at of ["2026-12-28T19:00:00Z", null]) {
      const w = world({ at });
      expect((await w.run()).skipped).toMatch(/trop ancien/);
      expect(w.api.writeOffers).not.toHaveBeenCalled();
      expect(w.heartbeat()?.[0]).toMatch(/trop ancien/);
    }
  });

  it("a pair sold out goes to zero", async () => {
    const w = world({ rows: [], states: [{ sku: SKU, ean: "0194955123456", productStatus: "KNOWN", stock: 2, price: 143, checkedAt: null }] });
    await w.run();
    expect((w.api.writeOffers as any).mock.calls[0][0]).toEqual([{ sku: SKU, ean: "0194955123456", qty: 0, priceChf: 143 }]);
  });

  it("removes what is not ours and corrects its memory from what is online", async () => {
    const w = world({
      states: [{ sku: SKU, ean: "0194955123456", productStatus: "KNOWN", stock: 2, price: 143, checkedAt: null }],
      online: [{ sku: "STX_887791072221", ean: "887791072221", qty: 30, price: 40, active: false, inactivity: ["PRODUCT_STATUS_REJECTED"] }, { sku: SKU, ean: "0194955123456", qty: 9, price: 40, active: true, inactivity: [] }],
    });
    const r = await w.run(LIVE, true);
    expect(r).toMatchObject({ foreignRemoved: 1, written: 1, readBack: true });
    expect((w.api.writeOffers as any).mock.calls[0]).toEqual([[expect.objectContaining({ sku: SKU, qty: 2 })], ["STX_887791072221"]]);
    expect((w.api.writeOffers as any).mock.calls[0][0][0].priceChf).toBeGreaterThan(130);
  });

  it("moves a pair whose page Decathlon hides to the other page, then settles", async () => {
    const online = [{ sku: SKU, ean: "0194955123456", qty: 2, price: 143, active: false, inactivity: ["PRODUCT_STATUS_NEW"] }];
    const w = world({ states: [{ sku: SKU, ean: "0194955123456", productStatus: "KNOWN", stock: 2, price: 143, checkedAt: "2026-12-28 19:55:00" }], online, found: [["194955123456", ["0194955123456", "194955123456"]]] });
    const r = await w.run(LIVE, true);
    expect(r).toMatchObject({ offers: 1, pairs: 2, created: 1, written: 2 });
    expect((w.api.writeOffers as any).mock.calls[0][0]).toMatchObject([{ sku: SKU, qty: 0 }, { sku: "WHS_0194955123456", ean: "194955123456", qty: 2 }]);

    // No other page: the offer waits, is not counted as on sale, and is asked about once a day only.
    const alone = world({ states: [{ sku: SKU, ean: "0194955123456", productStatus: "HIDDEN", stock: 2, price: 143, checkedAt: "2026-12-28 19:55:00" }], online });
    const a = await alone.run(LIVE, true);
    expect(a).toMatchObject({ offers: 0, pairs: 0, excluded: { HIDDEN: { offers: 1, pairs: 2 } }, inactive: [{ sku: SKU, why: "PRODUCT_STATUS_NEW" }] });
    expect(alone.api.findProducts).not.toHaveBeenCalled();
  });

  it("a product taken off by hand goes to zero at the next pass, and its reason is said", async () => {
    const w = world({ blocked: ["194955123456"], states: [{ sku: SKU, ean: "0194955123456", productStatus: "KNOWN", stock: 2, price: 143, checkedAt: null }] });
    expect(await w.run()).toMatchObject({ offers: 0, excluded: { REMOVED: { offers: 1, pairs: 2 } }, written: 1 });
    expect((w.api.writeOffers as any).mock.calls[0][0]).toEqual([{ sku: SKU, ean: "0194955123456", qty: 0, priceChf: 143 }]);
  });

  it("an offer at zero does not make its hidden page look open", () => {
    const states = new Map([[SKU, { sku: SKU, ean: "0194955123456", productStatus: "HIDDEN", stock: 0, price: 143 }]]);
    applyReadBack(states, [{ sku: SKU, ean: "0194955123456", qty: 0, price: 143, active: false, inactivity: ["ZERO_QUANTITY"] }]);
    expect(states.get(SKU)?.productStatus).toBe("HIDDEN");
    applyReadBack(states, [{ sku: SKU, ean: "0194955123456", qty: 1, price: 143, active: true, inactivity: [] }]);
    expect(states.get(SKU)?.productStatus).toBe("KNOWN");
  });

  it("remembers neither a refused offer nor an unfinished import", async () => {
    const refused = world({ refuse: [[SKU, "The product does not exist"]] });
    const r = await refused.run();
    expect(r.refused).toEqual([{ sku: SKU, name: "Nike Air Force 1", why: "The product does not exist" }]);
    expect(refused.saved.some((s) => s.sql.includes(`"lastStockSyncedAt" = excluded`))).toBe(false);
    const slow = world({ write: vi.fn(async () => ({ done: false, failed: false, importId: "7", errors: new Map() })) });
    expect((await slow.run()).error).toMatch(/en cours/);
    expect(slow.saved.some((s) => s.sql.includes(`"lastStockSyncedAt" = excluded`))).toBe(false);
    expect(slow.heartbeat()?.[0]).toMatch(/en cours/);
  });

  it("an unreadable list of offers removes nothing", async () => {
    const w = world();
    w.api.listOffers = async () => {
      throw new Error("Liste des offres incomplète");
    };
    expect((await w.run(LIVE, true)).error).toMatch(/incomplète/);
    expect(w.api.writeOffers).not.toHaveBeenCalled();
  });
});

it("only a real raise of the commission counts", () => {
  expect(commissionSeen(0.17)).toBe(0);
  expect(commissionSeen(0.1702)).toBe(0);
  expect(commissionSeen(0.19)).toBe(0.19);
  expect(commissionSeen(2)).toBe(0);
  expect(commissionSeen(null)).toBe(0);
});

it("an offer that vanished from Decathlon is forgotten, so it is created again", () => {
  const states = new Map([[SKU, { sku: SKU, ean: "0194955123456", productStatus: "KNOWN", stock: 2, price: 143 }]]);
  expect(applyReadBack(states, [])).toEqual([]);
  expect(states.get(SKU)).toMatchObject({ stock: null, price: null, ean: "0194955123456" });
});

it("the page shows what needs a look and why pairs are not on sale", () => {
  const s = statusFrom({
    mode: "live",
    pass: { lastRunAt: null, lastOkAt: null, lastError: null, report: { offers: 1, pairs: 2, refused: [{ sku: SKU, name: "Nike", why: "x" }], excluded: { ADIDAS: { offers: 12, pairs: 20 } } } as any },
    payout: { problems: [{ kind: "BALANCE", ref: null, chf: 10, words: "Nous devons 10.00 CHF" }] } as any,
  });
  expect(s.problems.map((p) => p.words)).toEqual(["Nous devons 10.00 CHF", "Offre refusée par Decathlon : x"]);
  expect(s.notSold).toEqual([{ words: expect.stringContaining("contrat"), offers: 12, pairs: 20 }]);
  expect(statusFrom({ mode: "off", pass: null, payout: null })).toMatchObject({ offers: null, problems: [], payout: null });
});
