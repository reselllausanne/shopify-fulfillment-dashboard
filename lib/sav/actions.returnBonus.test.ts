/**
 * Store credit +5 % on a return: the return refunds the paid price, the bonus is credited apart, once.
 * The journal is an in-memory table that keeps the opKey unique and the updatedAt of every write, like Postgres does,
 * so double clicks and retries race for real. The shop is a fake that keeps the store credit it was asked for.
 * Nothing here reaches a real shop or a real base.
 */
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any> & { id: string; opKey: string; status: string; createdAt: Date; updatedAt: Date };

const { journal, prismaMock } = vi.hoisted(() => {
  const journal = {
    rows: [] as Row[],
    seq: 0,
    clock: () => new Date("2026-12-10T10:00:00Z"),
    /** Throws on the next update whose data matches (a write lost after the shop answered). */
    failUpdate: null as null | ((data: Record<string, any>) => boolean),
  };
  const stamp = () => new Date(journal.clock().getTime() + ++journal.seq);
  const copy = (r: Row | undefined | null) => (r ? { ...r } : null);
  const fits = (row: Row, where: Record<string, any> = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v instanceof Date) return row[k] instanceof Date && row[k].getTime() === v.getTime();
      if (v && typeof v === "object" && "lt" in v) return row[k] instanceof Date && row[k].getTime() < v.lt.getTime();
      if (v && typeof v === "object" && "in" in v) return v.in.includes(row[k]);
      return row[k] === v;
    });
  const json = (v: unknown) => (v === Prisma.JsonNull || v === undefined ? null : JSON.parse(JSON.stringify(v)));
  const prismaMock = {
    savRequest: { findMany: vi.fn(async () => []) },
    savAction: {
      findUnique: vi.fn(async ({ where }: { where: Record<string, any> }) => copy(journal.rows.find((r) => (where.opKey ? r.opKey === where.opKey : r.id === where.id)))),
      findMany: vi.fn(async ({ where }: { where: Record<string, any> }) => journal.rows.filter((r) => fits(r, where)).map((r) => ({ ...r }))),
      create: vi.fn(async ({ data }: { data: Record<string, any> }) => {
        if (journal.rows.some((r) => r.opKey === data.opKey)) throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed on the fields: (`opKey`)", { code: "P2002", clientVersion: "test" });
        const at = stamp();
        const row = { error: null, note: null, requestId: null, lineId: null, ...data, result: json(data.result), id: `a${journal.rows.length + 1}`, createdAt: at, updatedAt: at } as Row;
        journal.rows.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        if (journal.failUpdate?.(data)) {
          journal.failUpdate = null;
          throw new Error("connection lost");
        }
        const row = journal.rows.find((r) => r.id === where.id);
        if (!row) throw new Error("no such row");
        Object.assign(row, data, "result" in data ? { result: json(data.result) } : {}, { updatedAt: stamp() });
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const hit = journal.rows.filter((r) => fits(r, where));
        for (const row of hit) Object.assign(row, data, "result" in data ? { result: json(data.result) } : {}, { updatedAt: stamp() });
        return { count: hit.length };
      }),
    },
  };
  return { journal, prismaMock };
});
vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));

import { BONUS_SCOPE_MISSING, SAV_ACTIONS_OFF, createSavActions, returnBonusKey } from "./actions";
import type { OrderFile } from "./orderFile";
import type { SavReturnFile } from "./returnFiles";
import { assessOrder, type SavLine, type SavOrder } from "./rules";

const START = new Date("2026-12-10T10:00:00Z");
let now = START;
const later = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000);
};

