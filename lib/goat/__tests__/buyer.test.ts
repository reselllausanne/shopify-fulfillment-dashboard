import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { draftCostChf, draftProblem, mayWrite, PAYPAL_PATH, paypalGate, readDraft, readPaypalAnswer, type GoatDraft, type PaypalAnswer } from "../buyRules";
import { buyOnGoat, dueJobs, settleWaiting, type BuyDeps, type GoatJob } from "../buyer";
import { LINK_MS, listClaims, NOT_CONFIRMED, oneAtATime, pairKeyOf, readClaim, REFUSED_MS, REMIND_MS, spentToday, STALE_MS, takenByGoat, type Claim, writeClaim } from "../claims";

const model: GoatCostModel = { usdChf: 0.8, shipUsd: 50, vat: 0.081, importFeeChf: 20, minSavingChf: 30, minSavingPct: 0.12 };
const ADDRESS = 103838673;
const NOW = new Date("2026-12-29T10:00:00Z");

/** What GOAT really answers for an order not paid yet (read on 2026-12-28, personal fields left out). */
const raw = (o: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => ({
  number: 789855779, status: "pending", finalPriceCents: 17500, priceCents: 12500, addressId: ADDRESS,
  pricingBreakdown: { total: { localizedAmount: { currency: "USD", amount: 17500, amountUsdCents: 17500 } } },
  product: { shoeCondition: "new", variantShoeCondition: "new_no_defects", boxCondition: "good_condition", hasDefects: false, sizeOption: { presentation: "10", value: 10 }, productTemplate: { id: 674123, name: "Air Jordan 1 High FlyEase" }, ...p },
  ...o,
});
const draft = (o = {}, p = {}) => readDraft(raw(o, p)) as GoatDraft;
const want = { goatId: 674123, sizeUs: "10", saleChf: 230, channel: "GALAXUS" as const };
const limits = { addressId: ADDRESS, spentTodayChf: 0, model };

const job = (o: Partial<GoatJob> = {}): GoatJob => ({ ...want, key: "galaxus:line1:0", unitId: "u1", orderRef: "212881326", title: "Jordan 1 High FlyEase", slug: "aj1", url: "https://www.goat.com/sneakers/aj1", ...o });
const LINK = "https://www.paypal.com/checkoutnow?token=0AB12345CD678901E";
const deps = (o: { taken?: BuyDeps["taken"]; ask?: () => Promise<PaypalAnswer>; draft?: GoatDraft; record?: BuyDeps["record"]; checkout?: BuyDeps["checkout"]; history?: Array<[string, string | null]> } = {}) => {
  const ask = vi.fn(o.ask ?? (async () => ({ kind: "link", url: LINK }) as PaypalAnswer));
  const d = {
    taken: vi.fn(o.taken ?? (async () => null)),
    checkout: vi.fn(o.checkout ?? (async (_w, fn) => fn({ draft: o.draft ?? draft(), ask }))) as BuyDeps["checkout"],
    model: async () => model,
    history: vi.fn(async () => new Map(o.history ?? [])),
    record: vi.fn(o.record ?? (async () => {})),
    notify: vi.fn(async () => true),
  };
  return { ...d, ask };
};
const at = { now: () => NOW };

beforeEach(() => {
  process.env.GOAT_BUYER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "goat-buyer-"));
});

