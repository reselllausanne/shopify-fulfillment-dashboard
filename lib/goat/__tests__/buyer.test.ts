import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { draftCostChf, draftProblem, mayWrite, payGate, readDraft, readPayAnswer, type GoatDraft } from "../buyRules";
import { buyOnGoat, dueJobs, settleCrashed, type BuyDeps, type GoatJob } from "../buyer";
import type { PayResult } from "../checkout";
import { CARD_PAUSE_MS, cardPaused, cardRefused, goatHalt, listClaims, oneAtATime, pairKeyOf, readClaim, REFUSED_MS, spentToday, STALE_MS, takenByGoat, writeClaim, type Claim } from "../claims";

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
const deps = (o: { taken?: BuyDeps["taken"]; pay?: () => Promise<PayResult>; draft?: GoatDraft; record?: BuyDeps["record"]; checkout?: BuyDeps["checkout"] } = {}) => {
  const pay = vi.fn(o.pay ?? (async () => ({ kind: "paid" }) as PayResult));
  const d = {
    taken: vi.fn(o.taken ?? (async () => null)),
    checkout: vi.fn(o.checkout ?? (async (_w, fn) => fn({ draft: o.draft ?? draft(), pay }))) as BuyDeps["checkout"],
    model: async () => model,
    record: vi.fn(o.record ?? (async () => {})),
    notify: vi.fn(async () => true),
  };
  return { ...d, pay };
};
const at = { now: () => NOW };

beforeEach(() => {
  process.env.GOAT_BUYER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "goat-buyer-"));
});