const line: SavLine = {
  id: "111",
  title: "Nike Dunk Low Panda",
  size: "42",
  quantity: 1,
  unitPrice: 150,
  stage: "SHIPPED",
  shippedAt: "2026-12-01T09:00:00Z",
  deliveredAt: "2026-12-04T09:00:00Z",
  trackingNumber: null,
  trackingUrl: null,
  etaEnd: null,
  returnStatus: "contrôlé, remboursement à faire",
  sku: "DD1391-100-42",
};
const ret: SavReturnFile = {
  id: "r1",
  name: "#8101-R1",
  status: "contrôlé, remboursement à faire",
  localStatus: "inspected",
  createdAt: "2026-12-08T10:00:00Z",
  requestedAt: "2026-12-08T10:00:00Z",
  label: null,
  reasonCode: "SIZE_CHANGE",
  reasonLabel: "Changement de taille",
  currency: "CHF",
  items: [{ title: "Nike Dunk Low Panda", size: "42", sku: "DD1391-100-42", quantity: 1, unitPrice: 150, lineId: "111", priceFromOrder: true }],
  lineIds: ["111"],
  deliveredAt: "2026-12-04T09:00:00Z",
  inspection: { condition: "ok", restocked: true, note: null },
  refund: null,
  undeliverable: false,
};
function orderFile(): OrderFile {
  const order: SavOrder = { name: "#8101", createdAt: "2026-11-28T10:00:00Z", currency: "CHF", totalPaid: 158, totalRefunded: 0, shippingPaid: 8, express: false, cancelledAt: null, financialStatus: "PAID", lines: [line], shippingCountry: "CH" };
  return {
    order,
    shopifyOrderId: "8101",
    adminUrl: null,
    customer: { id: "gid://shopify/Customer/77", firstName: "Ana", lastName: "Muster", email: null },
    language: "fr",
    shippingAddress: "Ana Muster, Rue du Lac 1, 1000 Lausanne, CH",
    address: null,
    shippingTitle: "Standard",
    fulfillmentStatus: "FULFILLED",
    services: [],
    refunds: [],
    returns: [ret],
    assessment: assessOrder(order, { now: START }),
  };
}

/** What the fake shop does on each bonus credit asked, in order (then "ok"). */
type Step = "ok" | "refuse" | "throttled" | "readonly" | "unreached" | "lost" | "denied" | "denied403";

function setup(opts: { enabled?: boolean } = {}) {
  const enabled = { value: opts.enabled !== false };
  const shop = {
    plan: [] as Step[],
    lookupFails: false,
    lookupDenied: false,
    creditCalls: 0,
    lookups: 0,
    /** Store credit movements on the customer's account, as the shop keeps them. */
    movements: [] as { id: string; amount: { amount: string; currencyCode: string }; createdAt: string; event: string }[],
  };
  const credit = (amount: string, event: string) => {
    const t = { id: `gid://shopify/StoreCreditAccountCreditTransaction/${shop.movements.length + 1}`, amount: { amount, currencyCode: "CHF" }, createdAt: now.toISOString(), event };
    shop.movements.push(t);
    return t;
  };
  const refundReturn = vi.fn(async (input: { amount: number; method: string }) => {
    if (input.method === "store_credit") credit(input.amount.toFixed(2), "ORDER_REFUND");
    return { ok: true, shopifyStatus: "CLOSED" };
  });
  const gql = vi.fn(async (query: string, variables: Record<string, any>): Promise<any> => {
    if (query.includes("SavReturnBonusCredit")) {
      shop.creditCalls += 1;
      const step = shop.plan.shift() ?? "ok";
      const amount = String(variables.creditInput.creditAmount.amount);
      if (step === "ok") {
        const t = credit(amount, "ADJUSTMENT");
        return { data: { storeCreditAccountCredit: { storeCreditAccountTransaction: { id: t.id, amount: t.amount, account: { id: "gid://shopify/StoreCreditAccount/3", balance: { amount: "157.50", currencyCode: "CHF" } } }, userErrors: [] } } };
      }
      if (step === "refuse") return { data: { storeCreditAccountCredit: { storeCreditAccountTransaction: null, userErrors: [{ field: ["creditInput"], message: "Store credit limit exceeded" }] } } };
      if (step === "throttled") return { data: null, errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] };
      if (step === "readonly") throw new Error("Boutique en lecture seule sur cette copie (SHOPIFY_READ_ONLY) : la modification n'a pas été envoyée.");
      if (step === "unreached") throw new Error("Shopify HTTP 502: bad gateway");
      if (step === "denied") return { data: null, errors: [{ message: "Access denied for storeCreditAccountCredit field. Required access: `write_store_credit_account_transactions` access scope.", extensions: { code: "ACCESS_DENIED" } }] };
      if (step === "denied403") throw new Error('Shopify HTTP 403: {"errors":"[API] This action requires merchant approval for write_store_credit_account_transactions scope."}');
      // "lost": the shop credited it, the answer never came back.
      credit(amount, "ADJUSTMENT");
      throw new Error("fetch failed");
    }
    if (query.includes("SavReturnBonusLookup")) {
      shop.lookups += 1;
      if (shop.lookupFails) throw new Error("fetch failed");
      if (shop.lookupDenied) return { data: null, errors: [{ message: "Access denied for storeCreditAccounts field. Required access: `read_store_credit_account_transactions` access scope.", extensions: { code: "ACCESS_DENIED" } }] };
      return { data: { customer: { storeCreditAccounts: { nodes: [{ id: "gid://shopify/StoreCreditAccount/3", transactions: { nodes: [...shop.movements].reverse() } }] } } } };
    }
    throw new Error(`unexpected call to the shop: ${query.slice(0, 50)}`);
  });
  const notify = vi.fn(async () => undefined);
  const actions = createSavActions({
    gql: gql as any,
    loadFile: async (name) => (name === "#8101" ? orderFile() : null),
    notify,
    enabled: () => enabled.value,
    now: () => now,
    refundReturn,
    refuseReturn: vi.fn(async () => ({ ok: true })),
    completeReturnFile: vi.fn(async () => true),
  });
  /** Bonus credits the shop really made (refunds through the return are not bonuses). */
  const bonusesCredited = () => shop.movements.filter((m) => m.event === "ADJUSTMENT").length;
  return { actions, shop, gql, refundReturn, notify, enabled, bonusesCredited };
}

