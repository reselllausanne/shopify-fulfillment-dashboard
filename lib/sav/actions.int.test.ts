/**
 * SAV actions against a real Postgres (journal, one-at-a-time lock, agreements) with a fake shop.
 * Needs a throw-away database that has the SavRequest / SavAction tables:
 *   SAV_TEST_DATABASE_URL=postgresql://… npx vitest run lib/sav/actions.int.test.ts
 * Skipped when the variable is not set. Never point it at a database that matters.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OrderFile } from "./orderFile";
import { assessOrder, type SavLine, type SavOrder } from "./rules";

const URL = process.env.SAV_TEST_DATABASE_URL ?? "";
const NOW = new Date("2026-12-08T10:00:00Z");

type Call = { name: string; variables: Record<string, any> };

const line = (over: Partial<SavLine> = {}): SavLine => ({
  id: "L1",
  title: "Nike Dunk Low Panda",
  size: "42",
  quantity: 1,
  unitPrice: 150,
  stage: "NOT_BOUGHT",
  shippedAt: null,
  deliveredAt: null,
  trackingNumber: null,
  trackingUrl: null,
  etaEnd: null,
  returnStatus: null,
  ...over,
});

function fileOf(name: string, lines: SavLine[], over: Partial<SavOrder> = {}): OrderFile {
  const order: SavOrder = {
    name,
    createdAt: "2026-12-07T10:00:00Z",
    currency: "CHF",
    totalPaid: lines.reduce((a, l) => a + l.unitPrice * l.quantity, 0) + 8,
    totalRefunded: 0,
    shippingPaid: 8,
    express: false,
    cancelledAt: null,
    financialStatus: "PAID",
    lines,
    ...over,
  };
  return {
    order,
    shopifyOrderId: name.replace(/\D/g, "") || "1",
    adminUrl: null,
    customer: { id: "gid://shopify/Customer/77", firstName: "Ana", lastName: "Muster", email: null },
    language: "fr",
    shippingAddress: "Ana Muster, Rue du Lac 1, 1000 Lausanne, CH",
    address: { firstName: "Ana", lastName: "Muster", company: "", address1: "Rue du Lac 1", address2: "", zip: "1000", city: "Lausanne", countryCode: "CH", phone: "" },
    shippingTitle: "Standard",
    fulfillmentStatus: "UNFULFILLED",
    services: [],
    refunds: [],
    returns: [],
    assessment: assessOrder(order, { now: NOW }),
  };
}

describe.skipIf(!URL)("SAV actions (journal and shop calls)", () => {
  let mod: typeof import("./actions");
  let prisma: typeof import("@/app/lib/prisma").prisma;
  const names: string[] = [];
  const newName = () => {
    const n = `#T${Math.floor(100000 + Math.random() * 899999)}`;
    names.push(n);
    return n;
  };

  /** A shop that computes suggestions from the file and records every change asked. */
  function setup(file: OrderFile, opts: { enabled?: boolean; userError?: () => string | null; slow?: boolean } = {}) {
    const calls: Call[] = [];
    const notes: string[] = [];
    const total = file.order.totalPaid;
    const gql = async (query: string, variables: Record<string, any>) => {
      const tx = (amount: number) => [{ gateway: "shopify_payments", formattedGateway: "Visa", amountSet: { shopMoney: { amount: String(amount) } }, maximumRefundableSet: { shopMoney: { amount: String(total) } }, parentTransaction: { id: "gid://shopify/OrderTransaction/9" } }];
      if (query.includes("SavRefundPreview")) {
        const amount = variables.full ? total : variables.shipping ? file.order.shippingPaid : (variables.lines ?? []).reduce((a: number, l: any) => a + (file.order.lines.find((x) => l.lineItemId.endsWith(`/${x.id}`))?.unitPrice ?? 0) * l.quantity, 0);
        return { data: { order: { suggestedRefund: { amountSet: { shopMoney: { amount: String(amount), currencyCode: "CHF" } }, maximumRefundableSet: { shopMoney: { amount: String(total) } }, suggestedTransactions: tx(amount) } } } } as any;
      }
      if (opts.slow) await new Promise((r) => setTimeout(r, 60));
      const err = opts.userError?.() ?? null;
      if (query.includes("SavRefundCreate")) {
        calls.push({ name: "refundCreate", variables });
        return { data: { refundCreate: err ? { refund: null, userErrors: [{ message: err }] } : { refund: { id: "gid://shopify/Refund/1", totalRefundedSet: { shopMoney: { amount: "1" } } }, userErrors: [] } } } as any;
      }
      if (query.includes("SavOrderCancel")) {
        calls.push({ name: "orderCancel", variables });
        return { data: { orderCancel: { job: err ? null : { id: "gid://shopify/Job/1" }, orderCancelUserErrors: err ? [{ message: err }] : [] } } } as any;
      }
      if (query.includes("SavOrderAddress")) {
        calls.push({ name: "orderUpdate", variables });
        return { data: { orderUpdate: { order: { id: "x" }, userErrors: err ? [{ message: err }] : [] } } } as any;
      }
      throw new Error("unexpected query");
    };
    const actions = mod.createSavActions({
      gql,
      loadFile: async (n) => (n === file.order.name ? file : null),
      notify: async (m) => void notes.push(`${m.title} | ${m.message}`),
      enabled: () => opts.enabled !== false,
      now: () => new Date(),
      refundReturn: async () => {
        throw new Error("no return refund in these tests");
      },
      refuseReturn: async () => {
        throw new Error("no return refusal in these tests");
      },
      completeReturnFile: async () => true,
    });
    return { actions, calls, notes };
  }
  const key = () => `t-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    process.env.DIRECT_URL = URL;
    mod = await import("./actions");
    prisma = (await import("@/app/lib/prisma")).prisma;
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.savAction.deleteMany({ where: { orderName: { in: names } } });
    await prisma.savRequest.deleteMany({ where: { orderName: { in: names } } });
    await prisma.$disconnect();
  });

  it("switched off: the preview answers, nothing is done and nothing is written", async () => {
    const name = newName();
    const { actions, calls } = setup(fileOf(name, [line()]), { enabled: false });
    const preview = await actions.preview({ orderName: name, kind: "CANCEL", lineId: "L1" }, "sav");
    expect(preview.enabled).toBe(false);
    expect(preview.mode).toBe("CANCEL_ORDER");
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key() }, "sav")).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(0);
    expect(await prisma.savAction.count({ where: { orderName: name } })).toBe(0);
  });

  it("the only article, nothing bought: the whole order is cancelled once, a second click repeats nothing", async () => {
    const name = newName();
    const { actions, calls, notes } = setup(fileOf(name, [line()]));
    const opKey = key();
    const first = await actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey, note: "client a changé d'avis" }, "sav");
    expect(first.repeated).toBe(false);
    expect(first.action).toMatchObject({ status: "DONE", mode: "CANCEL_ORDER", amount: 158, by: "sav" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "orderCancel", variables: { reason: "CUSTOMER", notify: true } });
    const again = await actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey }, "sav");
    expect(again.repeated).toBe(true);
    expect(calls).toHaveLength(1);
    // A fresh click while the shop still shows the line (cancellation runs in the background) is refused too.
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key() }, "admin")).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(1);
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toMatch(/Ana|Muster|Lausanne/);
  });

  it("one article among several: only that line is removed and refunded, with the anti-duplicate key", async () => {
    const name = newName();
    const { actions, calls } = setup(fileOf(name, [line(), line({ id: "L2", unitPrice: 90 })]));
    const opKey = key();
    const done = await actions.execute({ orderName: name, kind: "CANCEL", lineId: "L2", opKey, notifyCustomer: false }, "sav");
    expect(done.action).toMatchObject({ mode: "CANCEL_LINE", amount: 90 });
    const v = calls[0].variables;
    expect(v.key).toBe(opKey);
    expect(v.input.notify).toBe(false);
    expect(v.input.refundLineItems).toEqual([{ lineItemId: "gid://shopify/LineItem/L2", quantity: 1, restockType: "CANCEL" }]);
    expect(v.input.transactions).toEqual([{ orderId: expect.stringContaining("gid://shopify/Order/"), parentId: "gid://shopify/OrderTransaction/9", gateway: "shopify_payments", kind: "REFUND", amount: "90.00" }]);
    expect(v.input.shipping).toBeUndefined();
  });

  it("a pair already bought needs the owner: refused, then allowed once by his agreement", async () => {
    const name = newName();
    const { actions, calls, notes } = setup(fileOf(name, [line({ stage: "BOUGHT" }), line({ id: "L2", stage: "BOUGHT" })]));
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key() }, "sav")).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(0);
    const request = await prisma.savRequest.create({ data: { orderName: name, lineId: "L1", action: "CANCEL", text: "accord ?", askedBy: "sav", status: "APPROVED", answeredBy: "admin", answeredAt: new Date() } });
    const done = await actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key() }, "sav");
    expect(done.action.status).toBe("DONE");
    expect((await prisma.savAction.findFirst({ where: { orderName: name, status: "DONE" } }))?.requestId).toBe(request.id);
    expect(notes[0]).toContain("reste chez nous");
    // The agreement is spent: it does not open the same action again.
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key() }, "sav")).rejects.toMatchObject({ status: 403 });
    // The other line was never agreed.
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L2", opKey: key() }, "sav")).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(1);
  });

  it("goodwill refunds stop at the ceiling, counted over the order", async () => {
    const name = newName();
    const { actions, calls } = setup(fileOf(name, [line()]));
    // 158 paid: ceiling is min(20, 15.80) = 15.80.
    await expect(actions.execute({ orderName: name, kind: "GESTURE", amount: 16, opKey: key() }, "sav")).rejects.toMatchObject({ status: 403 });
    const ok = await actions.execute({ orderName: name, kind: "GESTURE", amount: 10, opKey: key() }, "sav");
    expect(ok.action).toMatchObject({ mode: "GESTURE", amount: 10 });
    expect(calls[0].variables.input.transactions[0].amount).toBe("10.00");
    expect(calls[0].variables.input.refundLineItems).toBeUndefined();
    await expect(actions.execute({ orderName: name, kind: "GESTURE", amount: 10, opKey: key() }, "sav")).rejects.toMatchObject({ status: 403 });
    const owner = await actions.execute({ orderName: name, kind: "GESTURE", amount: 30, opKey: key() }, "admin");
    expect(owner.action.amount).toBe(30);
    await expect(actions.execute({ orderName: name, kind: "GESTURE", amount: 500, opKey: key() }, "admin")).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(2);
  });

  it("the amount shown is the amount done", async () => {
    const name = newName();
    const { actions, calls } = setup(fileOf(name, [line(), line({ id: "L2" })]));
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key(), expectedAmount: 120 }, "sav")).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(0);
    expect(await prisma.savAction.count({ where: { orderName: name } })).toBe(0);
  });

  it("a refusal by the shop is kept as not done, and the same click can be tried again", async () => {
    const name = newName();
    let refuse: string | null = "Refund amount exceeds";
    const { actions, calls } = setup(fileOf(name, [line(), line({ id: "L2" })]), { userError: () => refuse });
    const opKey = key();
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey }, "sav")).rejects.toMatchObject({ status: 422 });
    expect(await prisma.savAction.findUnique({ where: { opKey } })).toMatchObject({ status: "FAILED" });
    refuse = null;
    const retry = await actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey }, "sav");
    expect(retry.action.status).toBe("DONE");
    expect(calls.map((c) => c.variables.key)).toEqual([opKey, opKey]);
    expect(await prisma.savAction.count({ where: { orderName: name } })).toBe(1);
  });

  it("two people on the same line at once: one refund", async () => {
    const name = newName();
    const { actions, calls } = setup(fileOf(name, [line(), line({ id: "L2" })]), { slow: true });
    const results = await Promise.allSettled([1, 2].map(() => actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key() }, "sav")));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);
  });

  it("an address change keeps the address it replaced", async () => {
    const name = newName();
    const { actions, calls } = setup(fileOf(name, [line()]));
    const address = { firstName: "Ana", lastName: "Muster", address1: "Avenue de la Gare 5", zip: "1003", city: "Lausanne", countryCode: "CH" };
    await expect(actions.preview({ orderName: name, kind: "ADDRESS_CHANGE", address: { ...address, zip: "" } }, "sav")).rejects.toMatchObject({ status: 400 });
    const done = await actions.execute({ orderName: name, kind: "ADDRESS_CHANGE", address, opKey: key() }, "sav");
    expect(done.action).toMatchObject({ mode: "ADDRESS_CHANGE", amount: null, status: "DONE" });
    expect(done.action.previousAddress?.address1).toBe("Rue du Lac 1");
    expect(calls[0]).toMatchObject({ name: "orderUpdate", variables: { input: { shippingAddress: { address1: "Avenue de la Gare 5", zip: "1003", countryCode: "CH" } } } });
    expect((await mod.listSavActions([name]))[0].previousAddress?.city).toBe("Lausanne");
  });

  it("once everything has left, neither cancelling nor a new address goes through", async () => {
    const name = newName();
    const shipped = line({ stage: "SHIPPED", shippedAt: "2026-12-07T12:00:00Z", deliveredAt: "2026-12-10T12:00:00Z" });
    const { actions, calls } = setup(fileOf(name, [shipped]));
    await expect(actions.execute({ orderName: name, kind: "CANCEL", lineId: "L1", opKey: key() }, "admin")).rejects.toMatchObject({ status: 403 });
    await expect(actions.execute({ orderName: name, kind: "ADDRESS_CHANGE", address: { lastName: "Muster", address1: "x 1", zip: "1000", city: "Lausanne", countryCode: "CH" }, opKey: key() }, "sav")).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(0);
  });
});
