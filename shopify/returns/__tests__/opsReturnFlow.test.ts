import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, mockShopifyGraphQL, mockApplyMatches, mockIntake, mockOpenTask, mockCloseTasks } = vi.hoisted(() => ({
  prismaMock: {
    marketplaceReturn: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
  },
  mockShopifyGraphQL: vi.fn(),
  mockApplyMatches: vi.fn(),
  mockIntake: vi.fn(),
  mockOpenTask: vi.fn(),
  mockCloseTasks: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: (...a: any[]) => mockShopifyGraphQL(...a) }));
vi.mock("@/shopify/returns/returnPairs", () => ({
  resolveReturnPairs: async (lines: any[]) =>
    lines.map((l: any, i: number) => ({ key: `${i}:0`, sku: l.sku, gtin: "0194955123456", name: "Air Max", sizeLabel: "42.5", styleCode: null, imageUrl: null, problem: null })),
}));
vi.mock("@/shopify/returns/applyReturnToOrderMatch", () => ({ applyShopifyReturnToOrderMatches: (...a: any[]) => mockApplyMatches(...a) }));
vi.mock("@/lib/sav/tasks", () => ({
  openReturnDecisionTask: (...a: any[]) => mockOpenTask(...a),
  closeReturnTasksForFile: (...a: any[]) => mockCloseTasks(...a),
}));
vi.mock("@/shopify/localStock/intakeFromReturnReceipt", () => ({ intakeLocalStockLotsFromReturnReceipt: (...a: any[]) => mockIntake(...a) }));

import {
  allocateOriginalRefund,
  fetchOrderPayment,
  inspectShopifyReturn,
  pairsFromMarketplaceRow,
  refundShopifyReturn,
  refuseShopifyReturn,
  returnTaskQuote,
  suggestedRefund,
} from "../opsReturnFlow";

describe("returnTaskQuote (what the return task shows before the sheet opens)", () => {
  it("quotes a Shopify file by the rule, our fault without fee, an undelivered parcel in full on the card only", () => {
    const base = { platform: "shopify", returnAmount: 150, returnReasonCode: "SIZE_CHANGE", currency: "CHF", externalReturnId: "gid://shopify/Return/1", rawJson: { order: { countryCode: "CH" } } };
    expect(returnTaskQuote(base)).toEqual({ currency: "CHF", gross: 150, card: 142.5, storeCredit: 157.5, fullRefund: false });
    expect(returnTaskQuote({ ...base, rawJson: { order: { countryCode: "FR" } } })).toMatchObject({ card: 150, fullRefund: true });
    expect(returnTaskQuote({ ...base, returnReasonCode: "DEFECTIVE_ITEM" })).toEqual({ currency: "CHF", gross: 150, card: 150, storeCredit: 157.5, fullRefund: true });
    expect(returnTaskQuote({ ...base, externalReturnId: "undeliverable:99601", returnReasonCode: "UNDELIVERABLE" })).toEqual({ currency: "CHF", gross: 150, card: 150, storeCredit: null, fullRefund: true });
    expect(returnTaskQuote({ ...base, returnAmount: 0 })).toBeNull();
    expect(returnTaskQuote({ ...base, platform: "galaxus" })).toBeNull();
  });
});

const LINE = { id: "gid://shopify/ReturnLineItem/1", quantity: 1, sku: "SKU-1", unitAmount: 126, restockingFeePercent: 10 };

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "r1",
    platform: "shopify",
    externalReturnId: "gid://shopify/Return/9",
    externalOrderId: "#7965",
    returnReasonCode: "SIZE_TOO_SMALL",
    localStatus: "pending_receipt",
    returnAmount: 126,
    currency: "CHF",
    rawJson: { lineItems: [LINE] },
    auditLogJson: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT", undefined);
  prismaMock.marketplaceReturn.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.marketplaceReturn.update.mockResolvedValue({});
  mockApplyMatches.mockResolvedValue({ updatedMatchIds: ["m1"], skipped: [] });
  mockIntake.mockResolvedValue({ created: 1, skipped: 0, warnings: [], lotIds: ["l1"] });
  mockOpenTask.mockResolvedValue({ id: "t1", title: "Retour reçu" });
  mockCloseTasks.mockResolvedValue(1);
});