describe("what may be paid", () => {
  it("the right pair, new, to the warehouse, with a margin", () => {
    expect(draftCostChf(draft(), model)).toBeCloseTo(175 * 0.8 * (1.081 + 0.04) + 20, 2);
    expect(draftProblem(draft(), want, limits)).toBeNull();
  });
  it.each([
    ["another product", draft({}, { productTemplate: { id: 1, name: "Dunk" } }), {}, {}, /autre produit/],
    ["another size", draft({}, { sizeOption: { presentation: "10.5" } }), {}, {}, /autre taille/],
    ["used", draft({}, { shoeCondition: "used" }), {}, {}, /pas neuve/],
    ["a damaged box", draft({}, { boxCondition: "badly_damaged" }), {}, {}, /boîte/],
    ["another address", draft({ addressId: 122090041 }), {}, {}, /adresse/],
    ["already paid", draft({ status: "sold" }), {}, {}, /déjà/],
    ["over 500 CHF", draft({ finalPriceCents: 60000, pricingBreakdown: { total: { localizedAmount: { amountUsdCents: 60000 } } } }), { saleChf: 2000 }, {}, /500 CHF par paire/],
    ["over 1000 CHF in the day", draft(), {}, { spentTodayChf: 900 }, /1000 CHF par jour/],
    ["over the person's limit", draft(), {}, { maxChf: 150 }, /limite donnée/],
    ["at a loss once the exchange fee is counted", draft(), { saleChf: 178 }, {}, /à perte/],
    ["an unknown sale price", draft(), { saleChf: null }, {}, /inconnu/],
  ])("not %s", (_n, d, w, l, why) => expect(draftProblem(d, { ...want, ...w }, { ...limits, ...l })).toMatch(why));
  it("a person's own limit accepts a loss, never above that limit nor above the caps", () => {
    const cost = draftCostChf(draft(), limits.model);
    const at = (maxChf: number | null, spentTodayChf = 0) => draftProblem(draft(), { ...want, saleChf: 50 }, { ...limits, spentTodayChf, maxChf });
    expect(at(null)).toMatch(/à perte/);
    expect(at(Math.ceil(cost))).toBeNull();
    expect(at(Math.floor(cost) - 1)).toMatch(/limite donnée/);
    expect(at(Math.ceil(cost), 1000)).toMatch(/par jour/);
  });
  it("a small loss only when the order has waited: 25 CHF, 15 % of the sale at most", () => {
    const at = (saleChf: number, stuck: boolean) => draftProblem(draft(), { ...want, saleChf, stuck }, limits);
    expect(at(165, false)).toMatch(/à perte/);
    expect(at(165, true)).toBeNull(); // -14.5
    expect(at(150, true)).toMatch(/à perte/); // -29
  });
  it("an order missing a field, or with two totals, is unreadable", () => {
    expect(readDraft(raw({ finalPriceCents: 17400 }))).toBeNull();
    expect(readDraft(raw({ pricingBreakdown: null }))).toBeNull();
    expect(readDraft(null)).toBeNull();
  });
});

describe("what may leave the browser", () => {
  it("nothing that changes the address, the card or the order", () => {
    expect(mayWrite("PUT", "/checkout-api/v1/orders/1", '{"order":{"updateCurrency":true}}')).toBe(true);
    expect(mayWrite("PUT", "/checkout-api/v1/orders/1", '{"order":{"updateCurrency":true,"addressId":2}}')).toBe(false);
    expect(mayWrite("PUT", "/checkout-api/v1/orders/1", '{"order":{"addressId":2}}')).toBe(false);
    expect(mayWrite("PUT", "/checkout-api/v1/currencies/set_preferred_currency", '{"currency":"EUR"}')).toBe(false);
    expect(mayWrite("POST", "/checkout-api/v1/addresses", "{}")).toBe(false);
    expect(mayWrite("PUT", "/checkout-api/v1/orders/1/buy/card", '{"finalPriceCents":17500}')).toBe(false);
  });
  it("PayPal is asked once, for this order; the saved card never pays", () => {
    const g = paypalGate("789");
    expect(g.allow("POST", PAYPAL_PATH, '{"orderNumber":"790"}')).toBe(false);
    expect(g.allow("PUT", "/checkout-api/v1/orders/789/buy/card", '{"finalPriceCents":17500}')).toBe(false);
    expect(g.allow("POST", "/checkout-api/v1/alipay", '{"orderNumber":"789"}')).toBe(false);
    expect(g.allow("POST", PAYPAL_PATH, '{"orderNumber":"789","countryCode":"CH"}')).toBe(true);
    expect(g.allow("POST", PAYPAL_PATH, '{"orderNumber":"789"}')).toBe(false);
    expect(mayWrite("POST", PAYPAL_PATH, '{"orderNumber":"789"}')).toBe(false);
  });
  it("only PayPal's own page counts as a link", () => {
    expect(readPaypalAnswer(200, JSON.stringify(LINK))).toEqual({ kind: "link", url: LINK });
    for (const url of ["https://paypal.evil.com/checkoutnow?token=AB", "http://www.paypal.com/checkoutnow?token=AB", "https://www.paypal.com/checkoutnow?token=AB&x=https://evil"]) expect(readPaypalAnswer(200, JSON.stringify(url)).kind).toBe("refused");
    expect(readPaypalAnswer(422, '{"message":"Order is not available."}')).toEqual({ kind: "refused", reason: "GOAT ne donne pas le lien PayPal : Order is not available." });
    expect(readPaypalAnswer(502, "<html>")).toMatchObject({ kind: "refused", reason: expect.stringContaining("502") });
  });
});

