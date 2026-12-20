import { describe, expect, it, vi } from "vitest";
import type { UnbuyableConfig } from "./decide";
import { runPass, type Candidate, type LoadedCandidate, type PassDeps } from "./scan";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

const NOW = new Date("2026-12-26T10:00:00Z");
const live: UnbuyableConfig = { mode: "live", afterDays: 5, maxPerPass: 2 };
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

const cand = (n: number, cancelledDaysAgo: number): Candidate => ({
  unitId: `unit-${n}`,
  orderName: `#80${n}`,
  lineRef: `gid://shopify/LineItem/${n}`,
  productName: "Nike Cortez",
  sizeLabel: "41",
  supplyCancelledAt: ago(cancelledDaysAgo),
  matchId: `match-${n}`,
});

const item = (n: number, over: Partial<LoadedCandidate["facts"]> = {}, cancelledDaysAgo = 9): LoadedCandidate => ({
  candidate: cand(n, cancelledDaysAgo),
  facts: { channel: "SHOPIFY", unitState: "ORDERED", orderOpen: true, pairsOnLine: 1, linked: false, buyInProgress: false, questionOnPair: false, cancelMailSentAt: ago(8), canMail: true, ...over },
});

type Mocked = PassDeps & { [K in keyof PassDeps]: ReturnType<typeof vi.fn> };
const deps = (loaded: LoadedCandidate[], over: Partial<PassDeps> = {}): Mocked =>
  ({
    load: vi.fn(async () => loaded),
    notice: vi.fn(async () => ({ sent: true })),
    refund: vi.fn(async () => ({ amount: 238, currency: "CHF", mode: "CANCEL_LINE", repeated: false })),
    promo: vi.fn(async () => "EXCUSE-ABCDEFGH"),
    mail: vi.fn(async () => ({ sent: true })),
    noteSav: vi.fn(async () => true),
    ...over,
  }) as never;

describe("runPass", () => {
  it("does nothing when off", async () => {
    const d = deps([item(1)]);
    await runPass(d, { ...live, mode: "off" }, NOW);
    expect(d.load).not.toHaveBeenCalled();
    expect(d.refund).not.toHaveBeenCalled();
  });

  it("refunds, makes the code, then writes one mail with the amount and the code", async () => {
    const d = deps([item(1)]);
    const r = await runPass(d, live, NOW);
    expect(d.refund.mock.calls[0][0].unitId).toBe("unit-1");
    expect(d.refund.mock.calls[0][1]).toContain("Remboursement automatique");
    expect(d.mail).toHaveBeenCalledTimes(1);
    expect(d.mail).toHaveBeenCalledWith(expect.objectContaining({ unitId: "unit-1" }), { amount: 238, currency: "CHF", orderContinues: true, promoCode: "EXCUSE-ABCDEFGH" });
    expect(r.refunded[0].text).toBe("238.00 CHF remboursés, client prévenu par mail (code EXCUSE-ABCDEFGH)");
  });

  it("says the order is over when the last line was refunded", async () => {
    const d = deps([item(1)], { refund: vi.fn(async () => ({ amount: 526, currency: "CHF", mode: "CANCEL_ORDER", repeated: false })) });
    await runPass(d, live, NOW);
    expect(d.mail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orderContinues: false }));
  });

  it("never writes twice: a refund already done (SAV or an earlier pass) sends no mail and no code", async () => {
    const d = deps([item(1)], { refund: vi.fn(async () => ({ amount: 238, currency: "CHF", mode: "CANCEL_LINE", repeated: true })) });
    const r = await runPass(d, live, NOW);
    expect(d.promo).not.toHaveBeenCalled();
    expect(d.mail).not.toHaveBeenCalled();
    expect(r.refunded[0].text).toContain("déjà remboursés");
  });

  it("a refusal (line refunded by hand, shipped…) sends nothing and the next pair goes on", async () => {
    const refund = vi.fn().mockRejectedValueOnce(new Error("Cet article a déjà été annulé depuis la fiche")).mockResolvedValueOnce({ amount: 100, currency: "CHF", mode: "CANCEL_LINE", repeated: false });
    const d = deps([item(1, {}, 20), item(2, {}, 15)], { refund });
    const r = await runPass(d, live, NOW);
    expect(r.errors[0].text).toContain("déjà été annulé");
    expect(d.mail).toHaveBeenCalledTimes(1);
    expect(d.mail.mock.calls[0][0].unitId).toBe("unit-2");
  });

  it("without a code (shop refused), the mail still leaves and the report says why", async () => {
    const d = deps([item(1)], { promo: vi.fn(async () => Promise.reject(new Error("code promo non créé : Access denied"))) });
    const r = await runPass(d, live, NOW);
    expect(d.mail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ promoCode: null }));
    expect(r.refunded[0].text).toContain("Access denied");
  });

  it("tells the customer first when the cancel mail never left, and refunds nothing yet", async () => {
    const d = deps([item(1, { cancelMailSentAt: null })]);
    const r = await runPass(d, live, NOW);
    expect(d.notice).toHaveBeenCalledTimes(1);
    expect(d.refund).not.toHaveBeenCalled();
    expect(r.noticed[0].text).toContain("remboursement le 31.12");
  });

  it("caps the refunds of one pass, oldest cancellation first", async () => {
    const d = deps([item(3, {}, 9), item(1, {}, 20), item(2, {}, 15)]);
    const r = await runPass(d, live, NOW);
    expect(d.refund.mock.calls.map((c) => c[0].unitId)).toEqual(["unit-1", "unit-2"]);
    expect(r.waiting.map((l) => l.order)).toEqual(["#803"]);
  });

  it("dry run touches nothing", async () => {
    const d = deps([item(1), item(2, { cancelMailSentAt: null }), item(3, { cancelMailSentAt: ago(1) })]);
    const r = await runPass(d, { ...live, mode: "dry" }, NOW);
    expect(r.wouldAct).toHaveLength(2);
    for (const f of [d.refund, d.mail, d.notice, d.promo, d.noteSav]) expect(f).not.toHaveBeenCalled();
  });

  it("tells the SAV in her « Retard » ticket that the machine has the pair, then that it is refunded", async () => {
    const d = deps([item(1), item(2, { cancelMailSentAt: ago(1) })]);
    await runPass(d, live, NOW);
    const calls = d.noteSav.mock.calls.map((c) => [c[0].unitId, c[1], c[2]]);
    expect(calls).toContainEqual(["unit-2", "OWNED", expect.stringContaining("Ne rien écrire au client")]);
    expect(calls).toContainEqual(["unit-2", "OWNED", expect.stringContaining("le 30.12")]);
    expect(calls).toContainEqual(["unit-1", "REFUNDED", expect.stringContaining("238.00 CHF")]);
  });

  it("a Gorgias failure never stops the refund nor the mail", async () => {
    const d = deps([item(1)], { noteSav: vi.fn(async () => Promise.reject(new Error("Gorgias 503"))) });
    const r = await runPass(d, live, NOW);
    expect(d.mail).toHaveBeenCalledTimes(1);
    expect(r.refunded).toHaveLength(1);
    expect(r.errors[0].text).toContain("Gorgias 503");
  });
});