describe("inspectShopifyReturn", () => {
  it("sends an ok pair to the warehouse only (no Shopify +1) and hands the return to SAV", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row());
    const res = await inspectShopifyReturn({ id: "r1", condition: "ok", boxOk: true, note: "", by: "Logistique" });
    expect(res).toMatchObject({ ok: true, restocked: true, pairs: [{ key: "0:0", gtin: "0194955123456" }] });
    expect(mockIntake).not.toHaveBeenCalled();
    expect(mockApplyMatches).toHaveBeenCalledOnce();
    const data = prismaMock.marketplaceReturn.update.mock.calls.at(-1)?.[0].data;
    expect(data.localStatus).toBe("inspected");
    expect(data.rawJson.opsInspection).toMatchObject({ condition: "ok", restocked: true });
    expect(mockShopifyGraphQL).not.toHaveBeenCalled();
  });

  it("keeps a damaged pair out of stock", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row());
    const res = await inspectShopifyReturn({ id: "r1", condition: "damaged", boxOk: false, note: "Semelle décollée", by: "Logistique" });
    expect(res).toMatchObject({ restocked: false });
    expect(mockIntake).not.toHaveBeenCalled();
  });

  it("requires a note when the pair is not ok", async () => {
    await expect(
      inspectShopifyReturn({ id: "r1", condition: "worn", boxOk: true, note: " ", by: "Logistique" })
    ).rejects.toThrow(/Décris/);
  });

  it("refuses a return that is not awaiting a parcel", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row({ localStatus: "completed" }));
    await expect(
      inspectShopifyReturn({ id: "r1", condition: "ok", boxOk: true, note: "", by: "Logistique" })
    ).rejects.toThrow(/n'attend pas/);
  });

  it("refuses when another action claimed the row first", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row());
    prismaMock.marketplaceReturn.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      inspectShopifyReturn({ id: "r1", condition: "ok", boxOk: true, note: "", by: "Logistique" })
    ).rejects.toThrow(/changé d'état/);
  });
});

describe("refundShopifyReturn", () => {
  function shopifyOk() {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("OpsReturnProcess")) return { data: { returnProcess: { return: { status: "CLOSED" }, userErrors: [] } } };
      if (query.includes("OpsOrderTransactions")) {
        return {
          data: {
            orders: {
              edges: [
                {
                  node: {
                    transactions: [
                      { id: "gid://shopify/OrderTransaction/1", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: { shopMoney: { amount: "113.40", currencyCode: "CHF" } } },
                    ],
                  },
                },
              ],
            },
          },
        };
      }
      throw new Error(`unexpected ${query.slice(0, 40)}`);
    });
  }

  it("issues store credit for the suggested amount", async () => {
    shopifyOk();
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row({ localStatus: "inspected", rawJson: { lineItems: [LINE], orderMatchApply: {} } }));
    await refundShopifyReturn({ id: "r1", method: "store_credit", amount: 113.4, reason: "", by: "SAV" });
    const input = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("OpsReturnProcess"))?.[1].input;
    expect(input.financialTransfer.issueRefund.refundMethods[0].storeCreditRefund.amount).toEqual({ amount: "113.40", currencyCode: "CHF" });
    const data = prismaMock.marketplaceReturn.update.mock.calls.at(-1)?.[0].data;
    expect(data.localStatus).toBe("completed");
    expect(data.rawJson.opsRefund).toMatchObject({ method: "store_credit", amount: "113.40", correction: null });
  });

  it("requires a reason when the amount is corrected", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row({ localStatus: "inspected" }));
    await expect(
      refundShopifyReturn({ id: "r1", method: "store_credit", amount: 126, reason: "", by: "SAV" })
    ).rejects.toThrow(/pourquoi/i);
  });

  it("refunds the original payment against the order charge", async () => {
    shopifyOk();
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row({ localStatus: "inspected", rawJson: { lineItems: [LINE], orderMatchApply: {} } }));
    await refundShopifyReturn({ id: "r1", method: "original", amount: 113.4, reason: "", by: "SAV" });
    const input = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("OpsReturnProcess"))?.[1].input;
    expect(input.financialTransfer.issueRefund.orderTransactions).toEqual([
      { parentId: "gid://shopify/OrderTransaction/1", transactionAmount: { amount: "113.40", currencyCode: "CHF" } },
    ]);
  });

  it("refuses an original refund above what the customer paid", async () => {
    shopifyOk();
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row({ localStatus: "inspected" }));
    await expect(
      refundShopifyReturn({ id: "r1", method: "original", amount: 126, reason: "sans frais", by: "SAV" })
    ).rejects.toThrow(/trop élevé/);
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });

  it("only refunds after inspection", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row({ localStatus: "pending_receipt" }));
    await expect(
      refundShopifyReturn({ id: "r1", method: "store_credit", amount: 113.4, reason: "", by: "SAV" })
    ).rejects.toThrow(/après le contrôle/);
  });
});