describe("one purchase", () => {
  it("claims, asks PayPal, sends the link to the phone, and keeps the pair", async () => {
    const seen: string[] = [];
    const see = () => void seen.push((readClaim("galaxus:line1:0") as Claim).status);
    const d = deps({ taken: async () => (see(), null), ask: async () => (see(), { kind: "link", url: LINK }) });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "link", goatOrder: "789855779", usd: 175, url: LINK });
    expect(seen).toEqual(["busy", "busy", "busy"]);
    expect(readClaim("galaxus:line1:0")).toMatchObject({ status: "waiting", payUrl: LINK });
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect(d.notify).toHaveBeenCalledWith(expect.objectContaining({ click: LINK, message: expect.stringContaining("175 USD") }));
    // Not paid yet: nothing in the book, but StockX leaves the pair and the day's cap counts it.
    expect(d.record).not.toHaveBeenCalled();
    expect(takenByGoat("galaxus:line1:0")).toBe(true);
    expect(spentToday(listClaims(), NOW)).toBeCloseTo(176.94, 1);
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "skipped" });
    expect(d.ask).toHaveBeenCalledTimes(1);
  });
  it("the same GOAT order never serves two customers", async () => {
    const d = deps();
    await buyOnGoat(job(), d, at);
    expect(await buyOnGoat(job({ key: "galaxus:line2:0", orderRef: "211105460" }), d, at)).toMatchObject({ kind: "refused", reason: expect.stringContaining("212881326") });
    expect(d.ask).toHaveBeenCalledTimes(1);
  });
  it("a quote pays nothing and leaves nothing behind", async () => {
    const d = deps();
    expect(await buyOnGoat(job(), d, { ...at, quoteOnly: true })).toMatchObject({ kind: "quote", usd: 175, problem: null });
    expect(d.ask).not.toHaveBeenCalled();
    expect(listClaims()).toEqual([]);
  });
  it("the StockX buyer on it: left alone, silently", async () => {
    const d = deps({ taken: async () => ({ why: "l'acheteur StockX est dessus" }) });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "skipped" });
    expect(d.checkout).not.toHaveBeenCalled();
    expect(d.notify).not.toHaveBeenCalled();
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
  });
  it("bought by someone while the page was opening: not paid", async () => {
    let n = 0;
    const d = deps({ taken: async () => (n++ ? { why: "déjà achetée" } : null) });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "refused" });
    expect(d.ask).not.toHaveBeenCalled();
  });
  it("a mail says a person bought it: told once, not bought", async () => {
    const d = deps({ taken: async () => ({ why: "un mail d'achat GOAT existe déjà", tell: true }) });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "refused" });
    expect(d.checkout).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledTimes(1);
  });
  it("refused by GOAT: StockX may have the pair, the GOAT buyer waits 12 h", async () => {
    const d = deps({ ask: async () => ({ kind: "refused", reason: "GOAT refuse" }) });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "refused" });
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
    expect(spentToday(listClaims(), NOW)).toBe(0);
    const j = { ...job(), orderedAt: NOW };
    expect(dueJobs([j], listClaims(), new Date(NOW.getTime() + 3_600_000))).toHaveLength(0);
    expect(dueJobs([j], listClaims(), new Date(NOW.getTime() + REFUSED_MS))).toHaveLength(1);
  });
  it("at a loss: not bought, and the phone stays quiet", async () => {
    const d = deps();
    expect(await buyOnGoat(job({ saleChf: 150 }), d, at)).toMatchObject({ kind: "refused", reason: expect.stringContaining("à perte") });
    expect(d.ask).not.toHaveBeenCalled();
    expect(d.notify).not.toHaveBeenCalled();
  });
  it("the browser dies while asking PayPal: nobody has a link, the pair is free", async () => {
    const d = deps({ ask: async () => { throw new Error("Target closed"); } });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "refused" });
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
    expect(d.record).not.toHaveBeenCalled();
  });
  it("the message names the model code and our size", async () => {
    const d = deps();
    await buyOnGoat(job({ style: "FV7960", sizeEu: "42 2/3" }), d, at);
    expect(d.notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/ · FV7960 · 42 2\/3 \(US [\d.]+\)\n/) }));
  });
  it("the page does not open: nothing paid, the pair is free", async () => {
    const d = deps({ checkout: async () => { throw new Error("la taille n'apparaît pas"); } });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "refused" });
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
    expect(d.notify).not.toHaveBeenCalled();
  });
});