const refundAsk = (opKey = "op-key-credit-1") => ({ orderName: "#8101", kind: "RETURN_REFUND" as const, returnId: "r1", method: "STORE_CREDIT" as const, opKey, expectedAmount: 157.5 });
const retryAsk = { orderName: "#8101", returnId: "r1" };
const bonusRow = () => journal.rows.find((r) => r.opKey === returnBonusKey("r1")) ?? null;
const refundRow = () => journal.rows.find((r) => r.mode === "RETURN_STORE_CREDIT") ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  now = START;
  journal.rows = [];
  journal.seq = 0;
  journal.clock = () => now;
  journal.failUpdate = null;
});

describe("store credit refund of a return: happy path", () => {
  it("the return refunds 150.00, then the bonus of 7.50 is credited apart, each with its journal row", async () => {
    const { actions, refundReturn, gql, notify, bonusesCredited } = setup();
    const p = await actions.preview(refundAsk(), "sav");
    expect(p.methods).toEqual([
      { label: "Remboursement en avoir", amount: 150 },
      { label: "Bonus avoir 5 %", amount: 7.5 },
    ]);
    expect(gql).not.toHaveBeenCalled();

    const done = await actions.execute(refundAsk(), "sav");
    expect(done.message).toBe("Avoir de 157.50 CHF créé pour le client : 150.00 CHF remboursés par le retour et 7.50 CHF de bonus.");
    expect(done.bonus).toMatchObject({ status: "DONE", amount: 7.5, currency: "CHF", error: null });
    expect(refundReturn).toHaveBeenCalledTimes(1);
    expect(refundReturn.mock.calls[0][0]).toMatchObject({ method: "store_credit", amount: 150 });
    expect(bonusesCredited()).toBe(1);
    expect(gql).toHaveBeenCalledWith(expect.stringContaining("storeCreditAccountCredit"), { id: "gid://shopify/Customer/77", creditInput: { creditAmount: { amount: "7.50", currencyCode: "CHF" } } }, { estimatedQueryCost: 10, maxAttempts: 1 });
    // The bonus is asked only once the refund row says DONE.
    expect(refundRow()).toMatchObject({ status: "DONE", amount: new Prisma.Decimal("150.00") });
    expect(refundRow()!.updatedAt.getTime()).toBeLessThan(bonusRow()!.createdAt.getTime());
    expect(bonusRow()).toMatchObject({ status: "DONE", mode: "RETURN_CREDIT_BONUS", action: "RETURN_REFUND", result: { returnId: "r1", attempts: 1, transactionId: "gid://shopify/StoreCreditAccountCreditTransaction/2" } });
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it("the journal shows the refund with the bonus it owes, and the bonus apart", async () => {
    const { actions } = setup();
    await actions.execute(refundAsk(), "sav");
    const { listSavActions } = await import("./actions");
    const rows = await listSavActions(["#8101"]);
    expect(rows.find((r) => r.mode === "RETURN_STORE_CREDIT")).toMatchObject({ amount: 150, returnId: "r1", bonusDue: 7.5, status: "DONE" });
    expect(rows.find((r) => r.mode === "RETURN_CREDIT_BONUS")).toMatchObject({ amount: 7.5, returnId: "r1", bonusDue: null, status: "DONE" });
  });
  it("the refund through the return fails: no bonus is asked", async () => {
    const { actions, refundReturn, gql } = setup();
    refundReturn.mockRejectedValueOnce(Object.assign(new Error("Shopify : Total cannot exceed maximum refundable amount when refunding store credit"), { status: 502 }));
    await expect(actions.execute(refundAsk(), "sav")).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/n'a pas été remboursé/) });
    expect(gql).not.toHaveBeenCalled();
    expect(bonusRow()).toBeNull();
    expect(refundRow()).toMatchObject({ status: "FAILED" });
  });
});

describe("the bonus fails after the refund went through", () => {
  it("the shop says no: the screen says the refund is done and the bonus is not; the retry credits it once", async () => {
    const { actions, shop, refundReturn, notify, bonusesCredited } = setup();
    shop.plan = ["refuse"];
    const done = await actions.execute(refundAsk(), "sav");
    expect(done.message).toBe("Remboursement en avoir de 150.00 CHF fait. Le bonus de 7.50 CHF n'a pas été crédité : La boutique a refusé le bonus : Store credit limit exceeded");
    expect(done.bonus).toMatchObject({ status: "FAILED", amount: 7.5, error: "La boutique a refusé le bonus : Store credit limit exceeded" });
    expect(done.action).toMatchObject({ status: "DONE", mode: "RETURN_STORE_CREDIT" });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "SAV #8101 : 150.00 CHF, bonus pas crédité" }));
    expect(bonusRow()).toMatchObject({ status: "FAILED", result: { refused: true } });
    expect(bonusesCredited()).toBe(0);

    // A clear « no »: nothing was credited, the retry credits at once, without looking first.
    const retried = await actions.retryReturnBonus(retryAsk, "sav");
    expect(retried).toMatchObject({ message: "Bonus de 7.50 CHF crédité sur le compte d'avoir du client.", bonus: { status: "DONE" }, repeated: false });
    expect(shop.lookups).toBe(0);
    expect(bonusesCredited()).toBe(1);
    expect(bonusRow()).toMatchObject({ status: "DONE", result: { attempts: 2 } });

    // Again: already credited, the shop is not asked.
    const again = await actions.retryReturnBonus(retryAsk, "sav");
    expect(again).toMatchObject({ message: "Le bonus de 7.50 CHF est déjà crédité sur le compte d'avoir du client.", bonus: { status: "DONE" }, repeated: true });
    expect(shop.creditCalls).toBe(2);
    expect(bonusesCredited()).toBe(1);
    expect(refundReturn).toHaveBeenCalledTimes(1);
  });
  it("throttled or stopped before sending counts as a clear no", async () => {
    for (const step of ["throttled", "readonly"] as const) {
      journal.rows = [];
      const { actions, shop, bonusesCredited } = setup();
      shop.plan = [step];
      expect((await actions.execute(refundAsk(`op-key-${step}`), "sav")).bonus).toMatchObject({ status: "FAILED" });
      expect(bonusRow()).toMatchObject({ status: "FAILED", result: { refused: true } });
      expect((await actions.retryReturnBonus(retryAsk, "sav")).bonus.status).toBe("DONE");
      expect(shop.lookups).toBe(0);
      expect(bonusesCredited()).toBe(1);
    }
  });
  it("no clear answer, and the shop had credited it: the retry looks first and does not credit again", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.plan = ["lost"];
    const done = await actions.execute(refundAsk(), "sav");
    expect(done.bonus).toMatchObject({ status: "FAILED", error: expect.stringMatching(/Pas de réponse claire de Shopify pour le bonus/) });
    expect(bonusRow()).toMatchObject({ status: "FAILED", result: { refused: false } });
    expect(bonusesCredited()).toBe(1);

    // Right away: the call may still be running at the shop. Nothing is looked at or credited.
    await expect(actions.retryReturnBonus(retryAsk, "sav")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/réessayer dans deux minutes/) });
    expect(shop.lookups).toBe(0);

    later(3);
    const retried = await actions.retryReturnBonus(retryAsk, "sav");
    expect(retried.bonus).toMatchObject({ status: "DONE" });
    expect(shop.lookups).toBe(1);
    expect(shop.creditCalls).toBe(1);
    expect(bonusesCredited()).toBe(1);
    expect(bonusRow()).toMatchObject({ status: "DONE", result: { found: true, transactionId: "gid://shopify/StoreCreditAccountCreditTransaction/2" } });
  });
  it("no clear answer, and nothing reached the shop: the retry looks, finds nothing, credits once", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.plan = ["unreached"];
    expect((await actions.execute(refundAsk(), "sav")).bonus).toMatchObject({ status: "FAILED" });
    later(3);
    // The refund through the return (150.00, an order refund) is on the account too: it is not the bonus.
    expect(shop.movements).toEqual([expect.objectContaining({ event: "ORDER_REFUND", amount: { amount: "150.00", currencyCode: "CHF" } })]);
    expect((await actions.retryReturnBonus(retryAsk, "sav")).bonus).toMatchObject({ status: "DONE" });
    expect(shop.lookups).toBe(1);
    expect(shop.creditCalls).toBe(2);
    expect(bonusesCredited()).toBe(1);
  });
  it("a credit of the same amount from before the first attempt is not taken for the bonus", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.movements.push({ id: "gid://shopify/StoreCreditAccountCreditTransaction/99", amount: { amount: "7.50", currencyCode: "CHF" }, createdAt: "2026-12-01T10:00:00Z", event: "ADJUSTMENT" });
    shop.plan = ["unreached"];
    await actions.execute(refundAsk(), "sav");
    later(3);
    expect((await actions.retryReturnBonus(retryAsk, "sav")).bonus).toMatchObject({ status: "DONE" });
    expect(shop.creditCalls).toBe(2);
    expect(bonusesCredited()).toBe(2); // the old one and this bonus
  });
  it("the account cannot be read: nothing is credited, the retry stays possible", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.plan = ["unreached"];
    await actions.execute(refundAsk(), "sav");
    later(3);
    shop.lookupFails = true;
    const retried = await actions.retryReturnBonus(retryAsk, "sav");
    expect(retried.bonus).toMatchObject({ status: "FAILED", error: expect.stringMatching(/Impossible de vérifier dans Shopify si le bonus est déjà crédité/) });
    expect(shop.creditCalls).toBe(1);
    expect(bonusRow()).toMatchObject({ status: "FAILED", result: { refused: false } });
    shop.lookupFails = false;
    expect((await actions.retryReturnBonus(retryAsk, "sav")).bonus.status).toBe("DONE");
    expect(bonusesCredited()).toBe(1);
  });
  it("an attempt cut short (journal lost after the shop answered) stays « in progress », then is found, not credited again", async () => {
    const { actions, shop, bonusesCredited } = setup();
    journal.failUpdate = (data) => data.status === "DONE" && data.result?.transactionId !== undefined;
    const done = await actions.execute(refundAsk(), "sav");
    expect(done.bonus).toMatchObject({ status: "DONE", action: null });
    expect(bonusRow()).toMatchObject({ status: "PENDING" });
    expect(bonusesCredited()).toBe(1);
    later(5);
    await expect(actions.retryReturnBonus(retryAsk, "sav")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/déjà en cours/) });
    later(6);
    // Meanwhile another action on the order closed the row as interrupted: still looked at before any credit.
    await prismaMock.savAction.updateMany({ where: { shopifyOrderId: "8101", status: "PENDING", updatedAt: { lt: new Date(now.getTime() - 10 * 60_000) } }, data: { status: "FAILED", error: "Interrompue avant la réponse de la boutique : vérifier la commande dans Shopify." } });
    expect(bonusRow()).toMatchObject({ status: "FAILED" });
    expect((await actions.retryReturnBonus(retryAsk, "sav")).bonus).toMatchObject({ status: "DONE" });
    expect(shop.lookups).toBe(1);
    expect(shop.creditCalls).toBe(1);
    expect(bonusesCredited()).toBe(1);
  });
});

