import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, gql, mockCloseTasks, mockLabel, mockSend, ntfy } = vi.hoisted(() => ({
  ntfy: vi.fn(),
  prismaMock: {
    marketplaceReturn: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    orderBookUnit: { findMany: vi.fn(async (): Promise<any[]> => []) },
  },
  gql: vi.fn(),
  mockCloseTasks: vi.fn(),
  mockLabel: vi.fn(),
  mockSend: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/notify/ntfy", () => ({ notifyNtfy: async (...a: any[]) => ntfy(...a) }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: (...a: any[]) => gql(...a) }));
vi.mock("@/lib/sav/tasks", () => ({ closeReturnTasksForFile: (...a: any[]) => mockCloseTasks(...a), openReturnDecisionTask: vi.fn() }));
vi.mock("@/shopify/returns/label", () => ({ generateShopifyReturnLabel: (...a: any[]) => mockLabel(...a), frankingLicenseForLabelMode: () => "LIC-STANDARD" }));
vi.mock("@/app/lib/mailer", () => ({ getMailer: () => ({ sendRawEmail: (...a: any[]) => mockSend(...a) }) }));

import { cancelExchangePart, convertReturnToExchange, exchangeOptions, releaseExchange, sweepExchanges } from "./exchange";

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
function shop(opts: { ret?: any; outcome?: any; afterProcess?: any; createFails?: boolean; outstanding?: string; price?: string; currency?: string; locale?: string; holds?: any[]; holdsDown?: boolean } = {}) {
  gql.mockImplementation(async (query: string, vars: any) => {
    if (query.includes("SavExchangeMailFacts(")) return { data: { order: { id: "gid://shopify/Order/1", email: "client@example.ch", customerLocale: opts.locale ?? "fr-CH", presentmentCurrencyCode: opts.currency ?? "CHF", customer: { firstName: "Léa" } } } };
    if (query.includes("SavExchangeReturn(")) return { data: { return: vars.id === NEW && opts.afterProcess ? opts.afterProcess : opts.ret ?? shopReturn() } };
    if (query.includes("SavExchangeVariant(")) return { data: { productVariant: { id: VARIANT_39, sku: "FV2295-002-39", title: "39", displayName: "Nike Zoom Vomero Roam Triple Black - 39", price: opts.price ?? "172.80", product: { id: "gid://shopify/Product/3" } } } };
    if (query.includes("returnCancel")) return { data: { returnCancel: { return: { id: OLD, status: "CANCELED" }, userErrors: [] } } };
    if (query.includes("returnCreate")) return opts.createFails ? { data: { returnCreate: { return: null, userErrors: [{ message: "Line not returnable" }] } } } : { data: { returnCreate: { return: { id: NEW, name: "#7969-R2", status: "OPEN", exchangeLineItems: { nodes: [{ id: "x1" }] }, reverseFulfillmentOrders: { nodes: [{ id: "gid://shopify/ReverseFulfillmentOrder/2" }] } }, userErrors: [] } } };
    if (query.includes("reverseDeliveryCreateWithShipping")) return { data: { reverseDeliveryCreateWithShipping: { reverseDelivery: { id: "rd2" }, userErrors: [] } } };
    if (query.includes("suggestedFinancialOutcome")) return { data: { return: { suggestedFinancialOutcome: { financialTransfer: opts.outcome ?? null } } } };
    if (query.includes("returnProcess")) return { data: { returnProcess: { return: { id: NEW, status: "CLOSED" }, userErrors: [] } } };
    if (query.includes("returnClose")) return { data: { returnClose: { return: { id: NEW, status: "CLOSED" }, userErrors: [] } } };
    if (query.includes("orderInvoiceSend")) return { data: { orderInvoiceSend: { order: { id: "o" }, userErrors: [] } } };
    if (query.includes("removeFromReturn")) return { data: { removeFromReturn: { return: { id: NEW, status: "OPEN" }, userErrors: [] } } };
    if (query.includes("ExchangeAwaitingPaymentHolds")) return opts.holdsDown ? { errors: [{ message: "down" }] } : { data: { order: { fulfillmentOrders: { nodes: opts.holds ?? [] } } } };
    if (query.includes("fulfillmentOrderReleaseHold")) return { data: { fulfillmentOrderReleaseHold: { fulfillmentOrder: { id: vars.id, status: "OPEN" }, userErrors: [] } } };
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
  mockSend.mockResolvedValue({ ok: true, provider: "postmark", to: "client@example.ch" });
});
const convertUpdate = () => prismaMock.marketplaceReturn.update.mock.calls.map((c) => c[0]).find((u) => u.data?.rawJson?.customerExchange)!;

describe("convertReturnToExchange", () => {
  it("swaps the return for an exchange on the same label, buys nothing", async () => {
    shop();
    // The old label was prepaid (our shipping licence): it is put back on the exchange. The Post return label of a
    // card refund (paid by the customer at the counter) is never reused: see the next test.
    const prepaidRow = () => fileRow({ rawJson: { ...fileRow().rawJson, form: { labelMode: "standard_license" } } });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(prepaidRow()).mockResolvedValueOnce({ rawJson: { ...prepaidRow().rawJson, ...exchangeRaw() } });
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

    const data = convertUpdate().data;
    expect(data).toMatchObject({ externalReturnId: NEW, returnReasonCode: "EXCHANGE", returnLabelNumber: "990100025900000109", failureMessage: null });
    expect(data.rawJson.customerExchange).toMatchObject({ intent: "exchange", state: "waiting_return", openedBy: "staff", priceDifferenceDue: 0, convertedFrom: { returnId: OLD, name: "#7969-R1" } });
    expect(data.rawJson.lineItems).toEqual([{ sku: "FV2295-002-38.5" }]);
    expect(done.released).toBe(false);
    expect(done.message).toMatch(/Même étiquette.*contrôlée ok.*prévenu par mail/);
    // Same price: no discount, one mail saying it is free.
    expect(create[1].returnInput.exchangeLineItems[0].appliedDiscount).toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1);
    const mail = mockSend.mock.calls[0][0];
    expect(mail).toMatchObject({ to: "client@example.ch", subject: "Votre échange de taille – commande #7969" });
    expect(mail.textBody).toMatch(/Bonjour Léa,[\s\S]*taille 39 à la place de la taille 38\.5[\s\S]*sans frais[\s\S]*que vous avez déjà reçue/);
  });

  it("a dearer size under 20 more: offered as a discount on the new line, nothing to pay", async () => {
    shop({ price: "181.00" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValue(null);
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" });
    expect(called("returnCreate")[0][1].returnInput.exchangeLineItems[0]).toEqual({
      variantId: VARIANT_39,
      quantity: 1,
      appliedDiscount: { description: "Différence offerte (échange de taille)", value: { amount: { amount: "8.20", currencyCode: "CHF" } } },
    });
    expect(convertUpdate().data.rawJson.customerExchange).toMatchObject({ priceDifferenceDue: 0, priceOffered: 8.2, paymentRequired: false });
    expect(mockSend.mock.calls[0][0].textBody).toMatch(/nous vous offrons la différence de CHF 8\.20/);
    expect(done.message).toMatch(/8\.20 offerte/);
  });

  it("20 or more: billed after the check, the customer is told now, in his language", async () => {
    shop({ price: "216.00", locale: "de-CH" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValue(null);
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" });
    expect(called("returnCreate")[0][1].returnInput.exchangeLineItems[0].appliedDiscount).toBeUndefined();
    expect(convertUpdate().data.rawJson.customerExchange).toMatchObject({ priceDifferenceDue: 43.2, priceOffered: 0, paymentRequired: true });
    const mail = mockSend.mock.calls[0][0];
    expect(mail.subject).toBe("Ihr Grössenumtausch – Bestellung #7969");
    expect(mail.textBody).toMatch(/CHF 43\.20 mehr[\s\S]*Rechnung/);
    expect(done.message).toMatch(/paiera 43\.20/);
  });

  it("the SAV offers the whole difference: discount on the new line, nothing billed, said to the customer", async () => {
    shop({ price: "455.40" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValue(null);
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV", role: "sav", customerPays: 0 });
    expect(called("returnCreate")[0][1].returnInput.exchangeLineItems[0].appliedDiscount.value).toEqual({ amount: { amount: "282.60", currencyCode: "CHF" } });
    const ex = convertUpdate().data.rawJson.customerExchange;
    expect(ex).toMatchObject({ priceDifferenceDue: 0, priceOffered: 282.6, paymentRequired: false, offerChosen: true, by: "SAV" });
    expect(ex.buyByHand).toBeUndefined();
    expect(mockSend.mock.calls[0][0].textBody).toMatch(/nous vous offrons la différence de CHF 282\.60/);
    expect(done.message).toMatch(/achetée dès que[\s\S]*282\.60 offerte/);
  });

  it("a part only, bought by hand elsewhere: the rest is billed, the buyer leaves it alone", async () => {
    shop({ price: "455.40" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValue(null);
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV", role: "sav", customerPays: 40, buyByHand: true });
    expect(called("returnCreate")[0][1].returnInput.exchangeLineItems[0].appliedDiscount.value).toEqual({ amount: { amount: "242.60", currencyCode: "CHF" } });
    expect(convertUpdate().data.rawJson.customerExchange).toMatchObject({ priceDifferenceDue: 40, priceOffered: 242.6, paymentRequired: true, buyByHand: true });
    const text = mockSend.mock.calls[0][0].textBody;
    expect(text).toMatch(/il vous reste CHF 40\.00 à payer/);
    expect(text).not.toMatch(/242\.60/);
    expect(done.message).toMatch(/à acheter à la main/);
  });

  it("more than 1000 offered by the SAV: refused before anything is touched on Shopify; Théo can", async () => {
    shop({ price: "1300.00" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow());
    await expect(convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV", role: "sav", customerPays: 0 })).rejects.toThrow(/Théo/);
    expect(called("returnCancel")).toHaveLength(0);
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValue(null);
    await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "Admin", role: "admin", customerPays: 0 });
    expect(called("returnCreate")).toHaveLength(1);
  });

  it("an order paid in another currency: the offered part goes as a percentage", async () => {
    shop({ price: "181.00", currency: "EUR" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValue(null);
    await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" });
    expect(called("returnCreate")[0][1].returnInput.exchangeLineItems[0].appliedDiscount.value).toEqual({ percentage: 4.5304 });
  });

  it("the mail does not go: said to the SAV, the exchange stays", async () => {
    shop();
    mockSend.mockResolvedValue({ ok: false, provider: "postmark", to: "x", error: "Postmark HTTP 422" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValue(null);
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" });
    expect(done.message).toMatch(/Mail au client pas parti \(Postmark HTTP 422\)/);
  });

  it("no label on the old return (the customer was to buy it): a prepaid one is made and sent", async () => {
    const ret = shopReturn({ reverseFulfillmentOrders: { nodes: [{ id: "rfo", status: "OPEN", reverseDeliveries: { nodes: [] } }] } });
    shop({ ret });
    mockLabel.mockResolvedValue({ labelPublicUrl: "https://files/new.pdf", trackingNumber: "990100099", trackingUrl: "https://post/n", labelKey: "k", labelStorageUrl: "s3://b/k" });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({ returnLabelNumber: null })).mockResolvedValueOnce(null);
    const done = await convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV", publicBaseUrl: "https://app" });
    expect(called("reverseDeliveryCreateWithShipping")[0][1]).toMatchObject({ labelFileUrl: "https://files/new.pdf", trackingNumber: "990100099", notifyCustomer: true });
    expect(convertUpdate().data).toMatchObject({ returnLabelNumber: "990100099", labelKey: "k" });
    expect(mockSend.mock.calls[0][0].textBody).toMatch(/que vous recevez par un mail séparé/);
    expect(done.message).toMatch(/Étiquette prépayée envoyée/);
  });

  it("refuses a refunded file or one already an exchange, before touching the shop", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({ localStatus: "completed" }, { opsRefund: { amount: "10" } }));
    await expect(convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" })).rejects.toThrow(/plus ouvert/);
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({}, exchangeRaw()));
    await expect(convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" })).rejects.toThrow(/déjà un échange/);
    expect(gql).not.toHaveBeenCalled();
  });

  it("an order delivered in the EU: no exchange (customs again, no Post label from there), nothing is touched on the shop", async () => {
    const base = shopReturn();
    const euReturn = shopReturn({ order: { ...(base.order as Record<string, unknown>), shippingAddress: { countryCodeV2: "DE" } } });
    shop({ ret: euReturn });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow()).mockResolvedValueOnce(fileRow());
    await expect(exchangeOptions("f1")).rejects.toThrow(/livrée dans l'UE/);
    await expect(convertReturnToExchange({ fileId: "f1", variantId: VARIANT_39, by: "SAV" })).rejects.toThrow(/livrée dans l'UE/);
    expect(called("returnCancel")).toHaveLength(0);
    expect(called("returnCreate")).toHaveLength(0);
    expect(mockLabel).not.toHaveBeenCalled();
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

  it("an offered difference leaving a few cents (other currency): released, never invoiced", async () => {
    shopFor(null, "0.03");
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce(fileRow({ externalReturnId: NEW, localStatus: "inspected" }, { ...exchangeRaw("waiting_return", { priceOffered: 8.2 }), opsInspection: { condition: "ok" } }));
    const done = await releaseExchange({ fileId: "f1", by: "Logistique" });
    expect(done.state).toBe("released");
    expect(called("orderInvoiceSend")).toHaveLength(0);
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

  const held = (id: string, ...reasons: string[]) => ({ id, status: "ON_HOLD", fulfillmentHolds: reasons.map((reason) => ({ reason })) });

  it("paid: the hold Shopify left on the new article is lifted before the buyer gets it (#8058)", async () => {
    const paid = fileRow({ externalReturnId: NEW, localStatus: "completed" }, exchangeRaw("awaiting_payment"));
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([paid]);
    shop({ outstanding: "0.00", holdsDown: true });
    expect((await sweepExchanges()).paid).toEqual([]);
    expect(prismaMock.marketplaceReturn.update).not.toHaveBeenCalled();

    shop({ outstanding: "0.00", holds: [{ id: "fo1", status: "IN_PROGRESS", fulfillmentHolds: [] }, held("fo2", "AWAITING_PAYMENT"), held("fo3", "AWAITING_PAYMENT", "HIGH_RISK_OF_FRAUD")] });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce({ rawJson: paid.rawJson, auditLogJson: [] });
    expect((await sweepExchanges()).paid).toEqual(["#7969"]);
    expect(called("fulfillmentOrderReleaseHold").map(([, v]) => v)).toEqual([{ id: "fo2" }]);
    expect(lastUpdate().data.rawJson.customerExchange).toMatchObject({ state: "released", holdClearedAt: expect.any(String) });
  });

  it("handed over before the holds were lifted: lifted once, and read again by the buyer", async () => {
    const stuck = fileRow({ externalReturnId: NEW, localStatus: "completed" }, exchangeRaw("released", { releasedAt: "2026-12-25T18:06:56Z" }));
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([stuck]);
    shop({ outstanding: "0.00", holds: [held("fo2", "AWAITING_PAYMENT")] });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce({ rawJson: stuck.rawJson, auditLogJson: [] });
    expect((await sweepExchanges()).lifted).toEqual(["#7969"]);
    const ex = lastUpdate().data.rawJson.customerExchange;
    expect(ex.releasedAt > "2026-12-25T18:06:56Z").toBe(true);

    prismaMock.marketplaceReturn.findMany.mockResolvedValue([fileRow({}, { customerExchange: ex })]);
    expect((await sweepExchanges()).lifted).toEqual([]);
    expect(called("fulfillmentOrderReleaseHold")).toHaveLength(1);
  });

  it("still not bought a day after the hand-over: one alert, in the daytime, never for what is bought or from our stock", async () => {
    const LINE = "gid://shopify/LineItem/77";
    const row = fileRow({ localStatus: "completed" }, exchangeRaw("released", { releasedAt: "2026-12-25T10:00:00Z", holdClearedAt: "2026-12-25T10:00:00Z", newLineItemIds: [LINE] }));
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([row]);
    shop();
    prismaMock.orderBookUnit.findMany.mockResolvedValue([{ lineRef: LINE }]);
    await sweepExchanges("auto", new Date("2026-12-26T08:30:00Z")); // 22 h 30
    await sweepExchanges("auto", new Date("2026-12-26T21:00:00Z")); // 22:00 in Zurich
    expect(ntfy).not.toHaveBeenCalled();
    await sweepExchanges("auto", new Date("2026-12-26T11:00:00Z"));
    expect(ntfy).toHaveBeenCalledTimes(1);
    expect(ntfy.mock.calls[0][0]).toMatchObject({ title: "Échange #7969 : pas encore acheté", dedupeKey: "exchange-not-bought:f1" });
    prismaMock.orderBookUnit.findMany.mockResolvedValue([]);
    await sweepExchanges("auto", new Date("2026-12-26T12:00:00Z"));
    expect(ntfy).toHaveBeenCalledTimes(1);
  });

  it("still something to pay on the order: the hold stays", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([fileRow({}, exchangeRaw("released", { releasedAt: "2026-12-25T18:06:56Z" }))]);
    shop({ outstanding: "25.00", holds: [held("fo2", "AWAITING_PAYMENT")] });
    expect((await sweepExchanges()).lifted).toEqual([]);
    expect(called("fulfillmentOrderReleaseHold")).toHaveLength(0);
  });

  it("an unpaid difference: the invoice goes again after 3 and 7 days, in the daytime, then never", async () => {
    const processedAt = "2026-12-10T09:00:00Z";
    const unpaid = (reminders: unknown[] = []) => fileRow({ externalReturnId: NEW, localStatus: "completed" }, exchangeRaw("awaiting_payment", { processedAt, reminders }));
    shop({ outstanding: "43.20", locale: "de-CH" });
    const day = (d: string) => new Date(d);

    prismaMock.marketplaceReturn.findMany.mockResolvedValue([unpaid()]);
    expect((await sweepExchanges("auto", day("2026-12-12T10:00:00Z"))).reminded).toEqual([]); // 2 days
    expect((await sweepExchanges("auto", day("2026-12-13T21:00:00Z"))).reminded).toEqual([]); // 3 days, 22:00 in Zurich
    prismaMock.marketplaceReturn.findUnique.mockResolvedValueOnce({ rawJson: unpaid().rawJson, auditLogJson: [] });
    expect((await sweepExchanges("auto", day("2026-12-13T10:00:00Z"))).reminded).toEqual(["#7969"]);
    expect(called("orderInvoiceSend")[0][1]).toMatchObject({ id: "gid://shopify/Order/1", email: { to: "client@example.ch", customMessage: expect.stringMatching(/^Erinnerung/) } });
    expect(lastUpdate().data.rawJson.customerExchange.reminders).toHaveLength(1);

    prismaMock.marketplaceReturn.findMany.mockResolvedValue([unpaid([{ at: "x", ok: true }])]);
    expect((await sweepExchanges("auto", day("2026-12-15T10:00:00Z"))).reminded).toEqual([]); // 5 days: second one waits for day 7
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([unpaid([{ at: "x", ok: true }, { at: "y", ok: true }])]);
    expect((await sweepExchanges("auto", day("2026-12-30T10:00:00Z"))).reminded).toEqual([]);
    expect(called("orderInvoiceSend")).toHaveLength(1);
  });
});
