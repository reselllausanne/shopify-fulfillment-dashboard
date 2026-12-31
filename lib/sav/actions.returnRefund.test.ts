/**
 * The return refund of the SAV order file, and the preview → confirm contract of every button, without a database:
 * the journal is a mock, the shop and the return flow are fakes. Nothing here reaches a real shop or a real base.
 */
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// These cases are the ones the SAV used to ask Théo about: the gate is tested with the setting switched off
// (the default, SAV_DECIDES_ALONE unset, is tested in actionRules.test.ts).
beforeAll(() => {
  process.env.SAV_DECIDES_ALONE = "0";
});
afterAll(() => {
  delete process.env.SAV_DECIDES_ALONE;
});

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    savRequest: { findMany: vi.fn() },
    savAction: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  },
}));
vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));

import { returnFileKey } from "./actionRules";
import { SAV_ACTIONS_OFF, createSavActions } from "./actions";
import type { OrderFile } from "./orderFile";
import type { SavReturnFile } from "./returnFiles";
import { assessOrder, type SavLine, type SavOrder } from "./rules";

const NOW = new Date("2026-12-10T10:00:00Z");

const line = (over: Partial<SavLine> = {}): SavLine => ({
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
  ...over,
});

const returnFile = (over: Partial<SavReturnFile> = {}): SavReturnFile => ({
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
  ...over,
});

function fileOf(opts: { order?: Partial<SavOrder>; returns?: SavReturnFile[]; lines?: SavLine[] } = {}): OrderFile {
  const lines = opts.lines ?? [line()];
  const returns = opts.returns ?? [returnFile()];
  const order: SavOrder = {
    name: "#8101",
    createdAt: "2026-11-28T10:00:00Z",
    currency: "CHF",
    totalPaid: 158,
    totalRefunded: 0,
    shippingPaid: 8,
    express: false,
    cancelledAt: null,
    financialStatus: "PAID",
    lines,
    shippingCountry: "CH",
    ...opts.order,
  };
  return {
    order,
    shopifyOrderId: "8101",
    adminUrl: null,
    customer: { id: "gid://shopify/Customer/77", firstName: "Ana", lastName: "Muster", email: null },
    language: "fr",
    shippingAddress: "Ana Muster, Rue du Lac 1, 1000 Lausanne, CH",
    address: { firstName: "Ana", lastName: "Muster", company: "", address1: "Rue du Lac 1", address2: "", zip: "1000", city: "Lausanne", countryCode: order.shippingCountry ?? "CH", phone: "" },
    shippingTitle: "Standard",
    fulfillmentStatus: "FULFILLED",
    services: [],
    refunds: [],
    returns,
    // As lib/sav/orderFile.ts builds it: the order rules see the return files.
    assessment: assessOrder(order, { now: NOW, returns }),
  };
}

function setup(file: OrderFile, opts: { enabled?: boolean; refund?: () => Promise<{ ok: boolean; shopifyStatus?: string | null }>; returnMail?: { ready: () => boolean; send: (...a: any[]) => Promise<{ sent: boolean; reason?: string }> } } = {}) {
  const gqlCalls: string[] = [];
  const gqlVariables: Record<string, unknown>[] = [];
  const bonusCalls: Record<string, any>[] = [];
  const refundReturn = vi.fn(opts.refund ?? (async () => ({ ok: true, shopifyStatus: "CLOSED" })));
  const refuseReturn = vi.fn(async () => ({ ok: true }));
  const completeReturnFile = vi.fn(async () => true);
  const notify = vi.fn(async () => undefined);
  const actions = createSavActions({
    gql: async <T,>(query: string, variables: Record<string, unknown>) => {
      gqlCalls.push(query);
      gqlVariables.push(variables);
      if (query.includes("SavReturnBonusCredit")) {
        bonusCalls.push(variables);
        return { data: { storeCreditAccountCredit: { storeCreditAccountTransaction: { id: "gid://shopify/StoreCreditAccountCreditTransaction/5", account: { id: "gid://shopify/StoreCreditAccount/3" } }, userErrors: [] } } } as T;
      }
      if (query.includes("SavRefundPreview")) {
        // The shop's quote for the lines asked (150 for the pair), or the whole order.
        const amount = Array.isArray(variables.lines) ? "150" : "158";
        const tx = [{ gateway: "shopify_payments", formattedGateway: "Visa", amountSet: { shopMoney: { amount } }, maximumRefundableSet: { shopMoney: { amount: "158" } }, parentTransaction: { id: "gid://shopify/OrderTransaction/9" } }];
        return { data: { order: { suggestedRefund: { amountSet: { shopMoney: { amount, currencyCode: "CHF" } }, maximumRefundableSet: { shopMoney: { amount: "158" } }, suggestedTransactions: tx } } } as T };
      }
      if (query.includes("SavRefundCreate")) {
        return { data: { refundCreate: { refund: { id: "gid://shopify/Refund/77", totalRefundedSet: { shopMoney: { amount: "150" } } }, userErrors: [] } } } as T;
      }
      throw new Error(`no write expected here: ${query.slice(0, 40)}`);
    },
    loadFile: async (name) => (name === file.order.name ? file : null),
    notify,
    ...(opts.returnMail ? { returnMail: opts.returnMail } : {}),
    enabled: () => opts.enabled === true,
    now: () => NOW,
    refundReturn,
    refuseReturn,
    completeReturnFile,
  });
  return { actions, refundReturn, refuseReturn, completeReturnFile, notify, gqlCalls, gqlVariables, bonusCalls };
}

const journalRow = (data: Record<string, any>) => ({
  id: "a1",
  opKey: "op-key-0001",
  orderName: data.orderName,
  lineId: data.lineId ?? null,
  action: data.action,
  mode: data.mode,
  amount: data.amount ?? null,
  currency: data.currency ?? "CHF",
  note: data.note ?? null,
  status: data.status ?? "PENDING",
  error: data.error ?? null,
  by: data.by ?? "sav",
  createdAt: NOW,
  updatedAt: NOW,
  result: data.result ?? null,
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.savRequest.findMany.mockResolvedValue([]);
  prismaMock.savAction.findMany.mockResolvedValue([]);
  prismaMock.savAction.findUnique.mockResolvedValue(null);
  prismaMock.savAction.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.savAction.create.mockImplementation(async ({ data }: { data: Record<string, any> }) => journalRow(data));
  prismaMock.savAction.update.mockImplementation(async ({ data }: { data: Record<string, any> }) => journalRow({ orderName: "#8101", action: "RETURN_REFUND", mode: "RETURN_STORE_CREDIT", ...data }));
});