describe("searched elsewhere before any refund", () => {
  const found = { seller: "SporTipTop", priceChf: 193, shipChf: 20, url: "https://shop.example/p", where: "CH" as const };

  it("a pair found elsewhere is not refunded: a person buys it, the phone is told", async () => {
    const alertFound = vi.fn(async () => undefined);
    const d = deps([item(1)], { elsewhere: vi.fn(async () => ({ searched: true, paid: true, found })), alertFound });
    const r = await runPass(d, live, NOW);
    expect(d.refund).not.toHaveBeenCalled();
    expect(r.people[0].text).toContain("Trouvée ailleurs : SporTipTop");
    expect(alertFound).toHaveBeenCalledWith(expect.objectContaining({ unitId: "unit-1" }), found);
  });

  it("nothing found: refunded as before", async () => {
    const d = deps([item(1)], { elsewhere: vi.fn(async () => ({ searched: true, paid: false, found: null })) });
    const r = await runPass(d, live, NOW);
    expect(d.refund).toHaveBeenCalledTimes(1);
    expect(r.refunded).toHaveLength(1);
  });

  it("never refunds a pair nobody searched for; at most 3 paid searches a pass", async () => {
    const elsewhere = vi.fn(async (_c: Candidate, allowPaid: boolean) => (allowPaid ? { searched: true, paid: true, found: null } : { searched: false, paid: false, found: null }));
    const d = deps([item(1), item(2), item(3), item(4)], { elsewhere });
    const r = await runPass(d, { ...live, maxPerPass: 10 }, NOW);
    expect(elsewhere.mock.calls.map((c) => c[1])).toEqual([true, true, true, false]);
    expect(d.refund).toHaveBeenCalledTimes(3);
    expect(r.waiting.map((w) => w.text).join(" ")).toContain("Recherche dans les autres boutiques au prochain passage");
  });

  it("searches while waiting too, so a person can buy before the refund date", async () => {
    const elsewhere = vi.fn(async () => ({ searched: true, paid: true, found }));
    const d = deps([item(1, { cancelMailSentAt: ago(1) })], { elsewhere });
    const r = await runPass(d, live, NOW);
    expect(elsewhere).toHaveBeenCalledTimes(1);
    expect(r.people).toHaveLength(1);
  });
});