describe("allocateOriginalRefund", () => {
  it("splits over charges oldest first", () => {
    expect(
      allocateOriginalRefund(150, [
        { id: "a", gateway: "x", remaining: 100 },
        { id: "b", gateway: "y", remaining: 80 },
      ])
    ).toEqual({ allocations: [{ parentId: "a", amount: 100 }, { parentId: "b", amount: 50 }], uncovered: 0 });
  });
});

describe("suggestedRefund (local estimate)", () => {
  const noFeeLine = { id: "gid://shopify/ReturnLineItem/1", quantity: 1, sku: "SKU-1", unitAmount: 200, restockingFeePercent: null };

  it("deducts the 5 % rule when Shopify set no fee on the lines", () => {
    expect(suggestedRefund({ returnAmount: 200, rawJson: { lineItems: [noFeeLine] } })).toEqual({ gross: 200, fee: 10, net: 190 });
  });

  it("refunds an EU delivery in full", () => {
    expect(suggestedRefund({ returnAmount: 200, rawJson: { order: { countryCode: "FR" }, lineItems: [noFeeLine] } })).toEqual({
      gross: 200,
      fee: 0,
      net: 200,
    });
  });

  it("keeps the fee Shopify set on an older return (10 %)", () => {
    expect(suggestedRefund({ returnAmount: 126, rawJson: { lineItems: [LINE] } })).toEqual({ gross: 126, fee: 12.6, net: 113.4 });
  });

  it("follows SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT", () => {
    vi.stubEnv("SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT", "10");
    expect(suggestedRefund({ returnAmount: 200, rawJson: { order: { countryCode: "CH" }, lineItems: [noFeeLine] } })).toEqual({
      gross: 200,
      fee: 20,
      net: 180,
    });
  });
});

describe("fetchOrderPayment", () => {
  it("returns the delivery country with the payments", async () => {
    mockShopifyGraphQL.mockResolvedValue({
      data: {
        orders: {
          edges: [
            {
              node: {
                shippingAddress: { countryCodeV2: "DE" },
                transactions: [
                  { id: "t1", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: { shopMoney: { amount: "200.00", currencyCode: "CHF" } } },
                ],
              },
            },
          ],
        },
      },
    });
    await expect(fetchOrderPayment("#8001")).resolves.toMatchObject({ paid: 200, countryCode: "DE" });
    expect(String(mockShopifyGraphQL.mock.calls[0][0])).toContain("countryCodeV2");
  });

  it("leaves the country empty when Shopify has no shipping address", async () => {
    mockShopifyGraphQL.mockResolvedValue({ data: { orders: { edges: [{ node: { shippingAddress: null, transactions: [] } }] } } });
    await expect(fetchOrderPayment("8002")).resolves.toMatchObject({ countryCode: null });
  });
});