describe("what became of the link", () => {
  const sent = async (o: Parameters<typeof deps>[0] = {}) => {
    const d = deps(o);
    await buyOnGoat(job(), d, at);
    d.notify.mockClear();
    return d;
  };
  const after = (ms: number) => new Date(NOW.getTime() + ms);

  it("in GOAT's history: paid, written in the book, said once", async () => {
    const d = await sent({ history: [["789855779", null]] });
    expect(await settleWaiting(d, after(600_000))).toEqual([{ orderRef: "212881326", now: "paid" }]);
    expect(d.record).toHaveBeenCalledWith(expect.objectContaining({ unitId: "u1", key: "galaxus:line1:0" }), "789855779", expect.closeTo(176.94, 1));
    expect(readClaim("galaxus:line1:0")).toMatchObject({ status: "paid" });
    expect((readClaim("galaxus:line1:0") as Claim).payUrl).toBeUndefined();
    expect(await settleWaiting(d, after(1_200_000))).toEqual([]);
    expect(d.record).toHaveBeenCalledTimes(1);
    expect(d.notify).toHaveBeenCalledTimes(1);
  });
  it("not there yet: kept as long as PayPal may still take it, then free", async () => {
    const d = await sent();
    expect(await settleWaiting(d, after(LINK_MS - 1))).toEqual([]);
    expect(takenByGoat("galaxus:line1:0")).toBe(true);
    expect(await settleWaiting(d, after(LINK_MS))).toEqual([{ orderRef: "212881326", now: "refused" }]);
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
    expect(d.record).not.toHaveBeenCalled();
    expect(d.notify).not.toHaveBeenCalled();
  });
  it("nobody confirmed after 2 h: one reminder with the link; a dead link gives a new one without the 12 h", async () => {
    const d = await sent();
    await settleWaiting(d, after(REMIND_MS));
    await settleWaiting(d, after(REMIND_MS + 600_000));
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect(d.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Rappel, expire dans 1 h : 212881326", click: expect.stringContaining("paypal") }));
    await settleWaiting(d, after(LINK_MS));
    expect(readClaim("galaxus:line1:0")).toMatchObject({ status: "refused", reason: NOT_CONFIRMED });
    expect(dueJobs([{ ...job(), orderedAt: NOW }], listClaims(), after(LINK_MS + 60_000))).toHaveLength(1);
  });
  it("cancelled by GOAT: free again, a person is told", async () => {
    const d = await sent({ history: [["789855779", "CANCELLED"]] });
    await settleWaiting(d, after(600_000));
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
    expect(d.notify).toHaveBeenCalledTimes(1);
  });
  it("an unreadable history changes nothing, even past the hour", async () => {
    const d = await sent();
    d.history.mockRejectedValue(new Error("GOAT a répondu 403"));
    await expect(settleWaiting(d, after(LINK_MS * 2))).rejects.toThrow("403");
    expect(readClaim("galaxus:line1:0")).toMatchObject({ status: "waiting" });
  });
  it("paid but not written in the book: still paid, and the phone says it", async () => {
    const d = await sent({ history: [["789855779", null]], record: async () => { throw new Error("db"); } });
    expect(await settleWaiting(d, after(600_000))).toMatchObject([{ now: "paid" }]);
    expect(d.notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("À noter à la main") }));
  });
  it("GOAT is not read when no link is waiting", async () => {
    const d = deps();
    expect(await settleWaiting(d, NOW)).toEqual([]);
    expect(d.history).not.toHaveBeenCalled();
  });
});

