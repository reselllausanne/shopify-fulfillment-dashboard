import { describe, expect, it } from "vitest";
import { luxeOrderMessage, luxeToBuy, type LuxeUnit } from "./orderAlert";
import { mustLeaveLuxeOut } from "./promos";
import { LuxeSessionDead, readingOf, type Reading } from "./session";
import { decide, isBlind, passDue, runPass, takeAllOff, type Piece, type Step } from "./watch";

const piece = (over: Partial<Piece> = {}): Piece => ({ productId: "p", itemId: "i", variantId: "v", sku: "LUX-1", title: "Chanel Sac", stock: 1, priceChf: 1200, source: { id: 1, handle: "sac", sku: "S1", costEur: 1000, location: "Netherlands", checkedAt: "" }, check: null, ...over });
const open = (eur = 1000): Reading => ({ open: true, eur });
const gone: Reading = { open: false };

describe("what the supplier answers", () => {
  it("tells sold from logged out from busy", () => {
    expect(readingOf(200, '{"available":true,"price":1131587}')).toEqual({ open: true, eur: 11315.87 });
    expect(readingOf(200, '{"available":false,"price":1131587}')).toEqual(gone);
    expect(readingOf(404, "")).toEqual(gone);
    expect(readingOf(429, "")).toBeNull();
    expect(readingOf(200, "<html>")).toBeNull();
    expect(readingOf(200, '{"available":true,"price":0}')).toBeNull();
    for (const s of [401, 302]) expect(() => readingOf(s, "Unauthorized")).toThrow(LuxeSessionDead);
  });
});

describe("one piece", () => {
  it("goes off sale when it is gone, once", () => {
    expect(decide(piece(), gone, 0.93)).toEqual([{ take: "gone" }]);
    expect(decide(piece({ stock: 0 }), gone, 0.93)).toEqual([]);
  });
  it("comes back only when we took it off ourselves, never when we sold it", () => {
    expect(decide(piece({ stock: 0, check: { off: "gone", at: "" } }), open(), 0.93)).toEqual([{ putBack: true }]);
    expect(decide(piece({ stock: 0 }), open(), 0.93)).toEqual([]);
    expect(decide(piece({ check: { off: "gone", at: "" } }), open(), 0.93)).toEqual([{ unmark: true }]);
  });
  it("follows a real price move, not noise nor a mistake", () => {
    expect(decide(piece(), open(1100), 0.93)).toEqual([{ price: 1330, costEur: 1100 }]);
    expect(decide(piece(), open(1005), 0.93)).toEqual([]);
    expect(decide(piece(), open(10), 0.93)).toEqual([]);
  });
});

describe("a pass", () => {
  const deps = (answers: Record<string, Reading | null>, pieces: Piece[], done: Array<[string, Step]> = []) => ({
    done,
    pieces: async () => pieces,
    read: async (h: string) => answers[h] ?? null,
    eurChf: async () => 0.93,
    apply: async (p: Piece, s: Step) => void done.push([p.source.handle, s]),
    sleep: async () => undefined,
  });
  const many = Array.from({ length: 10 }, (_, i) => piece({ source: { ...piece().source, handle: `h${i}` } }));
  it("reads each piece and reports", async () => {
    const d = deps({ ...Object.fromEntries(many.map((p) => [p.source.handle, open()])), h3: gone }, many);
    const r = await runPass(d);
    expect(r).toMatchObject({ pieces: 10, read: 10, gone: ["Chanel Sac"], back: [], errors: [] });
    expect(d.done).toEqual([["h3", { take: "gone" }]]);
  });
  it("fails when the supplier cannot be read, and changes nothing", async () => {
    const d = deps({}, many);
    await expect(runPass(d)).rejects.toThrow("10 pièces sur 10 illisibles");
    expect(d.done).toEqual([]);
  });
  it("takes everything off after a day without a reading", async () => {
    const d = deps({}, [...many, piece({ stock: 0 })]);
    expect(await takeAllOff(d)).toBe(10);
    const now = new Date("2026-12-30T12:00:00Z");
    expect(isBlind(now, { lastOkAt: "2026-12-29T11:00:00Z" })).toBe(true);
    expect(isBlind(now, { lastOkAt: "2026-12-30T01:00:00Z" })).toBe(false);
    expect(isBlind(now, { firstTryAt: "2026-12-29T11:00:00Z" })).toBe(true);
    expect(isBlind(now, {})).toBe(false);
  });
  it("runs 6 h after a good pass, 1 h after a failed one", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    expect(passDue(now, {})).toBe(true);
    expect(passDue(now, { lastOkAt: "2026-12-30T07:00:00Z", lastTryAt: "2026-12-30T07:00:00Z" })).toBe(false);
    expect(passDue(now, { lastOkAt: "2026-12-30T05:00:00Z", lastTryAt: "2026-12-30T11:30:00Z" })).toBe(false);
    expect(passDue(now, { lastOkAt: "2026-12-30T05:00:00Z", lastTryAt: "2026-12-30T10:50:00Z" })).toBe(true);
  });
});

describe("promo codes", () => {
  it("leaves the Luxe pieces out of promos, not a customer's own money", () => {
    const d = (value: object, wholeShop = true) => mustLeaveLuxeOut({ id: "1", title: "t", wholeShop, value });
    expect(d({ percentage: 0.1 })).toBe(true);
    expect(d({ amount: { amount: "15.0" } })).toBe(true);
    expect(d({ amount: { amount: "400.0" } })).toBe(false);
    expect(d({ percentage: 0.1 }, false)).toBe(false);
  });
});

describe("a sale of ours", () => {
  const now = new Date("2026-12-30T12:00:00Z");
  const unit = (over: Partial<LuxeUnit> = {}): LuxeUnit => ({ id: "u", orderRef: "#8100", sku: "LUX-1", productName: "Chanel Sac", state: "ORDERED", orderedAt: "2026-12-30T10:00:00Z", ...over });
  it("rings for Luxe pieces nobody bought", () => {
    expect(luxeToBuy([unit(), unit({ sku: "FD4116-400" }), unit({ state: "BOUGHT" }), unit({ orderedAt: "2026-11-01T10:00:00Z" })], now)).toHaveLength(1);
  });
  it("says whether the piece is still there", () => {
    expect(luxeOrderMessage(unit(), piece(), open(990)).message).toContain("Encore disponible : 990 EUR");
    expect(luxeOrderMessage(unit(), piece(), gone).message).toContain("prévenir le client et rembourser");
    expect(luxeOrderMessage(unit(), null, null).message).toContain("introuvable");
    expect(luxeOrderMessage(unit(), piece(), open()).click).toBe("https://b2bstore.luxclusif.com/products/sac");
  });
});