describe("double clicks", () => {
  it("two confirmations with the same key: one refund, one bonus", async () => {
    const { actions, refundReturn, bonusesCredited } = setup();
    const results = await Promise.allSettled([actions.execute(refundAsk(), "sav"), actions.execute(refundAsk(), "sav")]);
    const done = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof actions.execute>>> => r.status === "fulfilled" && !r.value.repeated);
    expect(done).toHaveLength(1);
    for (const r of results) if (r !== done[0]) expect(r.status === "rejected" ? (r.reason as { status?: number }).status : (r as PromiseFulfilledResult<{ repeated: boolean }>).value.repeated).toBe(r.status === "rejected" ? 409 : true);
    expect(refundReturn).toHaveBeenCalledTimes(1);
    expect(bonusesCredited()).toBe(1);
  });
  it("a second confirmation from a fresh window (new key) is refused: the return is already refunded", async () => {
    const { actions, refundReturn, bonusesCredited } = setup();
    await actions.execute(refundAsk(), "sav");
    await expect(actions.execute(refundAsk("op-key-credit-2"), "sav")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/déjà été remboursé depuis la fiche/) });
    expect(refundReturn).toHaveBeenCalledTimes(1);
    expect(bonusesCredited()).toBe(1);
  });
  it("two « Réessayer le bonus » at once: one credit", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.plan = ["refuse"];
    await actions.execute(refundAsk(), "sav");
    const results = await Promise.allSettled([actions.retryReturnBonus(retryAsk, "sav"), actions.retryReturnBonus(retryAsk, "admin")]);
    expect(results.filter((r) => r.status === "fulfilled" && !r.value.repeated && r.value.bonus.status === "DONE")).toHaveLength(1);
    const other = results.find((r) => !(r.status === "fulfilled" && !r.value.repeated));
    expect(other?.status === "rejected" ? (other.reason as { status?: number }).status : other?.status === "fulfilled" && other.value.repeated).toBe(other?.status === "rejected" ? 409 : true);
    expect(shop.creditCalls).toBe(2);
    expect(bonusesCredited()).toBe(1);
  });
});