describe("one pop-up for every channel's return file", () => {
  it("opens the customer-service task of a shop return with what the desk saw", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row());
    const res = await inspectShopifyReturn({ id: "r1", condition: "worn", boxOk: false, note: "Semelle sale", by: "Logistique" });
    expect(res.savTask).toEqual({ id: "t1", title: "Retour reçu" });
    const task = mockOpenTask.mock.calls[0][0];
    expect(task).toMatchObject({ channel: "SHOPIFY", orderRef: "#7965", orderName: "#7965", marketplaceReturnId: "r1" });
    expect(task.details).toMatchObject({ seenBy: "WAREHOUSE", qcState: "QUARANTINE", condition: "USED", boxCondition: "DAMAGED", inspection: { condition: "worn", boxOk: false, note: "Semelle sale", restocked: false } });
  });

  it("controls a Decathlon file without asking Shopify, pairs read from the offer SKU", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(
      row({ platform: "decathlon", externalReturnId: "RET-1", externalOrderId: "FR-123", sku: "STX_0194955123456", productTitle: "Nike Pegasus 41", quantity: 1, rawJson: {} })
    );
    const res = await inspectShopifyReturn({ id: "r1", condition: "ok", boxOk: true, note: "", by: "Logistique" });
    expect(res).toMatchObject({ ok: true, restocked: true, platform: "decathlon", pairs: [{ key: "0:0", gtin: "0194955123456", name: "Nike Pegasus 41" }] });
    expect(mockShopifyGraphQL).not.toHaveBeenCalled();
    expect(mockApplyMatches).not.toHaveBeenCalled();
    expect(mockOpenTask.mock.calls[0][0]).toMatchObject({ channel: "DECATHLON", orderName: "FR-123", marketplaceReturnId: "r1" });
    const data = prismaMock.marketplaceReturn.update.mock.calls.at(-1)?.[0].data;
    expect(data.localStatus).toBe("inspected");
    expect(data.rawJson.warehousePairs).toHaveLength(1);
  });

  it("controls an undelivered parcel of ours from its own lines (no Shopify return behind it)", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(
      row({
        externalReturnId: "undeliverable:990012345678901234",
        rawJson: { kind: "UNDELIVERABLE", order: { name: "#7965" }, lineItems: [{ title: "Nike Pegasus 41", variantTitle: "42.5", sku: null, gtin: "0194955123456", quantity: 2 }] },
      })
    );
    const res = await inspectShopifyReturn({ id: "r1", condition: "ok", boxOk: true, note: "", by: "Logistique" });
    expect(res.pairs.map((p) => p.key)).toEqual(["0:0", "0:1"]);
    expect(mockApplyMatches).not.toHaveBeenCalled();
    expect(mockOpenTask.mock.calls[0][0].details.returnKind).toBe("SHIPMENT_CANCELLED");
  });

  it("never fails the control when the task cannot be opened", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row());
    mockOpenTask.mockRejectedValue(new Error("db down"));
    const res = await inspectShopifyReturn({ id: "r1", condition: "ok", boxOk: true, note: "", by: "Logistique" });
    expect(res).toMatchObject({ ok: true, savTask: null });
  });

  it("closes the file's task when the SAV refunds or refuses", async () => {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("OpsReturnProcess")) return { data: { returnProcess: { return: { status: "CLOSED" }, userErrors: [] } } };
      if (query.includes("OpsReturnClose")) return { data: { returnClose: { return: { status: "CLOSED" }, userErrors: [] } } };
      throw new Error(`unexpected ${query.slice(0, 40)}`);
    });
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row({ localStatus: "inspected", rawJson: { lineItems: [LINE], orderMatchApply: {} } }));
    await refundShopifyReturn({ id: "r1", method: "store_credit", amount: 113.4, reason: "", by: "SAV" });
    expect(mockCloseTasks).toHaveBeenCalledWith("r1", expect.stringMatching(/^Remboursé 113\.40 CHF en avoir/), "SAV");
    await refuseShopifyReturn({ id: "r1", reason: "Portée", by: "SAV" });
    expect(mockCloseTasks).toHaveBeenLastCalledWith("r1", "Fermé sans remboursement : Portée", "SAV");
  });
});

describe("pairsFromMarketplaceRow", () => {
  it("reads the barcode from the offer SKU, one entry per pair, and says when none can be read", () => {
    expect(pairsFromMarketplaceRow({ sku: "STX_0194955123456", productTitle: "Pegasus", quantity: 2, rawJson: {} }).map((p) => [p.key, p.gtin])).toEqual([["0:0", "0194955123456"], ["0:1", "0194955123456"]]);
    expect(pairsFromMarketplaceRow({ sku: "NER_ABC", productTitle: null, quantity: 1, rawJson: {} })[0]).toMatchObject({ gtin: null, name: "NER_ABC", problem: expect.stringMatching(/Code-barres inconnu/) });
  });
});