describe("what may be paid", () => {
  it("the right pair, new, to the warehouse, with a margin", () => {
    expect(draftCostChf(draft(), model)).toBeCloseTo(175 * 0.8 * (1.081 + 0.02) + 20, 2);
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
    ["at a loss once the card fee is counted", draft(), { saleChf: 178 }, {}, /à perte/],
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
  it("the payment passes once, for this order and this total", () => {
    const g = payGate("789", 17500);
    const p = "/checkout-api/v1/orders/789/buy/card";
    expect(g.allow("PUT", p, '{"finalPriceCents":17600}')).toBe(false);
    expect(g.allow("PUT", "/checkout-api/v1/orders/790/buy/card", '{"finalPriceCents":17500}')).toBe(false);
    expect(g.allow("PUT", "/checkout-api/v1/orders/789/buy/klarna", '{"finalPriceCents":17500}')).toBe(false);
    expect(g.passed()).toBe(0);
    expect(g.allow("PUT", p, '{"finalPriceCents":17500}')).toBe(true);
    expect(g.allow("PUT", p, '{"finalPriceCents":17500}')).toBe(false);
    expect(g.allow("PUT", p, '{"finalPriceCents":17500,"paymentIntentId":"pi_1"}')).toBe(false);
    g.bankAsked();
    expect(g.allow("PUT", p, '{"finalPriceCents":17500}')).toBe(false);
    expect(g.allow("PUT", p, '{"finalPriceCents":17500,"paymentIntentId":"pi_1"}')).toBe(true);
    expect(g.allow("PUT", p, '{"finalPriceCents":17500,"paymentIntentId":"pi_1"}')).toBe(false);
  });
  it("only a clear answer counts", () => {
    expect(readPayAnswer(200, "{}").kind).toBe("paid");
    expect(readPayAnswer(422, '{"error_code":"three_d_secure_required"}').kind).toBe("bank");
    expect(readPayAnswer(422, '{"message":"Your card was declined."}')).toEqual({ kind: "refused", reason: "GOAT refuse : Your card was declined." });
    expect(readPayAnswer(422, '{"message":"Billing verification required."}').kind).toBe("refused");
    expect(readPayAnswer(502, "<html>").kind).toBe("unknown");
    expect(readPayAnswer(409, "{}").kind).toBe("unknown");
  });
});

describe("one purchase", () => {
  it("claims, pays, writes it down and rings", async () => {
    const seen: string[] = [];
    const d = deps({ taken: async () => (seen.push((readClaim("galaxus:line1:0") as Claim).status), null), pay: async () => (seen.push((readClaim("galaxus:line1:0") as Claim).status), { kind: "paid" }) });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "bought", goatOrder: "789855779" });
    expect(seen).toEqual(["busy", "busy", "paying"]);
    expect(d.record).toHaveBeenCalledWith(expect.objectContaining({ unitId: "u1" }), "789855779", expect.closeTo(174.14, 1));
    expect(takenByGoat("galaxus:line1:0")).toBe(true);
    expect(spentToday(listClaims(), NOW)).toBeCloseTo(174.14, 1);
    // Never twice.
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "skipped" });
    expect(d.pay).toHaveBeenCalledTimes(1);
  });
  it("a quote pays nothing and leaves nothing behind", async () => {
    const d = deps();
    expect(await buyOnGoat(job(), d, { ...at, quoteOnly: true })).toMatchObject({ kind: "quote", usd: 175, problem: null });
    expect(d.pay).not.toHaveBeenCalled();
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
    expect(d.pay).not.toHaveBeenCalled();
  });
  it("a mail says a person bought it: told once, not bought", async () => {
    const d = deps({ taken: async () => ({ why: "un mail d'achat GOAT existe déjà", tell: true }) });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "refused" });
    expect(d.checkout).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledTimes(1);
  });
  it("refused by GOAT: StockX may have the pair, the GOAT buyer waits 12 h", async () => {
    const d = deps({ pay: async () => ({ kind: "refused", reason: "GOAT refuse" }) });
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
    expect(d.pay).not.toHaveBeenCalled();
    expect(d.notify).not.toHaveBeenCalled();
  });
  it.each([
    ["no clear answer", async () => ({ kind: "unknown", reason: "GOAT n'a pas répondu" }) as PayResult],
    ["the browser dies after the click", async () => { throw new Error("Target closed"); }],
  ])("%s: kept from StockX, counted, everything stops, a person is called", async (_n, pay) => {
    const d = deps({ pay });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "unknown" });
    expect(takenByGoat("galaxus:line1:0")).toBe(true);
    expect(goatHalt()).toContain("212881326");
    expect(spentToday(listClaims(), NOW)).toBeGreaterThan(0);
    expect(d.record).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledTimes(1);
  });
  it("the page does not open: nothing paid, the pair is free", async () => {
    const d = deps({ checkout: async () => { throw new Error("la taille n'apparaît pas"); } });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "refused" });
    expect(goatHalt()).toBeNull();
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
  });
  it("paid but not written in the book: still paid, and the phone says it", async () => {
    const d = deps({ record: async () => { throw new Error("db"); } });
    expect(await buyOnGoat(job(), d, at)).toMatchObject({ kind: "bought" });
    expect(d.notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("À noter à la main") }));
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
  it("a page left open is forgotten; a payment left half-way stops the buyer", async () => {
    writeClaim(claim({ key: "shopify:1" }));
    writeClaim(claim({ key: "shopify:2", status: "paying", goatOrder: "9", chf: 100 }));
    const notify = vi.fn(async () => true);
    await settleCrashed(notify, new Date(NOW.getTime() + STALE_MS - 1));
    expect(listClaims().map((c) => c.status).sort()).toEqual(["busy", "paying"]);
    await settleCrashed(notify, new Date(NOW.getTime() + STALE_MS));
    expect(listClaims().map((c) => c.status)).toEqual(["unknown"]);
    expect(goatHalt()).toBeTruthy();
    expect(notify).toHaveBeenCalledTimes(1);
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

describe("an empty card", () => {
  const EMPTY = "GOAT refuse : There was a problem processing your payment. Your payment could not be processed due to insufficient funds.";

  it("rings about the card, not about the pair, and everything waits 3 h", async () => {
    const d = deps({ pay: async () => ({ kind: "refused", reason: EMPTY }) });
    expect((await buyOnGoat(job(), d, at)).kind).toBe("refused");
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect((d.notify.mock.calls as unknown[][])[0][0]).toMatchObject({ dedupeKey: "goat-card" });
    expect(d.record).not.toHaveBeenCalled();
    expect(takenByGoat("galaxus:line1:0")).toBe(false);
    expect(cardPaused(listClaims(), NOW)).toBe(true);
    const later = new Date(NOW.getTime() + CARD_PAUSE_MS);
    expect(cardPaused(listClaims(), later)).toBe(false);
    expect(dueJobs([{ ...job(), orderedAt: NOW }], listClaims(), later)).toHaveLength(1);
  });

  it("another refusal does not stop the other pairs", () => {
    expect(cardRefused("GOAT demande le code au dos de la carte")).toBe(false);
    expect(cardRefused("la page GOAT ne répond pas (taille)")).toBe(false);
  });
});