describe("switched off, or not allowed", () => {
  it("SAV_ACTIONS_ENABLED off: no refund, no bonus, no retry; nothing written, the shop is not called", async () => {
    const { actions, refundReturn, gql } = setup({ enabled: false });
    await expect(actions.execute(refundAsk(), "sav")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(new RegExp(`^${SAV_ACTIONS_OFF}`)) });
    await expect(actions.retryReturnBonus(retryAsk, "sav")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(new RegExp(`^${SAV_ACTIONS_OFF}`)) });
    expect(refundReturn).not.toHaveBeenCalled();
    expect(gql).not.toHaveBeenCalled();
    expect(journal.rows).toHaveLength(0);
    expect(prismaMock.savAction.findMany).not.toHaveBeenCalled();
  });
  it("switched off after a bonus failed: the retry refuses, the bonus stays to do", async () => {
    const { actions, shop, enabled, bonusesCredited } = setup();
    shop.plan = ["refuse"];
    await actions.execute(refundAsk(), "sav");
    enabled.value = false;
    await expect(actions.retryReturnBonus(retryAsk, "sav")).rejects.toMatchObject({ status: 403 });
    expect(shop.creditCalls).toBe(1);
    expect(bonusRow()).toMatchObject({ status: "FAILED" });
    expect(bonusesCredited()).toBe(0);
  });
  it("only the SAV and Théo retry; a return not refunded in store credit from the file has no bonus to credit", async () => {
    const { actions, gql } = setup();
    await expect(actions.retryReturnBonus(retryAsk, "logistics")).rejects.toMatchObject({ status: 403 });
    await expect(actions.retryReturnBonus(retryAsk, "sav")).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/Pas de bonus à créditer/) });
    await expect(actions.retryReturnBonus({ orderName: "#8101", returnId: "" }, "sav")).rejects.toMatchObject({ status: 400 });
    expect(gql).not.toHaveBeenCalled();
  });
  it("a card refund has no bonus: nothing is credited apart", async () => {
    const { actions, gql, refundReturn } = setup();
    const done = await actions.execute({ ...refundAsk(), method: "CARD", expectedAmount: 142.5 }, "sav");
    expect(done.bonus).toBeNull();
    expect(refundReturn.mock.calls[0][0]).toMatchObject({ method: "original", amount: 142.5 });
    expect(gql).not.toHaveBeenCalled();
    expect(bonusRow()).toBeNull();
  });
});