describe("which pairs", () => {
  it("an order still open is bought whatever its age, on both channels", () => {
    const old = new Date(NOW.getTime() - 30 * 86_400_000);
    const jobs = [{ ...job({ key: "shopify:1", channel: "SHOPIFY" }), orderedAt: old }, { ...job(), orderedAt: old }, { ...job({ key: "shopify:2", channel: "SHOPIFY" }), orderedAt: NOW }];
    expect(dueJobs(jobs, [], NOW).map((j) => j.key)).toEqual(["shopify:1", "galaxus:line1:0", "shopify:2"]);
  });
});

describe("a pair GOAT is known to sell far above the sale", () => {
  it("is not opened; a small gap is looked at", () => {
    const at = (knownChf?: number, stuck = false) => dueJobs([{ ...job({ saleChf: 200, knownChf, stuck }), orderedAt: NOW }], [], NOW).length;
    expect([at(), at(180), at(208), at(230), at(230, true), at(245, true)]).toEqual([1, 1, 1, 0, 1, 0]);
  });
});

describe("after a crash, and side by side", () => {
  const claim = (o: Partial<Claim>): Claim => ({ key: "galaxus:l:0", unitId: "u", orderRef: "1", title: "t", at: NOW.getTime(), status: "busy", ...o });
  it("a page left open is forgotten", async () => {
    writeClaim(claim({ key: "shopify:1" }));
    await settleWaiting(deps(), new Date(NOW.getTime() + STALE_MS - 1));
    expect(listClaims().map((c) => c.status)).toEqual(["busy"]);
    await settleWaiting(deps(), new Date(NOW.getTime() + STALE_MS));
    expect(listClaims()).toEqual([]);
  });
  it("a rebuy or an extra unit of the line is the same pair; an unreadable claim counts as claimed", () => {
    expect(pairKeyOf("shopify:12:rebuy:ab:9")).toBe("shopify:12");
    writeClaim(claim({ key: "shopify:12", status: "paid" }));
    expect(takenByGoat("shopify:12:rebuy:ab:9")).toBe(true);
    expect(takenByGoat("shopify:13")).toBe(false);
    expect(takenByGoat("galaxus:l:1")).toBe(false);
    fs.writeFileSync(path.join(process.env.GOAT_BUYER_DIR!, "claims", "shopify_14.json"), "{");
    expect(takenByGoat("shopify:14")).toBe(true);
  });
  it("one purchase at a time", async () => {
    const inside = await oneAtATime(async () => await oneAtATime(async () => "second"));
    expect(inside).toBeNull();
    expect(await oneAtATime(async () => "next")).toBe("next");
  });
});