const ask = (over: Record<string, unknown> = {}) => ({ orderName: "#8101", kind: "RETURN_REFUND" as const, returnId: "r1", method: "CARD" as const, ...over });

describe("return refund: preview", () => {
  it("switched off: shows the articles, both choices and what the customer receives", async () => {
    const { actions, gqlCalls } = setup(fileOf());
    const p = await actions.preview(ask(), "sav");
    expect(p).toMatchObject({ kind: "RETURN_REFUND", mode: "RETURN_CARD", amount: 150, enabled: false, reversible: false, returnId: "r1", method: "CARD", authorization: { ok: true } });
    expect(p.items).toEqual([{ label: "Nike Dunk Low Panda (42)", quantity: 1, amount: 150 }]);
    expect(p.returnQuote).toMatchObject({ gross: 150, days: 4, withinWindow: true, eu: false, card: { amount: 150, fee: 0 }, storeCredit: { amount: 160, bonus: 10 } });
    expect(p.methods).toEqual([{ label: "Moyen de paiement d'origine (carte, TWINT)", amount: 150 }]);
    expect(p.summary.join(" ")).toMatch(/150\.00 CHF remboursés en entier sur le moyen de paiement d'origine, sans frais de retour/);
    expect(p.summary.join(" ")).toMatch(/avoir de 160\.00 CHF/);
    expect(p.customerNotice).toMatch(/e-mail de remboursement/);
    expect(gqlCalls).toHaveLength(0);
    const credit = await actions.preview(ask({ method: "STORE_CREDIT" }), "sav");
    expect(credit).toMatchObject({ mode: "RETURN_STORE_CREDIT", amount: 160 });
    // Shopify refunds at most what was paid: the preview shows the two movements.
    expect(credit.methods).toEqual([
      { label: "Remboursement en avoir", amount: 150 },
      { label: "Bonus avoir", amount: 10 },
    ]);
    expect(credit.summary.join(" ")).toMatch(/le retour rembourse 150\.00 CHF en avoir .*puis le bonus de 10\.00 CHF est crédité à part/);
    expect(credit.customerNotice).toMatch(/e-mail de remboursement pour 150\.00 CHF\. Le bonus de 10\.00 CHF est crédité sans e-mail/);
    expect(gqlCalls).toHaveLength(0);
  });
  it("an EU customer gets the card refund in full", async () => {
    const { actions } = setup(fileOf({ order: { shippingCountry: "FR" } }));
    const p = await actions.preview(ask(), "sav");
    expect(p.amount).toBe(150);
    expect(p.summary.join(" ")).toMatch(/UE \(FR\).*sans frais/);
  });
  describe("an EU withdrawal: what becomes of the delivery cost", () => {
    const eu = { shippingCountry: "FR" };
    const samba = line({ id: "222", title: "adidas Samba OG", size: "40", unitPrice: 110, sku: "B75806-40" });
    const sambaItem = { title: "adidas Samba OG", size: "40", sku: "B75806-40", quantity: 1, unitPrice: 110, lineId: "222", priceFromOrder: true };
    /** The lines of the preview about the delivery cost, and what would be refunded. */
    const delivery = async (file: OrderFile, over: Record<string, unknown> = {}) => {
      const p = await setup(file).actions.preview(ask(over), "sav");
      return { lines: p.summary.filter((l) => /rétractation UE/.test(l)), amount: p.amount, ok: p.authorization.ok };
    };

    it("the whole order comes back: the standard delivery cost is to refund too, the return refund itself does not move", async () => {
      // The order rules offer the delivery button in this case (lib/sav/rules.ts): the line sends to it.
      const whole = await delivery(fileOf({ order: eu }));
      expect(whole.lines).toEqual([expect.stringMatching(/toute la commande revient, les frais de livraison standard sont aussi à rembourser \(8\.00 CHF de livraison payés\), avec le bouton « Rembourser la livraison »\.$/)]);
      expect(whole).toMatchObject({ amount: 150, ok: true });
      // Express paid: only the standard part is owed and the button would refund it all, so the admin it is.
      const express = await delivery(fileOf({ order: { ...eu, express: true } }));
      expect(express.lines).toEqual([expect.stringMatching(/toute la commande revient.*\(8\.00 CHF de livraison express payés : seul le coût d'une livraison standard est dû\), dans l'admin Shopify, pour la part standard seulement \(le bouton « Rembourser la livraison » rembourserait aussi le supplément express\)\.$/)]);
      expect(express.lines[0]).not.toMatch(/avec le bouton/);
      // Store credit chosen: the delivery cost is owed all the same.
      expect((await delivery(fileOf({ order: eu }), { method: "STORE_CREDIT" })).lines).toHaveLength(1);
      // Two units of one line, both sent back; a line cancelled before shipping no longer counts.
      const two = returnFile({ items: [{ ...sambaItem, quantity: 2 }], lineIds: ["222"] });
      expect((await delivery(fileOf({ order: eu, lines: [line({ stage: "REMOVED" }), { ...samba, quantity: 2 }], returns: [two] }))).lines[0]).toMatch(/toute la commande revient/);
    });
    it("a partial return: the delivery cost stays with what the customer keeps", async () => {
      const kept = await delivery(fileOf({ order: eu, lines: [line(), samba] }));
      expect(kept.lines).toEqual([expect.stringMatching(/retour partiel : les frais de livraison restent acquis.*ne sont pas remboursés/)]);
      expect(kept.lines[0]).not.toMatch(/Rembourser la livraison/);
      // One unit of two, an article still to come, an article exchanged: partial each time.
      const one = returnFile({ items: [sambaItem], lineIds: ["222"] });
      expect((await delivery(fileOf({ order: eu, lines: [{ ...samba, quantity: 2 }], returns: [one] }))).lines[0]).toMatch(/retour partiel/);
      expect((await delivery(fileOf({ order: eu, lines: [line(), { ...samba, stage: "BOUGHT" }] }))).lines[0]).toMatch(/retour partiel/);
      const exchanged = { ...returnFile({ id: "r2", items: [sambaItem], lineIds: ["222"] }), exchange: { state: "REQUESTED", word: "échange demandé", sizes: ["41"], forced: false } } as SavReturnFile;
      expect((await delivery(fileOf({ order: eu, lines: [line(), samba], returns: [returnFile(), exchanged] }))).lines[0]).toMatch(/retour partiel/);
    });
    it("says so when it cannot tell: the rest in another return file, an article not found on the order", async () => {
      const other = returnFile({ id: "r2", name: "#8101-R2", localStatus: "pending_receipt", items: [sambaItem], lineIds: ["222"] });
      expect((await delivery(fileOf({ order: eu, lines: [line(), samba], returns: [returnFile(), other] }))).lines[0]).toMatch(/le reste de la commande est dans un autre dossier de retour\. Si toute la commande revient, les frais de livraison standard sont aussi à rembourser.*une seule fois\.$/);
      // A refused file brings nothing back: the customer keeps that article.
      expect((await delivery(fileOf({ order: eu, lines: [line(), samba], returns: [returnFile(), { ...other, localStatus: "rejected" }] }))).lines[0]).toMatch(/retour partiel/);
      const unknown = returnFile({ items: [{ title: "Nike Dunk Low Panda", size: "42", sku: "OLD-SKU", quantity: 1, unitPrice: 150, lineId: null, priceFromOrder: false }], lineIds: [] });
      expect((await delivery(fileOf({ order: eu, returns: [unknown] }))).lines[0]).toMatch(/la fiche ne peut pas dire si toute la commande revient \(les articles du retour ne sont pas tous retrouvés sur la commande\)\. Si c'est le cas, les frais de livraison standard sont aussi à rembourser/);
    });
    it("nothing to refund: free delivery, or the delivery already refunded from the sheet", async () => {
      expect((await delivery(fileOf({ order: { ...eu, shippingPaid: 0 } }))).lines).toEqual([expect.stringMatching(/la livraison était offerte.*aucun frais de livraison à rembourser/)]);
      prismaMock.savAction.findMany.mockResolvedValue([{ action: "REFUND_SHIPPING", lineId: null, amount: new Prisma.Decimal("8.00"), requestId: null, result: null }]);
      expect((await delivery(fileOf({ order: eu }))).lines).toEqual([expect.stringMatching(/ont déjà été remboursés depuis la fiche/)]);
      // Refunded in the shop's admin, not from the sheet: the shop says so, the line too.
      prismaMock.savAction.findMany.mockResolvedValue([]);
      expect((await delivery(fileOf({ order: { ...eu, shippingRefunded: 8 } }))).lines).toEqual([expect.stringMatching(/les frais de livraison ont déjà été remboursés\.$/)]);
    });
    it("the delivery button it sends to is really open on that order, and only there", async () => {
      const shipping = (file: OrderFile) => setup(file).actions.preview({ kind: "REFUND_SHIPPING", orderName: "#8101" }, "sav").then((p) => p.authorization);
      expect(await shipping(fileOf({ order: eu }))).toMatchObject({ ok: true });
      // A Swiss order, a partial return: the action does not apply, as before.
      expect(await shipping(fileOf())).toMatchObject({ ok: false });
      expect(await shipping(fileOf({ order: eu, lines: [line(), samba] }))).toMatchObject({ ok: false });
    });
    it("only a voluntary return delivered in the EU: nothing is said in Switzerland, on a defect, or on an undelivered parcel", async () => {
      expect((await delivery(fileOf())).lines).toEqual([]);
      expect((await delivery(fileOf({ order: { shippingCountry: "LI" } }))).lines).toEqual([]);
      expect((await delivery(fileOf({ order: eu, returns: [returnFile({ reasonCode: "DEFECTIVE_ITEM", reasonLabel: "Article reçu défectueux" })] }))).lines).toEqual([]);
      const undelivered = fileOf({ order: eu, returns: [returnFile({ undeliverable: true, reasonCode: "UNDELIVERABLE", reasonLabel: "Non réclamé", inspection: null })] });
      expect((await setup(undelivered).actions.preview(ask(), "sav")).summary.filter((l) => /rétractation UE/.test(l))).toEqual([]);
    });
  });
  it("a partial return refunds only the article sent back", async () => {
    const lines = [line(), line({ id: "222", title: "adidas Samba OG", size: "40", unitPrice: 110, sku: "B75806-40" })];
    const ret = returnFile({ items: [{ title: "adidas Samba OG", size: "40", sku: "B75806-40", quantity: 1, unitPrice: 110, lineId: "222", priceFromOrder: true }], lineIds: ["222"] });
    const { actions } = setup(fileOf({ lines, returns: [ret] }));
    const p = await actions.preview(ask(), "sav");
    expect(p).toMatchObject({ amount: 110, lineId: "222" });
  });
  it("says why it cannot be done yet, with the amounts", async () => {
    const catalogue = { title: "Nike Dunk Low Panda", size: "42", sku: "DD1391-100-42", quantity: 1, unitPrice: 150, lineId: null, priceFromOrder: false };
    const cases: [Partial<SavReturnFile>, RegExp, "AGREEMENT" | "AMOUNT" | undefined, number][] = [
      [{ localStatus: "pending_receipt" }, /pas encore reçu et contrôlé/, undefined, 150],
      [{ localStatus: "failed" }, /en erreur/, undefined, 150],
      [{ localStatus: "completed" }, /déjà remboursé/, undefined, 150],
      // Our fault: no return fee, Théo agrees.
      [{ reasonCode: "DEFECTIVE_ITEM", reasonLabel: "Article reçu défectueux" }, /pas un retour volontaire.*sans frais de retour.*Demander l'accord de Théo/, "AGREEMENT", 150],
      [{ inspection: { condition: "worn", restocked: false, note: "semelle sale" } }, /portée.*Montant à confirmer par Théo\. Demander l'accord de Théo/, "AMOUNT", 150],
      [{ createdAt: "2026-12-19T10:00:00Z", requestedAt: "2026-12-19T10:00:00Z", deliveredAt: "2026-12-04T09:00:00Z" }, /Retour demandé 15 jours après la livraison.*Demander l'accord de Théo/, "AGREEMENT", 150],
      [{ items: [catalogue], lineIds: [] }, /Article pas retrouvé sur la commande.*Demander l'accord de Théo/, "AMOUNT", 150],
      [{ deliveredAt: null }, /Date de livraison inconnue.*Demander l'accord de Théo/, "AGREEMENT", 150],
    ];
    for (const [over, reason, asked, amount] of cases) {
      const { actions } = setup(fileOf({ returns: [returnFile(over)] }));
      const p = await actions.preview(ask(), "sav");
      expect(p.authorization, JSON.stringify(over)).toEqual(asked ? { ok: false, reason: expect.stringMatching(reason), ask: asked } : { ok: false, reason: expect.stringMatching(reason) });
      expect(p.amount, JSON.stringify(over)).toBe(amount);
      expect(p.authorization.ok || p.authorization.reason, JSON.stringify(over)).not.toMatch(/Suivi des retours/);
    }
  });
  it("a defect: Théo refunds in full himself; his agreement on « Retour » opens it for the SAV, without fee", async () => {
    const defect = fileOf({ returns: [returnFile({ reasonCode: "DEFECTIVE_ITEM", reasonLabel: "Article reçu défectueux" })] });
    const theo = await setup(defect).actions.preview(ask(), "admin");
    expect(theo).toMatchObject({ amount: 150, authorization: { ok: true, requestId: null }, amountEditable: true });
    expect(theo.summary.join(" ")).toMatch(/remboursés en entier sur le moyen de paiement d'origine, sans frais de retour/);
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q7", action: "RETURN", lineId: "111", amount: null }]);
    const sav = await setup(defect).actions.preview(ask(), "sav");
    expect(sav).toMatchObject({ amount: 150, authorization: { ok: true, requestId: "Q7" }, amountEditable: false });
    expect((await setup(defect).actions.preview(ask({ method: "STORE_CREDIT" }), "sav")).amount).toBe(160);
  });
  it("above 1000 CHF refunded on the order, the SAV asks Théo; Théo does not", async () => {
    const dear = fileOf({ lines: [line({ unitPrice: 1200 })], returns: [returnFile({ items: [{ title: "Nike Dunk Low Panda", size: "42", sku: "DD1391-100-42", quantity: 1, unitPrice: 1200, lineId: "111", priceFromOrder: true }] })], order: { totalPaid: 1208 } });
    const p = await setup(dear).actions.preview(ask(), "sav");
    expect(p).toMatchObject({ amount: 1200, authorization: { ok: false, ask: "AGREEMENT", reason: expect.stringMatching(/Au-delà de 1000 CHF remboursés sur une commande, c'est Théo qui décide/) } });
    expect((await setup(dear).actions.preview(ask(), "admin")).authorization).toEqual({ ok: true, requestId: null });
    // Already refunded 900 on the order: a 150.00 refund passes the ceiling too.
    const some = fileOf({ order: { totalRefunded: 900 } });
    expect((await setup(some).actions.preview(ask(), "sav")).authorization).toMatchObject({ ok: false, ask: "AGREEMENT", reason: expect.stringMatching(/déjà remboursé sur cette commande : 900\.00 CHF/) });
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q8", action: "RETURN_REFUND", lineId: "111", amount: null }]);
    expect((await setup(some).actions.preview(ask(), "sav")).authorization).toEqual({ ok: true, requestId: "Q8" });
  });
  it("Théo types his own amount: it replaces the rule's, and the refund carries it", async () => {
    const { actions, refundReturn } = setup(fileOf({ returns: [returnFile({ inspection: { condition: "worn", restocked: false, note: "semelle sale" } })] }), { enabled: true });
    const p = await actions.preview(ask({ amount: 80 }), "admin");
    expect(p).toMatchObject({ amount: 80, methods: [{ amount: 80 }], authorization: { ok: true, requestId: null }, amountEditable: true });
    expect(p.summary.join(" ")).toMatch(/Montant de Théo : 80\.00 CHF \(la règle donne 150\.00 CHF\)/);
    // The SAV's amount is not hers to give: ignored.
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q9", action: "RETURN_REFUND", lineId: "111", amount: new Prisma.Decimal("100.00") }]);
    expect((await actions.preview(ask({ amount: 80 }), "sav")).amount).toBe(100);
    await actions.execute({ ...ask({ amount: 80 }), opKey: "op-key-0020", expectedAmount: 80 }, "admin");
    expect(refundReturn).toHaveBeenCalledWith(expect.objectContaining({ method: "original", amount: 80 }));
  });
  it("Théo may refund outside the window; his agreement opens it for the SAV", async () => {
    const late = returnFile({ createdAt: "2026-12-19T10:00:00Z", requestedAt: "2026-12-19T10:00:00Z" });
    expect((await setup(fileOf({ returns: [late] })).actions.preview(ask(), "admin")).authorization.ok).toBe(true);
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q1", action: "RETURN", lineId: "111", amount: null }]);
    expect((await setup(fileOf({ returns: [late] })).actions.preview(ask(), "sav")).authorization).toEqual({ ok: true, requestId: "Q1" });
  });
  it("counts the 14 days to the customer's request in Shopify, not to the day the file was opened", async () => {
    // Delivered on the 4th, asked on the 10th, accepted and filed on the 20th: day 6, in time.
    const { actions } = setup(fileOf({ returns: [returnFile({ requestedAt: "2026-12-10T09:00:00Z", createdAt: "2026-12-20T10:00:00Z" })] }));
    const p = await actions.preview(ask(), "sav");
    expect(p.authorization).toEqual({ ok: true, requestId: null });
    expect(p.returnQuote).toMatchObject({ days: 6, withinWindow: true });
    expect(p.summary.join(" ")).toMatch(/Livré le 04\.12\.2026, retour demandé le 10\.12\.2026 : 6 jours, dans le délai de 14 jours\./);
    expect(p.summary.join(" ")).not.toMatch(/date de demande inconnue/);
  });
  it("request date unknown: the file date is used, and the preview says so", async () => {
    const { actions } = setup(fileOf({ returns: [returnFile({ requestedAt: null, createdAt: "2026-12-08T10:00:00Z" })] }));
    const p = await actions.preview(ask(), "sav");
    expect(p.returnQuote).toMatchObject({ days: 4, withinWindow: true });
    expect(p.summary.join(" ")).toMatch(/Livré le 04\.12\.2026, dossier de retour ouvert le 08\.12\.2026 \(date de demande inconnue, date du dossier utilisée\) : 4 jours, dans le délai/);
    expect(p.authorization.ok).toBe(true);
  });
  it("delivery date unknown: the preview says so, and the refund waits for Théo's agreement", async () => {
    const file = fileOf({ returns: [returnFile({ deliveredAt: null })] });
    const p = await setup(file).actions.preview(ask(), "sav");
    expect(p.summary.join(" ")).toMatch(/Date de livraison inconnue : le délai de 14 jours ne peut pas être vérifié \(retour demandé le 08\.12\.2026\)/);
    expect(p.authorization).toMatchObject({ ok: false, ask: "AGREEMENT" });
    // Théo settles it himself: the doubt is in the preview, not a refusal.
    expect((await setup(file).actions.preview(ask(), "admin")).authorization).toEqual({ ok: true, requestId: null });
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q1", action: "RETURN_REFUND", lineId: "111", amount: null }]);
    expect((await setup(file).actions.preview(ask(), "sav")).authorization).toEqual({ ok: true, requestId: "Q1" });
  });
  it("an article not found on the order waits for an agreed amount; Théo refunds it himself", async () => {
    const catalogue = returnFile({ items: [{ title: "Nike Dunk Low Panda", size: "42", sku: "OLD-SKU", quantity: 1, unitPrice: 150, lineId: null, priceFromOrder: false }], lineIds: [] });
    const p = await setup(fileOf({ returns: [catalogue] })).actions.preview(ask(), "sav");
    expect(p.items).toEqual([{ label: "Nike Dunk Low Panda (42) (prix catalogue)", quantity: 1, amount: 150 }]);
    expect(p.summary.join(" ")).toMatch(/Montant à confirmer par Théo : les montants ci-dessous ne sont que le calcul de la règle\./);
    expect((await setup(fileOf({ returns: [catalogue] })).actions.preview(ask(), "admin")).authorization).toEqual({ ok: true, requestId: null });
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q4", action: "RETURN_REFUND", lineId: returnFileKey("r1"), amount: new Prisma.Decimal("120.00") }]);
    const agreed = await setup(fileOf({ returns: [catalogue] })).actions.preview(ask(), "sav");
    expect(agreed).toMatchObject({ amount: 120, authorization: { ok: true, requestId: "Q4", maxAmount: 120 } });
  });
  it("Théo's agreement on one return file does not open another return of the same order", async () => {
    // r1: article not found on the order, Théo agreed on 120 from its window. r2: a worn pair nobody asked about.
    const r1 = returnFile({ items: [{ title: "Nike Dunk Low Panda", size: "42", sku: "OLD-SKU", quantity: 1, unitPrice: 150, lineId: null, priceFromOrder: false }], lineIds: [] });
    const lines = [line(), line({ id: "222", title: "adidas Samba OG", size: "40", unitPrice: 110, sku: "B75806-40" })];
    const r2 = returnFile({ id: "r2", name: "#8101-R2", items: [{ title: "adidas Samba OG", size: "40", sku: "B75806-40", quantity: 1, unitPrice: 110, lineId: "222", priceFromOrder: true }], lineIds: ["222"], inspection: { condition: "worn", restocked: false, note: "semelle sale" } });
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q6", action: "RETURN_REFUND", lineId: returnFileKey("r1"), amount: new Prisma.Decimal("120.00") }]);
    const { actions, refundReturn } = setup(fileOf({ lines, returns: [r1, r2] }), { enabled: true });
    expect((await actions.preview(ask(), "sav")).authorization).toEqual({ ok: true, requestId: "Q6", maxAmount: 120 });
    expect((await actions.preview(ask({ returnId: "r2" }), "sav")).authorization).toMatchObject({ ok: false, ask: "AMOUNT" });
    await expect(actions.execute({ ...ask({ returnId: "r2" }), opKey: "op-key-0012", expectedAmount: 104.5 }, "sav")).rejects.toMatchObject({ status: 403 });
    expect(refundReturn).not.toHaveBeenCalled();
  });
  it("logistics may not refund, a refund already made from the file is not offered again", async () => {
    expect((await setup(fileOf()).actions.preview(ask(), "logistics")).authorization.ok).toBe(false);
    prismaMock.savAction.findMany.mockResolvedValue([{ action: "RETURN_REFUND", lineId: "111", amount: new Prisma.Decimal("150.00"), requestId: null, result: { returnId: "r1", method: "CARD" } }]);
    expect((await setup(fileOf()).actions.preview(ask(), "sav")).authorization).toEqual({ ok: false, reason: expect.stringMatching(/déjà été remboursé depuis la fiche/) });
  });
  it("refuses an unknown file or a missing choice", async () => {
    await expect(setup(fileOf()).actions.preview(ask({ returnId: "nope" }), "sav")).rejects.toMatchObject({ status: 404 });
    await expect(setup(fileOf()).actions.preview(ask({ method: null }), "sav")).rejects.toThrow(/carte ou en avoir/);
  });
});

describe("return refund: a worn pair and Théo's amount", () => {
  const worn = () => fileOf({ returns: [returnFile({ inspection: { condition: "worn", restocked: false, note: "semelle sale" } })] });

  it("his agreement without an amount: « montant à confirmer par Théo », and nothing can be confirmed", async () => {
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q2", action: "RETURN_REFUND", lineId: "111", amount: null }]);
    const { actions, refundReturn } = setup(worn(), { enabled: true });
    const p = await actions.preview(ask(), "sav");
    expect(p.authorization).toEqual({ ok: false, reason: expect.stringMatching(/L'accord de Théo ne donne pas de montant\. Montant à confirmer par Théo\./), ask: "AMOUNT" });
    expect(p.summary.join(" ")).toMatch(/Montant à confirmer par Théo/);
    await expect(actions.execute({ ...ask(), opKey: "op-key-0010", expectedAmount: 150 }, "sav")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/Montant à confirmer par Théo/) });
    expect(refundReturn).not.toHaveBeenCalled();
    expect(prismaMock.savAction.create).not.toHaveBeenCalled();
  });
  it("his agreement on an amount: refunded up to that amount, whichever the choice, and journaled with it", async () => {
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q3", action: "RETURN_REFUND", lineId: "111", amount: new Prisma.Decimal("100.00") }]);
    const { actions, refundReturn } = setup(worn(), { enabled: true });
    const p = await actions.preview(ask(), "sav");
    expect(p).toMatchObject({ amount: 100, methods: [{ amount: 100 }], authorization: { ok: true, requestId: "Q3", maxAmount: 100 } });
    expect(p.returnQuote).toMatchObject({ card: { amount: 150 }, storeCredit: { amount: 160 } });
    expect(p.summary.join(" ")).toMatch(/Accord de Théo sur le montant : 100\.00 CHF au plus\./);
    expect(p.summary.join(" ")).toMatch(/100\.00 CHF remboursés sur le moyen de paiement d'origine : montant confirmé par Théo \(la règle donne 150\.00 CHF\)/);
    expect((await actions.preview(ask({ method: "STORE_CREDIT" }), "sav")).amount).toBe(100);
    const done = await actions.execute({ ...ask(), opKey: "op-key-0011", expectedAmount: 100 }, "sav");
    expect(done.message).toBe("Retour remboursé : 100.00 CHF sur le moyen de paiement d'origine.");
    expect(refundReturn).toHaveBeenCalledWith(expect.objectContaining({ method: "original", amount: 100, reason: expect.stringMatching(/montant confirmé par Théo, 100\.00 au lieu de 150\.00 CHF/) }));
    const created = prismaMock.savAction.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ requestId: "Q3", mode: "RETURN_CARD" });
    expect(created.amount.toString()).toBe("100");
  });
  it("an amount above what the rule gives changes nothing: Théo's amount only takes off", async () => {
    prismaMock.savRequest.findMany.mockResolvedValue([{ id: "Q5", action: "RETURN_REFUND", lineId: "111", amount: new Prisma.Decimal("150.00") }]);
    const { actions } = setup(worn());
    expect(await actions.preview(ask(), "sav")).toMatchObject({ amount: 150, authorization: { ok: true, maxAmount: 150 } });
    expect(await actions.preview(ask({ method: "STORE_CREDIT" }), "sav")).toMatchObject({ amount: 150 });
  });
});

describe("return refund: confirmation", () => {
  it("switched off: refused with « Actions désactivées sur le serveur », nothing is called or written", async () => {
    const { actions, refundReturn } = setup(fileOf());
    await expect(actions.execute({ ...ask(), opKey: "op-key-0001", expectedAmount: 150 }, "sav")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(new RegExp(`^${SAV_ACTIONS_OFF}`)) });
    expect(refundReturn).not.toHaveBeenCalled();
    expect(prismaMock.savAction.create).not.toHaveBeenCalled();
    expect(prismaMock.savAction.findUnique).not.toHaveBeenCalled();
  });
  it("the shop's own mail tells the customer: Shopify's notification is off, the store credit mail carries the bonus", async () => {
    const withMail = { ...fileOf(), customer: { ...fileOf().customer, email: "ana@example.com" } };
    const send = vi.fn(async () => ({ sent: true }));
    const { actions, refundReturn } = setup(withMail, { enabled: true, returnMail: { ready: () => true, send } });
    const done = await actions.execute({ ...ask({ method: "STORE_CREDIT" }), opKey: "op-key-mail1", expectedAmount: 160 }, "sav");
    expect(refundReturn.mock.calls[0][0]).toMatchObject({ method: "store_credit", amount: 150, notifyCustomer: false });
    expect(send).toHaveBeenCalledTimes(1);
    const [to, facts, language] = send.mock.calls[0] as unknown as [string, Record<string, unknown>, string];
    expect(to).toBe("ana@example.com");
    expect(facts).toMatchObject({ kind: "store_credit", amount: 160, bonus: 10, currency: "CHF" });
    expect(language).toBe(withMail.language);
    expect(done.message).not.toContain("mail de confirmation");
  });

  it("the shop's mail does not leave: the SAV is told to write to the customer", async () => {
    const withMail = { ...fileOf(), customer: { ...fileOf().customer, email: "ana@example.com" } };
    const send = vi.fn(async () => ({ sent: false, reason: "postmark down" }));
    const { actions } = setup(withMail, { enabled: true, returnMail: { ready: () => true, send } });
    const done = await actions.execute({ ...ask({ method: "CARD" }), opKey: "op-key-mail2", expectedAmount: 150 }, "sav");
    expect(send.mock.calls[0][1]).toMatchObject({ kind: "card", amount: 150, bonus: 0 });
    expect(done.message).toContain("Le mail de confirmation au client n'est pas parti");
  });

  it("switched on: the return refunds the paid price as store credit, the bonus is credited apart, both journaled", async () => {
    const { actions, refundReturn, notify, bonusCalls } = setup(fileOf(), { enabled: true });
    const done = await actions.execute({ ...ask({ method: "STORE_CREDIT" }), opKey: "op-key-0001", expectedAmount: 160, note: "client content" }, "sav");
    expect(done.message).toBe("Avoir de 160.00 CHF créé pour le client : 150.00 CHF remboursés par le retour et 10.00 CHF de bonus.");
    expect(done.bonus).toMatchObject({ returnId: "r1", amount: 10, status: "DONE", error: null });
    // Never more than the paid price through the return: that is what Shopify refused at 160.00.
    expect(refundReturn).toHaveBeenCalledTimes(1);
    expect(refundReturn).toHaveBeenCalledWith({ id: "r1", method: "store_credit", amount: 150, reason: expect.stringMatching(/avoir, bonus de 10\.00 ; 150\.00 remboursés par le retour, bonus de 10\.00 crédité à part.*client content/), by: "SAV (fiche)", notifyCustomer: true });
    expect(bonusCalls).toEqual([{ id: "gid://shopify/Customer/77", creditInput: { creditAmount: { amount: "10.00", currencyCode: "CHF" } } }]);
    const [refundRow, bonusRow] = prismaMock.savAction.create.mock.calls.map((c) => c[0].data);
    expect(refundRow).toMatchObject({ action: "RETURN_REFUND", mode: "RETURN_STORE_CREDIT", lineId: "111", status: "PENDING", result: { returnId: "r1", method: "STORE_CREDIT", refund: 150, bonus: 10, customerId: "gid://shopify/Customer/77" } });
    expect(refundRow.amount.toString()).toBe("150");
    expect(bonusRow).toMatchObject({ opKey: "return-bonus-r1", action: "RETURN_REFUND", mode: "RETURN_CREDIT_BONUS", status: "PENDING", result: { returnId: "r1", customerId: "gid://shopify/Customer/77" } });
    expect(bonusRow.amount.toString()).toBe("10");
    const updates = prismaMock.savAction.update.mock.calls.map((c) => c[0].data);
    expect(updates).toContainEqual(expect.objectContaining({ status: "DONE", result: expect.objectContaining({ returnId: "r1", method: "STORE_CREDIT", shopifyStatus: "CLOSED", refund: 150, bonus: 10 }) }));
    expect(updates.at(-1)).toMatchObject({ status: "DONE", result: { transactionId: "gid://shopify/StoreCreditAccountCreditTransaction/5" } });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "SAV #8101 : 160.00 CHF" }));
  });
  it("an order without a customer account cannot take store credit; the card stays open", async () => {
    const file = fileOf();
    file.customer = { ...file.customer, id: null };
    const { actions, refundReturn } = setup(file, { enabled: true });
    expect((await actions.preview(ask({ method: "STORE_CREDIT" }), "sav")).authorization).toEqual({ ok: false, reason: expect.stringMatching(/pas de compte client : un avoir n'est pas possible/) });
    expect((await actions.preview(ask(), "sav")).authorization.ok).toBe(true);
    await expect(actions.execute({ ...ask({ method: "STORE_CREDIT" }), opKey: "op-key-0013", expectedAmount: 160 }, "sav")).rejects.toMatchObject({ status: 403 });
    expect(refundReturn).not.toHaveBeenCalled();
  });
  it("the card refund goes to the original payment", async () => {
    const { actions, refundReturn } = setup(fileOf(), { enabled: true });
    const done = await actions.execute({ ...ask(), opKey: "op-key-0002", expectedAmount: 150 }, "admin");
    expect(done.message).toBe("Retour remboursé : 150.00 CHF sur le moyen de paiement d'origine.");
    expect(refundReturn).toHaveBeenCalledWith(expect.objectContaining({ method: "original", amount: 150, reason: expect.stringMatching(/carte, remboursement intégral/), by: "Admin (fiche SAV)" }));
  });
  it("an amount that moved since the preview is read again, nothing is done", async () => {
    const { actions, refundReturn } = setup(fileOf(), { enabled: true });
    await expect(actions.execute({ ...ask({ method: "STORE_CREDIT" }), opKey: "op-key-0003", expectedAmount: 150 }, "sav")).rejects.toMatchObject({ status: 409 });
    expect(refundReturn).not.toHaveBeenCalled();
    expect(prismaMock.savAction.create).not.toHaveBeenCalled();
  });
  it("not yet received: refused before anything is written", async () => {
    const { actions, refundReturn } = setup(fileOf({ returns: [returnFile({ localStatus: "pending_receipt" })] }), { enabled: true });
    await expect(actions.execute({ ...ask(), opKey: "op-key-0004", expectedAmount: 150 }, "sav")).rejects.toMatchObject({ status: 403 });
    expect(refundReturn).not.toHaveBeenCalled();
  });
  it("a refusal of the return flow is journaled as failed, with its words", async () => {
    const refusal = Object.assign(new Error("Ce retour a changé d'état entre-temps. Recharge la page."), { status: 409 });
    const { actions } = setup(fileOf(), { enabled: true, refund: async () => Promise.reject(refusal) });
    await expect(actions.execute({ ...ask(), opKey: "op-key-0005", expectedAmount: 150 }, "sav")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/n'a pas été remboursé : Ce retour a changé d'état/) });
    expect(prismaMock.savAction.update.mock.calls.at(-1)![0].data).toMatchObject({ status: "FAILED" });
  });
  it("no clear answer from Shopify: journaled as failed, the person checks before trying again", async () => {
    const { actions } = setup(fileOf(), { enabled: true, refund: async () => Promise.reject(new Error("fetch failed")) });
    await expect(actions.execute({ ...ask(), opKey: "op-key-0007", expectedAmount: 150 }, "sav")).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/Pas de réponse claire de Shopify pour ce retour/) });
    expect(prismaMock.savAction.update.mock.calls.at(-1)![0].data).toMatchObject({ status: "FAILED" });
  });
});

describe("every button: the preview says what, how much and what the customer receives", () => {
  it("cancelling the only article lists it with the delivery fee, and stays refused while switched off", async () => {
    const file = fileOf({ lines: [line({ stage: "NOT_BOUGHT", shippedAt: null, deliveredAt: null, returnStatus: null })], returns: [] });
    const { actions } = setup(file);
    const p = await actions.preview({ orderName: "#8101", kind: "CANCEL", lineId: "111" }, "sav");
    expect(p).toMatchObject({ mode: "CANCEL_ORDER", amount: 158, enabled: false, returnQuote: null });
    expect(p.items).toEqual([
      { label: "Nike Dunk Low Panda (42)", quantity: 1, amount: 150 },
      { label: "Livraison (Standard)", quantity: 1, amount: 8 },
    ]);
    expect(p.customerNotice).toMatch(/annulation et de remboursement/);
    await expect(actions.execute({ orderName: "#8101", kind: "CANCEL", lineId: "111", opKey: "op-key-0006" }, "sav")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/^Actions désactivées sur le serveur/) });
  });
  it("an address change lists what still leaves and says the shop writes nothing to the customer", async () => {
    const file = fileOf({ lines: [line({ stage: "BOUGHT", shippedAt: null, deliveredAt: null, returnStatus: null })], returns: [] });
    const p = await setup(file).actions.preview({ orderName: "#8101", kind: "ADDRESS_CHANGE", address: { lastName: "Muster", address1: "Rue Neuve 2", zip: "1003", city: "Lausanne", countryCode: "CH" } }, "sav");
    expect(p).toMatchObject({ mode: "ADDRESS_CHANGE", amount: 0, reversible: true, enabled: false });
    expect(p.items).toEqual([{ label: "Nike Dunk Low Panda (42)", quantity: 1, amount: 150 }]);
    expect(p.customerNotice).toMatch(/n'envoie rien/);
  });
});

describe("a parcel that came back undelivered", () => {
  const back = () =>
    fileOf({
      returns: [
        returnFile({
          id: "u1",
          name: null,
          reasonCode: "UNDELIVERABLE",
          reasonLabel: "Colis non livré, revenu à l'expéditeur",
          requestedAt: null,
          deliveredAt: null,
          inspection: { condition: "ok", restocked: true, note: null },
          undeliverable: true,
        }),
      ],
    });
  const askBack = (over: Record<string, unknown> = {}) => ask({ returnId: "u1", ...over });

  it("is paid back in full on the card, through the order (no Shopify return behind it), and the SAV may do it alone", async () => {
    const { actions, gqlCalls, gqlVariables } = setup(back());
    const p = await actions.preview(askBack(), "sav");
    expect(p).toMatchObject({ mode: "RETURN_CARD", amount: 150, returnId: "u1", authorization: { ok: true, requestId: null } });
    expect(p.returnQuote).toMatchObject({ card: { amount: 150, fee: 0, feePercent: 0 }, storeCredit: { amount: 150, bonus: 0 } });
    expect(p.methods).toEqual([{ label: "Visa", amount: 150 }]);
    expect(p.summary.join(" ")).toMatch(/Colis revenu non livré.*remboursé en entier, sans frais de retour/);
    expect(p.summary.join(" ")).not.toMatch(/Suivi des retours|délai de 14 jours/);
    // The shop quoted exactly these lines, without restocking (the desk already took the pair in).
    expect(gqlCalls).toHaveLength(1);
    expect(gqlVariables[0]).toMatchObject({ lines: [{ lineItemId: "gid://shopify/LineItem/111", quantity: 1, restockType: "NO_RESTOCK" }], shipping: false });
    expect((await actions.preview(askBack({ method: "STORE_CREDIT" }), "sav")).authorization).toEqual({ ok: false, reason: expect.stringMatching(/pas en avoir/) });
  });
  it("refunds through refundCreate, then marks the file refunded and closes its task", async () => {
    const { actions, refundReturn, completeReturnFile, gqlCalls, gqlVariables } = setup(back(), { enabled: true });
    const done = await actions.execute({ ...askBack(), opKey: "op-key-0030", expectedAmount: 150 }, "sav");
    expect(done.message).toMatch(/Colis revenu remboursé : 150\.00 CHF sur le moyen de paiement d'origine\./);
    expect(refundReturn).not.toHaveBeenCalled();
    const create = gqlCalls.findIndex((q) => q.includes("SavRefundCreate"));
    expect(create).toBeGreaterThan(0);
    expect(gqlVariables[create]).toMatchObject({ key: "op-key-0030", input: { refundLineItems: [{ lineItemId: "gid://shopify/LineItem/111", quantity: 1, restockType: "NO_RESTOCK" }], transactions: [{ amount: "150.00", kind: "REFUND" }] } });
    expect(completeReturnFile).toHaveBeenCalledWith(expect.objectContaining({ id: "u1", amount: 150, currency: "CHF", refundId: "gid://shopify/Refund/77" }));
    expect(prismaMock.savAction.update.mock.calls.at(-1)?.[0].data.result).toMatchObject({ returnId: "u1", undeliverable: true, fileCompleted: true });
  });
  it("says when the file could not be closed, the refund being done", async () => {
    const { actions, completeReturnFile } = setup(back(), { enabled: true });
    completeReturnFile.mockResolvedValueOnce(false);
    const done = await actions.execute({ ...askBack(), opKey: "op-key-0031", expectedAmount: 150 }, "sav");
    expect(done.message).toMatch(/n'a pas pu être marqué remboursé/);
  });
});

describe("refusing a return from the sheet", () => {
  const refuse = (over: Record<string, unknown> = {}) => ({ orderName: "#8101", kind: "RETURN_REFUSE" as const, returnId: "r1", ...over });

  it("is open to the SAV and to Théo once the parcel is checked, never before, never on an undelivered parcel", async () => {
    const p = await setup(fileOf()).actions.preview(refuse(), "sav");
    expect(p).toMatchObject({ kind: "RETURN_REFUSE", mode: "RETURN_REFUSE", amount: 0, methods: [], returnId: "r1", authorization: { ok: true, requestId: null } });
    expect(p.summary.join(" ")).toMatch(/fermé dans Shopify sans remboursement.*La raison est obligatoire/);
    expect((await setup(fileOf()).actions.preview(refuse(), "admin")).authorization.ok).toBe(true);
    expect((await setup(fileOf()).actions.preview(refuse(), "logistics")).authorization.ok).toBe(false);
    expect((await setup(fileOf({ returns: [returnFile({ localStatus: "pending_receipt" })] })).actions.preview(refuse(), "sav")).authorization).toEqual({ ok: false, reason: expect.stringMatching(/le refus se débloque ici après le contrôle/) });
    expect((await setup(fileOf({ returns: [returnFile({ undeliverable: true })] })).actions.preview(refuse(), "sav")).authorization).toEqual({ ok: false, reason: expect.stringMatching(/pas de retour Shopify à refuser/) });
  });
  it("needs the reason, then closes the return through the return flow and notifies Théo", async () => {
    const { actions, refuseReturn, refundReturn, notify } = setup(fileOf(), { enabled: true });
    await expect(actions.execute({ ...refuse(), opKey: "op-key-0040", note: "" }, "sav")).rejects.toThrow(/Indiquer la raison du refus/);
    expect(refuseReturn).not.toHaveBeenCalled();
    const done = await actions.execute({ ...refuse(), opKey: "op-key-0040", note: "Paire portée, semelle marquée" }, "sav");
    expect(done.message).toBe("Retour refusé : fermé dans Shopify sans remboursement.");
    expect(refuseReturn).toHaveBeenCalledWith({ id: "r1", reason: "Paire portée, semelle marquée", by: "SAV (fiche)" });
    expect(refundReturn).not.toHaveBeenCalled();
    const created = prismaMock.savAction.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ action: "RETURN_REFUSE", mode: "RETURN_REFUSE", amount: null, note: "Paire portée, semelle marquée" });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "SAV #8101 : retour refusé" }));
  });
  it("a refusal the return flow rejects is journaled as failed, with its words", async () => {
    const { actions, refuseReturn } = setup(fileOf(), { enabled: true });
    refuseReturn.mockRejectedValueOnce(Object.assign(new Error("Ce retour a changé d'état entre-temps. Recharge la page."), { status: 409 }));
    await expect(actions.execute({ ...refuse(), opKey: "op-key-0041", note: "portée" }, "sav")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/n'a pas été refusé : Ce retour a changé d'état/) });
  });
});