describe("review of PR #730", () => {
  it("lost answer then a second click with the same key: the bonus state comes back, the total is not announced", async () => {
    const { actions, shop, refundReturn, bonusesCredited } = setup();
    shop.plan = ["refuse"];
    await actions.execute(refundAsk(), "sav"); // the answer never reached the screen
    const again = await actions.execute(refundAsk(), "sav");
    expect(again.repeated).toBe(true);
    expect(again.bonus).toMatchObject({ status: "FAILED", amount: 7.5, returnId: "r1", error: "La boutique a refusé le bonus : Store credit limit exceeded" });
    expect(again.message).toBe("Remboursement en avoir de 150.00 CHF déjà fait. Le bonus de 7.50 CHF n'est pas crédité : La boutique a refusé le bonus : Store credit limit exceeded");
    expect(again.message).not.toMatch(/157\.50/);
    expect(refundReturn).toHaveBeenCalledTimes(1);
    expect(shop.creditCalls).toBe(1);
    expect(bonusesCredited()).toBe(0);

    // Once the bonus is credited, the same click says so, with the total.
    await actions.retryReturnBonus(retryAsk, "sav");
    const third = await actions.execute(refundAsk(), "sav");
    expect(third.bonus).toMatchObject({ status: "DONE" });
    expect(third.message).toMatch(/157\.50 CHF/);
  });
  it("same key again while the bonus row is missing (cut before it was written): not credited, retry offered", async () => {
    const { actions } = setup();
    await actions.execute(refundAsk(), "sav");
    journal.rows = journal.rows.filter((r) => r.mode !== "RETURN_CREDIT_BONUS");
    const again = await actions.execute(refundAsk(), "sav");
    expect(again.bonus).toMatchObject({ status: "FAILED", action: null, error: expect.stringMatching(/Réessayer le bonus/) });
  });
  it("a card refund asked again has no bonus state", async () => {
    const { actions } = setup();
    const ask = { ...refundAsk(), method: "CARD" as const, expectedAmount: 142.5 };
    await actions.execute(ask, "sav");
    const again = await actions.execute(ask, "sav");
    expect(again).toMatchObject({ repeated: true, bonus: null, message: "Cette action a déjà été faite." });
  });

  it("the bonus of a 2nd return at the same price, already recorded, is not taken for this bonus", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.plan = ["unreached"];
    await actions.execute(refundAsk(), "sav");
    later(1);
    // Another return of the same customer, same price: its bonus is credited and recorded on its own row.
    const other = { id: `gid://shopify/StoreCreditAccountCreditTransaction/${shop.movements.length + 1}`, amount: { amount: "7.50", currencyCode: "CHF" }, createdAt: now.toISOString(), event: "ADJUSTMENT" };
    shop.movements.push(other);
    journal.rows.push({ id: "other", opKey: returnBonusKey("r2"), mode: "RETURN_CREDIT_BONUS", action: "RETURN_REFUND", status: "DONE", orderName: "#8102", result: { returnId: "r2", customerId: "gid://shopify/Customer/77", transactionId: other.id }, createdAt: now, updatedAt: now });
    later(3);
    const retried = await actions.retryReturnBonus(retryAsk, "sav");
    expect(retried.bonus).toMatchObject({ status: "DONE" });
    expect(shop.lookups).toBe(1);
    expect(shop.creditCalls).toBe(2);
    expect(bonusesCredited()).toBe(2);
    expect(bonusRow()!.result.found).toBeUndefined();
    expect(bonusRow()!.result.transactionId).not.toBe(other.id);
  });
  it("a credit of the same amount between the row creation and the first unclear attempt is not taken for the bonus", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.plan = ["refuse", "unreached"];
    await actions.execute(refundAsk(), "sav"); // clear no: nothing credited
    later(60);
    shop.movements.push({ id: "gid://shopify/StoreCreditAccountCreditTransaction/50", amount: { amount: "7.50", currencyCode: "CHF" }, createdAt: now.toISOString(), event: "ADJUSTMENT" });
    later(60);
    expect((await actions.retryReturnBonus(retryAsk, "sav")).bonus.status).toBe("FAILED"); // unclear
    expect(Date.parse(bonusRow()!.result.firstUnclearAt)).toBeGreaterThanOrEqual(now.getTime());
    later(3);
    const retried = await actions.retryReturnBonus(retryAsk, "sav");
    expect(retried.bonus).toMatchObject({ status: "DONE" });
    expect(shop.lookups).toBe(1);
    expect(shop.creditCalls).toBe(3);
    expect(bonusesCredited()).toBe(2); // the unrelated credit and this bonus
  });
  it("the first unclear attempt stays the start of the lookup after a second unclear one", async () => {
    const { actions, shop } = setup();
    shop.plan = ["unreached", "unreached"];
    await actions.execute(refundAsk(), "sav");
    const first = bonusRow()!.result.firstUnclearAt;
    expect(first).toBe(START.toISOString());
    later(3);
    await actions.retryReturnBonus(retryAsk, "sav");
    expect(shop.creditCalls).toBe(2);
    expect(bonusRow()!.result.firstUnclearAt).toBe(first);
  });

  it("execute refuses an operation key of a bonus row: nothing written, the shop is not called", async () => {
    const { actions, refundReturn, gql } = setup();
    for (const opKey of [returnBonusKey("r1"), "RETURN-BONUS-r1"]) {
      await expect(actions.execute(refundAsk(opKey), "sav")).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Clé d'opération invalide/) });
    }
    expect(journal.rows).toHaveLength(0);
    expect(refundReturn).not.toHaveBeenCalled();
    expect(gql).not.toHaveBeenCalled();
  });
  it("a row under the bonus key that is not a bonus row is never taken for the bonus nor overwritten", async () => {
    const { actions, shop, bonusesCredited } = setup();
    const at = new Date(START.getTime() - 60_000);
    journal.rows.push({ id: "forged", opKey: returnBonusKey("r1"), mode: "GESTURE", action: "GESTURE", status: "DONE", orderName: "#8101", shopifyOrderId: "8101", result: null, createdAt: at, updatedAt: at });
    const done = await actions.execute(refundAsk(), "sav");
    expect(done.bonus).toMatchObject({ status: "FAILED", error: expect.stringMatching(/occupé par une autre action/) });
    expect(done.message).not.toMatch(/157\.50/);
    await expect(actions.retryReturnBonus(retryAsk, "sav")).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/occupé par une autre action/) });
    const again = await actions.execute(refundAsk(), "sav");
    expect(again.bonus).toMatchObject({ status: "FAILED", action: null });
    expect(journal.rows.find((r) => r.id === "forged")).toMatchObject({ mode: "GESTURE", status: "DONE", result: null });
    expect(shop.creditCalls).toBe(0);
    expect(bonusesCredited()).toBe(0);
  });

  it("missing store credit scope (GraphQL ACCESS_DENIED): refund done, bonus refused with a clear message; retry credits once the scope is added", async () => {
    const { actions, shop, bonusesCredited } = setup();
    shop.plan = ["denied"];
    const done = await actions.execute(refundAsk(), "sav");
    expect(done.action).toMatchObject({ status: "DONE", mode: "RETURN_STORE_CREDIT" });
    expect(done.bonus).toMatchObject({ status: "FAILED", error: BONUS_SCOPE_MISSING });
    expect(done.message).toBe(`Remboursement en avoir de 150.00 CHF fait. Le bonus de 7.50 CHF n'a pas été crédité : ${BONUS_SCOPE_MISSING}`);
    expect(done.message).not.toMatch(/157\.50/);
    expect(BONUS_SCOPE_MISSING).toMatch(/droit Shopify manquant/);
    expect(bonusRow()).toMatchObject({ status: "FAILED", result: { refused: true } });
    // Scope added: the retry credits at once (nothing was credited, no lookup needed).
    const retried = await actions.retryReturnBonus(retryAsk, "sav");
    expect(retried.bonus.status).toBe("DONE");
    expect(shop.lookups).toBe(0);
    expect(bonusesCredited()).toBe(1);
  });
  it("missing scope as an HTTP 403: same clear message", async () => {
    const { actions, shop } = setup();
    shop.plan = ["denied403"];
    expect((await actions.execute(refundAsk(), "sav")).bonus).toMatchObject({ status: "FAILED", error: BONUS_SCOPE_MISSING });
  });
  it("missing read scope at the lookup: nothing credited, clear message", async () => {
    const { actions, shop } = setup();
    shop.plan = ["unreached"];
    await actions.execute(refundAsk(), "sav");
    later(3);
    shop.lookupDenied = true;
    const retried = await actions.retryReturnBonus(retryAsk, "sav");
    expect(retried.bonus).toMatchObject({ status: "FAILED", error: expect.stringMatching(/droit Shopify manquant \(read_store_credit_account_transactions\)/) });
    expect(shop.creditCalls).toBe(1);
  });
});
