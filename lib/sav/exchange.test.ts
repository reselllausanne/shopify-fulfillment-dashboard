import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, gql, mockCloseTasks, mockLabel } = vi.hoisted(() => ({
  prismaMock: {
    marketplaceReturn: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  },
  gql: vi.fn(),
  mockCloseTasks: vi.fn(),
  mockLabel: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: (...a: any[]) => gql(...a) }));
vi.mock("@/lib/sav/tasks", () => ({ closeReturnTasksForFile: (...a: any[]) => mockCloseTasks(...a), openReturnDecisionTask: vi.fn() }));
vi.mock("@/shopify/returns/label", () => ({ generateShopifyReturnLabel: (...a: any[]) => mockLabel(...a) }));

import { cancelExchangePart, convertReturnToExchange, releaseExchange, sweepExchanges } from "./exchange";

const OLD = "gid://shopify/Return/92284518786";
const NEW = "gid://shopify/Return/99";
const VARIANT_39 = "gid://shopify/ProductVariant/39";
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "CHF" }, presentmentMoney: { amount, currencyCode: "CHF" } });

function shopReturn(over: Record<string, unknown> = {}) {
  return {
    id: OLD,
    name: "#7969-R1",
    status: "OPEN",
    createdAt: "2026-12-19T21:00:00Z",
    order: { id: "gid://shopify/Order/1", name: "#7969", email: "client@example.ch", totalOutstandingSet: { shopMoney: { amount: "0.00" } } },
    returnLineItems: {
      nodes: [
        {
          id: "gid://shopify/ReturnLineItem/1",
          quantity: 1,
          processableQuantity: 1,
          returnReasonDefinition: { id: "gid://shopify/ReturnReasonDefinition/small", handle: "too-small" },
          fulfillmentLineItem: {
            id: "gid://shopify/FulfillmentLineItem/7",
            lineItem: { id: "gid://shopify/LineItem/5", title: "Nike Zoom Vomero Roam Triple Black", sku: "FV2295-002-38.5", variantTitle: "38.5", variant: { id: "gid://shopify/ProductVariant/385" }, product: { id: "gid://shopify/Product/3" }, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: "172.80", currencyCode: "CHF" } } },
          },
        },
      ],
    },
    exchangeLineItems: { nodes: [] as any[] },
    reverseFulfillmentOrders: { nodes: [{ id: "gid://shopify/ReverseFulfillmentOrder/1", status: "OPEN", reverseDeliveries: { nodes: [{ id: "rd1", deliverable: { tracking: { number: "990100025900000109", url: "https://post/t" }, label: { publicFileUrl: "https://files/label.pdf" } } }] } }] },
    ...over,
  };
}

/** The shop, answering by operation name. */
function shop(opts: { ret?: any; outcome?: any; afterProcess?: any; createFails?: boolean; outstanding?: string } = {}) {
  gql.mockImplementation(async (query: string, vars: any) => {
    if (query.includes("SavExchangeReturn(")) return { data: { return: vars.id === NEW && opts.afterProcess ? opts.afterProcess : opts.ret ?? shopReturn() } };
    if (query.includes("SavExchangeVariant(")) return { data: { productVariant: { id: VARIANT_39, sku: "FV2295-002-39", title: "39", displayName: "Nike Zoom Vomero Roam Triple Black - 39", price: "172.80", product: { id: "gid://shopify/Product/3" } } } };
    if (query.includes("returnCancel")) return { data: { returnCancel: { return: { id: OLD, status: "CANCELED" }, userErrors: [] } } };
    if (query.includes("returnCreate")) return opts.createFails ? { data: { returnCreate: { return: null, userErrors: [{ message: "Line not returnable" }] } } } : { data: { returnCreate: { return: { id: NEW, name: "#7969-R2", status: "OPEN", exchangeLineItems: { nodes: [{ id: "x1" }] }, reverseFulfillmentOrders: { nodes: [{ id: "gid://shopify/ReverseFulfillmentOrder/2" }] } }, userErrors: [] } } };
    if (query.includes("reverseDeliveryCreateWithShipping")) return { data: { reverseDeliveryCreateWithShipping: { reverseDelivery: { id: "rd2" }, userErrors: [] } } };
    if (query.includes("suggestedFinancialOutcome")) return { data: { return: { suggestedFinancialOutcome: { financialTransfer: opts.outcome ?? null } } } };
    if (query.includes("returnProcess")) return { data: { returnProcess: { return: { id: NEW, status: "CLOSED" }, userErrors: [] } } };
    if (query.includes("returnClose")) return { data: { returnClose: { return: { id: NEW, status: "CLOSED" }, userErrors: [] } } };
    if (query.includes("orderInvoiceSend")) return { data: { orderInvoiceSend: { order: { id: "o" }, userErrors: [] } } };
    if (query.includes("removeFromReturn")) return { data: { removeFromReturn: { return: { id: NEW, status: "OPEN" }, userErrors: [] } } };
    if (query.includes("SavExchangeOutstanding")) return { data: { order: { id: "gid://shopify/Order/1", totalOutstandingSet: { shopMoney: { amount: opts.outstanding ?? "0.00" } } } } };
    throw new Error(`unexpected query ${query.slice(0, 60)}`);
  });
}
const called = (name: string) => gql.mock.calls.filter(([q]) => String(q).includes(name));

