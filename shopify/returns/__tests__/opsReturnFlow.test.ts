import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, mockShopifyGraphQL, mockRestock, mockApplyMatches, mockIntake } = vi.hoisted(() => ({
  prismaMock: {
    marketplaceReturn: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
  },
  mockShopifyGraphQL: vi.fn(),
  mockRestock: vi.fn(),
  mockApplyMatches: vi.fn(),
  mockIntake: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: (...a: any[]) => mockShopifyGraphQL(...a) }));
vi.mock("@/shopify/returns/restockOnReceipt", () => ({ restockShopifyReturnOnReceipt: (...a: any[]) => mockRestock(...a) }));
vi.mock("@/shopify/returns/returnPairs", () => ({
  resolveReturnPairs: async (lines: any[]) =>
    lines.map((l: any, i: number) => ({ key: `${i}:0`, sku: l.sku, gtin: "0194955123456", name: "Air Max", sizeLabel: "42.5", styleCode: null, imageUrl: null, problem: null })),
}));
vi.mock("@/shopify/returns/applyReturnToOrderMatch", () => ({ applyShopifyReturnToOrderMatches: (...a: any[]) => mockApplyMatches(...a) }));
vi.mock("@/shopify/localStock/intakeFromReturnReceipt", () => ({ intakeLocalStockLotsFromReturnReceipt: (...a: any[]) => mockIntake(...a) }));

import {
  allocateOriginalRefund,
  fetchOrderPayment,
  inspectShopifyReturn,
  refundShopifyReturn,
  suggestedRefund,
} from "../opsReturnFlow";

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
  mockRestock.mockResolvedValue({ ok: true, lines: [{ sku: "SKU-1", quantity: 1, status: "restocked" }] });
  mockApplyMatches.mockResolvedValue({ updatedMatchIds: ["m1"], skipped: [] });
  mockIntake.mockResolvedValue({ created: 1, skipped: 0, warnings: [], lotIds: ["l1"] });
});

describe("inspectShopifyReturn", () => {
  it("sends an ok pair to the warehouse only (no Shopify +1) and hands the return to SAV", async () => {
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(row());
    const res = await inspectShopifyReturn({ id: "r1", condition: "ok", boxOk: true, note: "", by: "Logistique" });
    expect(res).toMatchObject({ ok: true, restocked: true, pairs: [{ key: "0:0", gtin: "0194955123456" }] });
    expect(mockRestock).not.toHaveBeenCalled();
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
    expect(mockRestock).not.toHaveBeenCalled();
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
    expect(mockRestock).not.toHaveBeenCalled();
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