function fileRow(over: Record<string, unknown> = {}, raw: Record<string, unknown> = {}) {
  return {
    id: "f1",
    platform: "shopify",
    externalReturnId: OLD,
    externalOrderId: "#7969",
    localStatus: "pending_receipt",
    currency: "CHF",
    returnLabelNumber: "990100025900000109",
    auditLogJson: [],
    rawJson: { order: { id: "gid://shopify/Order/1", name: "#7969" }, return: { id: OLD, name: "#7969-R1", createdAt: "2026-12-19T21:00:00Z" }, lineItems: [{ sku: "FV2295-002-38.5" }], ...raw },
    ...over,
  };
}
const exchangeRaw = (state = "waiting_return", extra: Record<string, unknown> = {}) => ({ customerExchange: { intent: "exchange", state, lines: [{ replacementVariantId: VARIANT_39, replacementSku: "FV2295-002-39", replacementTitle: "Nike Zoom Vomero Roam Triple Black - 39", unitPriceDelta: 0 }], ...extra } });
const lastUpdate = () => prismaMock.marketplaceReturn.update.mock.calls.at(-1)?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.marketplaceReturn.update.mockResolvedValue({});
  prismaMock.marketplaceReturn.updateMany.mockResolvedValue({ count: 1 });
});

describe("convertReturnToExchange", () => {
  it("swaps the return for an exchange on the same label, buys nothing", async () => {
    shop();
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValueOnce({ rawJson: { ...fileRow().rawJson, ...exchangeRaw() } });
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" });

    const [cancel] = called("returnCancel");
    expect(cancel[1]).toEqual({ id: OLD });
    const [create] = called("returnCreate");
    expect(create[1].returnInput).toMatchObject({
      orderId: "gid://shopify/Order/1",
      requestedAt: "2026-12-19T21:00:00Z",
      returnLineItems: [{ fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/7", quantity: 1, returnReasonDefinitionId: "gid://shopify/ReturnReasonDefinition/small" }],
      exchangeLineItems: [{ variantId: VARIANT_39, quantity: 1 }],
    });
    const [delivery] = called("reverseDeliveryCreateWithShipping");
    expect(delivery[1]).toMatchObject({ rfo: "gid://shopify/ReverseFulfillmentOrder/2", labelFileUrl: "https://files/label.pdf", trackingNumber: "990100025900000109", notifyCustomer: false });
    expect(mockLabel).not.toHaveBeenCalled();
    expect(called("returnProcess")).toHaveLength(0);

    const data = lastUpdate().data;
    expect(data).toMatchObject({ externalReturnId: NEW, returnReasonCode: "EXCHANGE", returnLabelNumber: "990100025900000109", failureMessage: null });
    expect(data.rawJson.customerExchange).toMatchObject({ intent: "exchange", state: "waiting_return", openedBy: "staff", priceDifferenceDue: 0, convertedFrom: { returnId: OLD, name: "#7969-R1" } });
    expect(data.rawJson.lineItems).toEqual([{ sku: "FV2295-002-38.5" }]);
    expect(done.released).toBe(false);
    expect(done.message).toMatch(/Même étiquette.*contrôlée ok/);
  });

  it("no label on the old return (the customer was to buy it): a prepaid one is made and sent", async () => {
    const ret = shopReturn({ reverseFulfillmentOrders: { nodes: [{ id: "rfo", status: "OPEN", reverseDeliveries: { nodes: [] } }] } });
    shop({ ret });
    mockLabel.mockResolvedValue({ labelPublicUrl: "https://files/new.pdf", trackingNumber: "990100099", trackingUrl: "https://post/n", labelKey: "k", labelStorageUrl: "s3://b/k" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({ returnLabelNumber: null })).mockResolvedValueOnce(null);
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV", publicBaseUrl: "https://app" });
    expect(called("reverseDeliveryCreateWithShipping")[0][1]).toMatchObject({ labelFileUrl: "https://files/new.pdf", trackingNumber: "990100099", notifyCustomer: true });
    expect(lastUpdate().data).toMatchObject({ returnLabelNumber: "990100099", labelKey: "k" });
    expect(done.message).toMatch(/Étiquette prépayée envoyée/);
  });

  it("refuses a refunded file or one already an exchange, before touching the shop", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({ localStatus: "completed" }, { opsRefund: { amount: "10" } }));
    await expect(convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" })).rejects.toThrow(/plus ouvert/);
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({}, exchangeRaw()));
    await expect(convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" })).rejects.toThrow(/déjà un échange/);
    expect(gql).not.toHaveBeenCalled();
  });

  it("the new return does not open: says loudly the old one is cancelled", async () => {
    shop({ createFails: true });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow());
    await expect(convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" })).rejects.toThrow(/ancien retour #7969-R1 est annulé/);
    expect(lastUpdate().data.failureMessage).toMatch(/rouvrir dans Shopify/);
  });

  it("a pair already checked ok is released at once", async () => {
    shop();
    const inspected = fileRow({ localStatus: "inspected" }, { opsInspection: { condition: "ok" } });
    const converted = { ...inspected, externalReturnId: NEW, rawJson: { ...inspected.rawJson, ...exchangeRaw() } };
    // findUnique: convert, release, final read
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(inspected).mockResolvedValueOnce(converted).mockResolvedValueOnce({ rawJson: { ...converted.rawJson, customerExchange: { ...exchangeRaw("released", { releasedAt: "2026-12-21T09:00:00Z" }).customerExchange } } });
    const ret = shopReturn({ id: NEW, exchangeLineItems: { nodes: [{ id: "x1", quantity: 1, processableQuantity: 1, processedQuantity: 0, variantId: VARIANT_39, lineItems: [] }] } });
    const base = gql.getMockImplementation()!;
    let reads = 0;
    gql.mockImplementation(async (q: string, v: any) => {
      if (q.includes("SavExchangeReturn(") && v.id === NEW) return { data: { return: reads++ === 0 ? ret : shopReturn({ id: NEW, exchangeLineItems: { nodes: [{ id: "x1", quantity: 1, processableQuantity: 0, processedQuantity: 1, variantId: VARIANT_39, lineItems: [{ id: "gid://shopify/LineItem/77", sku: "FV2295-002-39" }] }] } }) } };
      return base(q, v);
    });
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" });
    expect(done.released).toBe(true);
    expect(called("returnProcess")).toHaveLength(1);
  });
});

describe("releaseExchange (after the warehouse check)", () => {
  const processable = shopReturn({ id: NEW, exchangeLineItems: { nodes: [{ id: "x1", quantity: 1, processableQuantity: 1, processedQuantity: 0, variantId: VARIANT_39, lineItems: [] }] } });
  const processed = (outstanding = "0.00") =>
    shopReturn({ id: NEW, order: { id: "gid://shopify/Order/1", name: "#7969", email: "client@example.ch", totalOutstandingSet: { shopMoney: { amount: outstanding } } }, exchangeLineItems: { nodes: [{ id: "x1", quantity: 1, processableQuantity: 0, processedQuantity: 1, variantId: VARIANT_39, lineItems: [{ id: "gid://shopify/LineItem/77", sku: "FV2295-002-39" }] }] } });
  const inspectedExchange = (condition = "ok") => fileRow({ externalReturnId: NEW, localStatus: "inspected" }, { ...exchangeRaw(), opsInspection: { condition } });

  function shopFor(outcome: any, outstanding = "0.00") {
    shop({ outcome });
    const base = gql.getMockImplementation()!;
    let reads = 0;
    gql.mockImplementation(async (q: string, v: any) => (q.includes("SavExchangeReturn(") ? { data: { return: reads++ === 0 ? processable : processed(outstanding) } } : base(q, v)));
  }

  it("checked ok, cheaper size: processes return and new size together, gives the difference back on the card", async () => {
    shopFor({ __typename: "RefundReturnOutcome", amount: money("10.00"), suggestedTransactions: [{ amountSet: money("10.00"), parentTransaction: { id: "gid://shopify/OrderTransaction/1" } }], suggestedRefundMethods: [] });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(inspectedExchange());
    const done = await releaseExchange({ fileId: "f1", by: "Logistique" });

    expect(prismaMock.marketplaceReturn.updateMany).toHaveBeenCalledWith({ where: { id: "f1", localStatus: "inspected" }, data: { localStatus: "refunding" } });
    const input = called("returnProcess")[0][1].input;
    expect(input).toMatchObject({ returnId: NEW, returnLineItems: [{ id: "gid://shopify/ReturnLineItem/1", quantity: 1 }], exchangeLineItems: [{ id: "x1", quantity: 1 }], notifyCustomer: true });
    expect(input.financialTransfer.issueRefund.orderTransactions).toEqual([{ parentId: "gid://shopify/OrderTransaction/1", transactionAmount: { amount: "10.00", currencyCode: "CHF" } }]);
    const data = lastUpdate().data;
    expect(data).toMatchObject({ localStatus: "completed", processStep: "close_done" });
    expect(data.rawJson.customerExchange).toMatchObject({ state: "released", newLineItemIds: ["gid://shopify/LineItem/77"], settled: { kind: "refund", amount: 10, method: "original" } });
    expect(data.rawJson.customerExchange.releasedAt).toBeTruthy();
    expect(done.state).toBe("released");
    expect(mockCloseTasks).toHaveBeenCalledWith("f1", expect.stringMatching(/Échange validé.*lancé à l'achat.*10\.00 rendus sur la carte/), "Logistique");
    expect(called("orderInvoiceSend")).toHaveLength(0);
  });

  it("dearer size: Shopify invoices the difference, the buy waits for the payment", async () => {
    shopFor({ __typename: "InvoiceReturnOutcome", amount: money("25.00") }, "25.00");
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(inspectedExchange());
    const done = await releaseExchange({ fileId: "f1", by: "Logistique" });
    expect(called("returnProcess")[0][1].input.financialTransfer).toBeUndefined();
    expect(called("orderInvoiceSend")[0][1]).toMatchObject({ id: "gid://shopify/Order/1", email: { to: "client@example.ch" } });
    expect(lastUpdate().data.rawJson.customerExchange).toMatchObject({ state: "awaiting_payment", releasedAt: null, outstanding: 25 });
    expect(done.state).toBe("awaiting_payment");
  });

  it("a pair not ok is never released by itself; the SAV can force it", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(inspectedExchange("worn"));
    await expect(releaseExchange({ fileId: "f1", by: "auto" })).rejects.toThrow(/pas en bon état/);
    expect(gql).not.toHaveBeenCalled();

    shopFor(null);
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(inspectedExchange("worn"));
    await releaseExchange({ fileId: "f1", by: "SAV", force: true });
    expect(lastUpdate().data.rawJson.customerExchange).toMatchObject({ state: "released", forcedBy: "SAV" });
  });

  it("a parcel not back yet: refused, even forced", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(fileRow({ externalReturnId: NEW }, exchangeRaw()));
    await expect(releaseExchange({ fileId: "f1", by: "SAV", force: true })).rejects.toThrow(/pas encore reçue/);
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });

  it("Shopify refuses: the file goes back to « checked » with the reason", async () => {
    shopFor(null);
    const base = gql.getMockImplementation()!;
    gql.mockImplementation(async (q: string, v: any) => (q.includes("returnProcess") ? { data: { returnProcess: { return: null, userErrors: [{ message: "nope" }] } } } : base(q, v)));
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(inspectedExchange());
    await expect(releaseExchange({ fileId: "f1", by: "auto" })).rejects.toThrow(/nope/);
    expect(lastUpdate().data).toMatchObject({ localStatus: "inspected", failureMessage: expect.stringMatching(/Échange pas validé/) });
  });
});

describe("cancelExchangePart and the sweep", () => {
  it("takes the new size off the return before a refund or a refusal", async () => {
    shop({ ret: shopReturn({ id: NEW, exchangeLineItems: { nodes: [{ id: "x1", quantity: 1, processableQuantity: 1, processedQuantity: 0, variantId: VARIANT_39, lineItems: [] }] } }) });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({ externalReturnId: NEW, localStatus: "inspected" }, exchangeRaw()));
    const out = await cancelExchangePart({ fileId: "f1", by: "SAV", why: "remboursé" });
    expect(called("removeFromReturn")[0][1]).toEqual({ returnId: NEW, exchangeLineItems: [{ exchangeLineItemId: "x1", quantity: 1 }] });
    expect(out).toMatchObject({ state: "cancelled", cancelledBy: "SAV" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow());
    expect(await cancelExchangePart({ fileId: "f1", by: "SAV", why: "x" })).toBeNull();
  });

  it("hands a paid exchange to the buyer, leaves an unpaid one", async () => {
    const waitingPay = fileRow({ externalReturnId: NEW, localStatus: "completed" }, exchangeRaw("awaiting_payment"));
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([waitingPay]);
    shop({ outstanding: "25.00" });
    expect((await sweepExchanges()).paid).toEqual([]);
    shop({ outstanding: "0.00" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce({ rawJson: waitingPay.rawJson, auditLogJson: [] });
    expect((await sweepExchanges()).paid).toEqual(["#7969"]);
    expect(lastUpdate().data.rawJson.customerExchange).toMatchObject({ state: "released" });
    expect(lastUpdate().data.rawJson.customerExchange.releasedAt).toBeTruthy();
  });
});
