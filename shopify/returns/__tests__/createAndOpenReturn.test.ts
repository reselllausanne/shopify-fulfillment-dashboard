import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockShopifyGraphQL, prismaMock, mockGenerateShopifyReturnLabel, mockSendReturnMail } = vi.hoisted(() => ({
  mockShopifyGraphQL: vi.fn(),
  mockSendReturnMail: vi.fn().mockResolvedValue({ sent: false, reason: "test" }),
  prismaMock: {
    marketplaceReturn: {
      upsert: vi.fn(),
    },
  },
  mockGenerateShopifyReturnLabel: vi.fn(),
}));

vi.mock("@/lib/shopifyAdmin", () => ({
  shopifyGraphQL: (...args: any[]) => mockShopifyGraphQL(...args),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("@/shopify/returns/label", () => ({
  generateShopifyReturnLabel: (...args: any[]) => mockGenerateShopifyReturnLabel(...args),
  frankingLicenseForLabelMode: (mode: string) => {
    if (mode !== "standard_license") return undefined;
    const standard = String(process.env.SWISS_POST_FRANKING_LICENSE || "").trim();
    if (!standard) throw new Error("SWISS_POST_FRANKING_LICENSE is not set");
    return standard;
  },
}));

// The customer mail never leaves in tests: the sender is a mock (builders stay real).
vi.mock("@/lib/sav/returnMail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sav/returnMail")>()),
  sendReturnMail: (...args: any[]) => mockSendReturnMail(...args),
}));

import {
  ShopifyReturnRequestError,
  createAndOpenReturnFromFormData,
  getReturnableItemsForOrder,
  getReturnableItemsForOrderAdmin,
  mapFormReasonToShopify,
  normalizeOrderNumber,
} from "../createAndOpenReturn";

function setupHappyPathGraphqlMocks(
  opts: {
    restockingFee?: unknown;
    countryCode?: string | null;
    expectedReason?: string;
    presentment?: { amount: string; currencyCode: string } | "fails";
    /** The parcel of the line: when it left and, if Shopify knows it, when it was delivered. */
    parcel?: { createdAt: string; deliveredAt?: string | null };
    /** More on the order line (price, sale marks). */
    lineItem?: Record<string, unknown>;
  } = {}
) {
  const expectedFee = "restockingFee" in opts ? opts.restockingFee : undefined;
  mockGenerateShopifyReturnLabel.mockResolvedValue({
    labelKey: "abc123.pdf",
    labelPublicUrl: "https://solution.resell-lausanne.ch/api/shopify/returns/label/abc123.pdf",
    trackingNumber: "99.6000.1234.5678.90",
    trackingUrl: "https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.6000.1234.5678.90",
    filePath: "/tmp/abc123.pdf",
    mimeType: "application/pdf",
    swissResponse: { ok: true },
  });

  mockShopifyGraphQL.mockImplementation(async (query: string, variables: any) => {
    if (query.includes("query OrderLookupForReturn")) {
      return {
        data: {
          orders: {
            edges: [
              {
                node: {
                  id: "gid://shopify/Order/1",
                  name: "#1234",
                  email: "customer@example.com",
                  customer: {
                    id: "gid://shopify/Customer/1",
                    email: "customer@example.com",
                    defaultEmailAddress: { emailAddress: "customer@example.com" },
                  },
                  shippingAddress: opts.countryCode === undefined ? null : { countryCodeV2: opts.countryCode },
                  // The currency the customer paid in (the lines carry the shop's, CHF).
                  ...(opts.presentment ? { presentmentCurrencyCode: opts.presentment === "fails" ? "EUR" : opts.presentment.currencyCode } : {}),
                  ...(opts.parcel
                    ? { fulfillments: [{ id: "gid://shopify/Fulfillment/5", createdAt: opts.parcel.createdAt, deliveredAt: opts.parcel.deliveredAt ?? null, fulfillmentLineItems: { edges: [{ node: { id: "gid://shopify/FulfillmentLineItem/77" } }] } }] }
                    : {}),
                },
              },
            ],
          },
        },
      };
    }
    if (query.includes("query PresentmentUnitPricesForReturn")) {
      if (!opts.presentment || opts.presentment === "fails") throw new Error("Shopify HTTP 502");
      return { data: { order: { lineItems: { nodes: [{ id: "gid://shopify/LineItem/91", discountedUnitPriceAfterAllDiscountsSet: { presentmentMoney: opts.presentment } }] } } } };
    }
    if (query.includes("query ReturnableFulfillmentsForOrder")) {
      return {
        data: {
          returnableFulfillments: {
            edges: [
              {
                node: {
                  returnableFulfillmentLineItems: {
                    edges: [
                      {
                        node: {
                          quantity: 2,
                          fulfillmentLineItem: {
                            id: "gid://shopify/FulfillmentLineItem/77",
                            lineItem: {
                              id: "gid://shopify/LineItem/91",
                              title: "Nike Dunk",
                              sku: "SKU-1",
                              originalUnitPriceSet: {
                                shopMoney: {
                                  amount: "100.00",
                                  currencyCode: "CHF",
                                },
                              },
                              ...opts.lineItem,
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      };
    }
    if (query.includes("mutation ReturnRequestCreate")) {
      expect(variables.input.returnLineItems[0].returnReason).toBe(opts.expectedReason ?? "SIZE_TOO_SMALL");
      expect(variables.input.returnLineItems[0].restockingFee).toEqual(expectedFee);
      return {
        data: {
          returnRequest: {
            return: {
              id: "gid://shopify/Return/12",
              name: "#1234-R1",
              status: "REQUESTED",
              createdAt: "2026-12-01T08:00:00Z",
              order: { id: "gid://shopify/Order/1", name: "#1234" },
            },
            userErrors: [],
          },
        },
      };
    }
    if (query.includes("mutation ReturnApproveRequest")) {
      return {
        data: {
          returnApproveRequest: {
            return: {
              id: "gid://shopify/Return/12",
              name: "#1234-R1",
              status: "OPEN",
              reverseFulfillmentOrders: {
                edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/44" } }],
              },
              order: {
                id: "gid://shopify/Order/1",
                name: "#1234",
                customer: {
                  id: "gid://shopify/Customer/1",
                  email: "customer@example.com",
                },
              },
            },
            userErrors: [],
          },
        },
      };
    }
    if (query.includes("query ReturnLineItemsForReceipt")) {
      return {
        data: {
          return: {
            returnLineItems: {
              edges: [
                {
                  node: {
                    __typename: "ReturnLineItem",
                    id: "gid://shopify/ReturnLineItem/1",
                    quantity: 1,
                    restockingFee: {
                      percentage: 5,
                      amountSet: {
                        shopMoney: { amount: "5.00", currencyCode: "CHF" },
                      },
                    },
                    fulfillmentLineItem: {
                      lineItem: {
                        title: "Nike Dunk",
                        sku: "SKU-1",
                        originalUnitPriceSet: {
                          shopMoney: { amount: "100.00", currencyCode: "CHF" },
                        },
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      };
    }
    if (query.includes("mutation CreateReverseDeliveryWithExternalLabel")) {
      return {
        data: {
          reverseDeliveryCreateWithShipping: {
            reverseDelivery: {
              id: "gid://shopify/ReverseDelivery/8",
              deliverable: {
                label: {
                  publicFileUrl:
                    "https://solution.resell-lausanne.ch/api/shopify/returns/label/abc123.pdf",
                },
                tracking: {
                  number: "99.6000.1234.5678.90",
                  url: "https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.6000.1234.5678.90",
                },
              },
            },
            userErrors: [],
          },
        },
      };
    }
    throw new Error(`Unexpected query: ${query.slice(0, 60)}`);
  });
}

describe("createAndOpenReturnFromFormData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A local .env must not change the default fee these tests expect.
    vi.unstubAllEnvs();
    vi.stubEnv("SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT", undefined);
  });

  it("normalizes order number and reason mapping", () => {
    expect(normalizeOrderNumber("1234")).toBe("#1234");
    expect(normalizeOrderNumber("#999")).toBe("#999");
    expect(mapFormReasonToShopify("WRONG_SIZE")).toBe("SIZE_TOO_SMALL");
    expect(mapFormReasonToShopify("SIZE_CHANGE")).toBe("SIZE_TOO_SMALL");
    expect(mapFormReasonToShopify("WRONG_ITEM")).toBe("WRONG_ITEM");
    expect(mapFormReasonToShopify("WRONG_ITEM_RECEIVED")).toBe("WRONG_ITEM");
    expect(mapFormReasonToShopify("DAMAGED")).toBe("DEFECTIVE");
    expect(mapFormReasonToShopify("DEFECTIVE_ITEM")).toBe("DEFECTIVE");
    expect(mapFormReasonToShopify("CHANGE_OF_MIND")).toBe("UNWANTED");
    expect(mapFormReasonToShopify("NON_CONFORMITY")).toBe("NOT_AS_DESCRIBED");
    expect(mapFormReasonToShopify("SIZE_TOO_LARGE")).toBe("SIZE_TOO_LARGE");
    expect(mapFormReasonToShopify("STYLE")).toBe("STYLE");
    expect(mapFormReasonToShopify("COLOR")).toBe("COLOR");
    expect(mapFormReasonToShopify("OTHER")).toBe("OTHER");
    expect(mapFormReasonToShopify("RANDOM")).toBe("OTHER");
  });

  it("throws INVALID_ORDER_NUMBER for bare digits", async () => {
    await expect(
      createAndOpenReturnFromFormData({
        orderNumber: "6141",
        reason: "OTHER",
        details: "test",
      })
    ).rejects.toMatchObject({ code: "INVALID_ORDER_NUMBER" });
  });

  it("throws EMAIL_MISMATCH when order email differs", async () => {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query OrderLookupForReturn")) {
        return {
          data: {
            orders: {
              edges: [
                {
                  node: {
                    id: "gid://shopify/Order/1",
                    name: "#1234",
                    email: "another@example.com",
                    customer: {
                      id: "gid://shopify/Customer/1",
                      email: "another@example.com",
                      defaultEmailAddress: { emailAddress: "another@example.com" },
                    },
                  },
                },
              ],
            },
          },
        };
      }
      throw new Error("Unexpected query");
    });

    await expect(
      createAndOpenReturnFromFormData({
        orderNumber: "#1234",
        email: "customer@example.com",
        reason: "OTHER",
        details: "need return",
      })
    ).rejects.toMatchObject({ code: "EMAIL_MISMATCH" });
  });

  it("throws NO_RETURNABLE_ITEMS when no returnable lines", async () => {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query OrderLookupForReturn")) {
        return {
          data: {
            orders: {
              edges: [
                {
                  node: {
                    id: "gid://shopify/Order/1",
                    name: "#1234",
                    email: "customer@example.com",
                    customer: {
                      id: "gid://shopify/Customer/1",
                      email: "customer@example.com",
                      defaultEmailAddress: { emailAddress: "customer@example.com" },
                    },
                  },
                },
              ],
            },
          },
        };
      }
      if (query.includes("query ReturnableFulfillmentsForOrder")) {
        return {
          data: {
            returnableFulfillments: { edges: [] },
          },
        };
      }
      throw new Error("Unexpected query");
    });

    await expect(
      createAndOpenReturnFromFormData({
        orderNumber: "#1234",
        email: "customer@example.com",
        reason: "OTHER",
        details: "need return",
      })
    ).rejects.toMatchObject({ code: "NO_RETURNABLE_ITEMS" });
  });

  it("RETURN_ALREADY_IN_PROGRESS when every line is already in a return (customer request or SAV opened), staff too", async () => {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query OrderLookupForReturn")) {
        return {
          data: {
            orders: {
              edges: [
                {
                  node: {
                    id: "gid://shopify/Order/1",
                    name: "#1234",
                    email: "customer@example.com",
                    customer: { id: "gid://shopify/Customer/1", email: "customer@example.com" },
                  },
                },
              ],
            },
          },
        };
      }
      if (query.includes("query ReturnableFulfillmentsForOrder")) {
        return { data: { returnableFulfillments: { edges: [] } } };
      }
      if (query.includes("query ActiveReturnsOnOrder")) {
        return {
          data: {
            order: {
              returns: {
                edges: [
                  { node: { id: "gid://shopify/Return/5", name: "#1234-R1", status: "REQUESTED" } },
                  { node: { id: "gid://shopify/Return/4", name: "#1234-R0", status: "CLOSED" } },
                ],
              },
            },
          },
        };
      }
      throw new Error("Unexpected query");
    });

    await expect(
      createAndOpenReturnFromFormData({
        orderNumber: "#1234",
        email: "customer@example.com",
        reason: "OTHER",
        details: "again",
      })
    ).rejects.toMatchObject({ code: "RETURN_ALREADY_IN_PROGRESS", details: { returns: [{ name: "#1234-R1" }] } });

    // The SAV staff form must not open a second return over the customer's pending request.
    await expect(
      createAndOpenReturnFromFormData(
        { orderNumber: "#1234", reason: "OTHER", details: "" },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true }
      )
    ).rejects.toMatchObject({ code: "RETURN_ALREADY_IN_PROGRESS" });
  });

  it("creates and approves return then upserts marketplace return row", async () => {
    setupHappyPathGraphqlMocks();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    const result = await createAndOpenReturnFromFormData({
      orderNumber: "#1234",
      reason: "WRONG_SIZE",
      details: "Too small",
    }, { publicBaseUrl: "https://solution.resell-lausanne.ch" });

    expect(result).toMatchObject({
      success: true,
      returnId: "gid://shopify/Return/12",
      status: "OPEN",
      orderId: "gid://shopify/Order/1",
      returnTrackingNumber: "99.6000.1234.5678.90",
    });

    expect(prismaMock.marketplaceReturn.upsert).toHaveBeenCalledTimes(1);
    const upsertPayload = prismaMock.marketplaceReturn.upsert.mock.calls[0][0];
    expect(upsertPayload.where).toEqual({
      platform_externalReturnId: {
        platform: "shopify",
        externalReturnId: "gid://shopify/Return/12",
      },
    });
    expect(upsertPayload.create.returnAmount).toBe(200);
    expect(upsertPayload.create.currency).toBe("CHF");
    expect(upsertPayload.create.returnReasonCode).toBe("WRONG_SIZE");
    expect(upsertPayload.create.miraklStatus).toBe("OPEN");
    expect(upsertPayload.create.returnLabelNumber).toBe("99.6000.1234.5678.90");
    expect(upsertPayload.create.processStep).toBe("pending");
  });

  it("keeps a file when the label fails after Shopify opened the return, so it is never invisible", async () => {
    setupHappyPathGraphqlMocks();
    mockGenerateShopifyReturnLabel.mockRejectedValue(new Error("Swiss Post 503"));
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await expect(
      createAndOpenReturnFromFormData({ orderNumber: "#1234", reason: "WRONG_SIZE", details: "Too small" }, { publicBaseUrl: "https://x" }),
    ).rejects.toThrow(/Swiss Post 503/);

    expect(prismaMock.marketplaceReturn.upsert).toHaveBeenCalledTimes(1);
    const payload = prismaMock.marketplaceReturn.upsert.mock.calls[0][0];
    expect(payload.where.platform_externalReturnId.externalReturnId).toBe("gid://shopify/Return/12");
    expect(payload.create.localStatus).toBe("pending_receipt");
    expect(payload.create.failureMessage).toMatch(/ouvert sur Shopify mais pas terminé : Swiss Post 503/);
    expect(payload.create.auditLogJson[0]).toMatchObject({ step: "shopify_return_open_incomplete", ok: false });
  });

  it("stores the Shopify request date with the return (the approve payload has none)", async () => {
    setupHappyPathGraphqlMocks();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await createAndOpenReturnFromFormData(
      { orderNumber: "#1234", reason: "WRONG_SIZE", details: "Too small" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch" }
    );

    const requestCall = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnRequestCreate"));
    expect(String(requestCall?.[0])).toMatch(/\bcreatedAt\b/);
    const upsertPayload = prismaMock.marketplaceReturn.upsert.mock.calls[0][0];
    for (const fields of [upsertPayload.create, upsertPayload.update]) {
      expect(fields.rawJson.return).toMatchObject({
        id: "gid://shopify/Return/12",
        status: "OPEN",
        createdAt: "2026-12-01T08:00:00Z",
      });
    }
  });

  it("creates return for selected subset item quantity only", async () => {
    setupHappyPathGraphqlMocks();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await createAndOpenReturnFromFormData(
      {
        orderNumber: "#1234",
        reason: "WRONG_SIZE",
        details: "Only one pair",
        items: [
          {
            fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/77",
            quantity: 1,
          },
        ],
      },
      { publicBaseUrl: "https://solution.resell-lausanne.ch" }
    );

    const returnRequestCall = mockShopifyGraphQL.mock.calls.find((call) =>
      String(call[0]).includes("mutation ReturnRequestCreate")
    );
    expect(returnRequestCall?.[1]?.input?.returnLineItems?.[0]?.quantity).toBe(1);
    expect(returnRequestCall?.[1]?.input?.returnLineItems?.[0]?.restockingFee).toBeUndefined();

    const upsertPayload = prismaMock.marketplaceReturn.upsert.mock.calls[0][0];
    expect(upsertPayload.create.returnAmount).toBe(100);
    expect(upsertPayload.create.quantity).toBe(1);
  });

  it("throws ITEM_NOT_RETURNABLE when selected item does not match order returnable lines", async () => {
    setupHappyPathGraphqlMocks();
    await expect(
      createAndOpenReturnFromFormData(
        {
          orderNumber: "#1234",
          reason: "OTHER",
          details: "Unknown line",
          items: [
            {
              fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/99999",
              quantity: 1,
            },
          ],
        },
        { publicBaseUrl: "https://solution.resell-lausanne.ch" }
      )
    ).rejects.toMatchObject({ code: "ITEM_NOT_RETURNABLE" });
  });

  it("throws SHOPIFY_USER_ERROR when returnRequest returns userErrors", async () => {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query OrderLookupForReturn")) {
        return {
          data: {
            orders: {
              edges: [
                {
                  node: {
                    id: "gid://shopify/Order/1",
                    name: "#1234",
                    email: "customer@example.com",
                    customer: {
                      id: "gid://shopify/Customer/1",
                      email: "customer@example.com",
                      defaultEmailAddress: { emailAddress: "customer@example.com" },
                    },
                  },
                },
              ],
            },
          },
        };
      }
      if (query.includes("query ReturnableFulfillmentsForOrder")) {
        return {
          data: {
            returnableFulfillments: {
              edges: [
                {
                  node: {
                    returnableFulfillmentLineItems: {
                      edges: [
                        {
                          node: {
                            quantity: 1,
                            fulfillmentLineItem: {
                              id: "gid://shopify/FulfillmentLineItem/7",
                              lineItem: {
                                id: "gid://shopify/LineItem/1",
                                title: "Item",
                                sku: "SKU",
                                originalUnitPriceSet: {
                                  shopMoney: {
                                    amount: "10.00",
                                    currencyCode: "CHF",
                                  },
                                },
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        };
      }
      if (query.includes("mutation ReturnRequestCreate")) {
        return {
          data: {
            returnRequest: {
              return: null,
              userErrors: [{ code: "INVALID", message: "Invalid return" }],
            },
          },
        };
      }
      throw new Error("Unexpected query");
    });

    await expect(
      createAndOpenReturnFromFormData({
        orderNumber: "#1234",
        email: "customer@example.com",
        reason: "OTHER",
        details: "Details",
      })
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof ShopifyReturnRequestError &&
        error.code === "SHOPIFY_USER_ERROR"
      );
    });
  });

  it("staff mode accepts bare order digits and skips public window/policy", async () => {
    setupHappyPathGraphqlMocks();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    const result = await createAndOpenReturnFromFormData(
      {
        orderNumber: "1234",
        reason: "WRONG_SIZE",
        details: "",
      },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true }
    );

    expect(result.success).toBe(true);
    expect(mockShopifyGraphQL).toHaveBeenCalled();
  });

  it("default options keep the return-license label and the 5% restocking fee of the 2026-12-09 rule", async () => {
    setupHappyPathGraphqlMocks();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await createAndOpenReturnFromFormData(
      { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true }
    );

    const requestCall = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnRequestCreate"));
    expect(requestCall?.[1].input.returnLineItems[0].restockingFee).toBeUndefined();
    const approveCall = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnApproveRequest"));
    expect(approveCall?.[1].input.notifyCustomer).toBe(false);
    expect(mockGenerateShopifyReturnLabel.mock.calls.at(-1)?.[0].frankingLicenseOverride).toBeUndefined();
  });

  it("autoAcceptVoluntary: a voluntary portal return is accepted at once with the right label and mail; our-fault and foreign returns wait for the SAV", async () => {
    const previous = process.env.SWISS_POST_FRANKING_LICENSE;
    process.env.SWISS_POST_FRANKING_LICENSE = "LIC-STANDARD";
    const run = async (reason: string, refundChoice: string, countryCode = "CH") => {
      setupHappyPathGraphqlMocks({ countryCode, expectedReason: reason === "DEFECTIVE" ? "DEFECTIVE" : "SIZE_TOO_SMALL" });
      mockGenerateShopifyReturnLabel.mockClear();
      prismaMock.marketplaceReturn.upsert.mockClear();
      prismaMock.marketplaceReturn.upsert.mockResolvedValue({});
      mockShopifyGraphQL.mockClear();
      mockSendReturnMail.mockClear();
      mockSendReturnMail.mockResolvedValue({ sent: true });
      const result = await createAndOpenReturnFromFormData(
        { orderNumber: "#1234", reason, details: "", refundChoice },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, autoAcceptVoluntary: true, labelMode: "return_license" }
      );
      const approved = mockShopifyGraphQL.mock.calls.some(([q]) => String(q).includes("mutation ReturnApproveRequest"));
      return { result, approved };
    };
    try {
      // Card: accepted at once, Post label he pays (return licence), the "card" mail.
      const card = await run("WRONG_SIZE", "original_payment");
      expect(card.approved).toBe(true);
      expect(card.result.requestPending).toBeUndefined();
      expect(card.result.returnLabelUrl).toBeTruthy();
      expect(mockGenerateShopifyReturnLabel.mock.calls[0][0].frankingLicenseOverride).toBeUndefined();
      expect(mockSendReturnMail.mock.calls[0][1].textBody).toContain("you pay it at the counter");
      expect(prismaMock.marketplaceReturn.upsert).toHaveBeenCalledTimes(1);

      // Store credit: accepted at once, prepaid label on our shipping licence, the "store credit" mail.
      const credit = await run("WRONG_SIZE", "store_credit");
      expect(credit.approved).toBe(true);
      expect(mockGenerateShopifyReturnLabel.mock.calls[0][0].frankingLicenseOverride).toBe("LIC-STANDARD");
      expect(mockSendReturnMail.mock.calls[0][1].textBody).toContain("prepaid label");
      expect(mockSendReturnMail.mock.calls[0][1].textBody).toContain("store credit of");

      // Defect: the reason gives the prepaid label, so a person checks it first.
      const defect = await run("DEFECTIVE", "original_payment");
      expect(defect.approved).toBe(false);
      expect(defect.result.requestPending).toBe(true);
      expect(mockSendReturnMail).not.toHaveBeenCalled();

      // Delivered abroad: the Post label does not work from there.
      const abroad = await run("WRONG_SIZE", "original_payment", "FR");
      expect(abroad.approved).toBe(false);
      expect(abroad.result.requestPending).toBe(true);
    } finally {
      mockSendReturnMail.mockResolvedValue({ sent: false, reason: "test" });
      if (previous === undefined) delete process.env.SWISS_POST_FRANKING_LICENSE;
      else process.env.SWISS_POST_FRANKING_LICENSE = previous;
    }
  });

  it("an EU withdrawal confirmed on the portal is acknowledged at once by mail: articles, date and time of receipt", async () => {
    const run = async (reason: string, countryCode: string, refundChoice = "original_payment") => {
      setupHappyPathGraphqlMocks({ countryCode, expectedReason: reason === "DEFECTIVE" ? "DEFECTIVE" : "SIZE_TOO_SMALL" });
      prismaMock.marketplaceReturn.upsert.mockResolvedValue({});
      mockSendReturnMail.mockClear();
      mockSendReturnMail.mockResolvedValue({ sent: true });
      const result = await createAndOpenReturnFromFormData(
        { orderNumber: "#1234", reason, details: "", refundChoice },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, autoAcceptVoluntary: true, labelMode: "return_license" }
      );
      return { result, mails: mockSendReturnMail.mock.calls.map(([to, mail]) => ({ to, ...mail })) };
    };
    try {
      // Delivered in Germany, card: the request waits for the SAV, the acknowledgement leaves now. The moment is the
      // one Shopify recorded for the request (08:00 UTC = 09:00 in Switzerland), with its time zone.
      const card = await run("WRONG_SIZE", "DE");
      expect(card.result).toMatchObject({ requestPending: true, withdrawal: { receivedAt: "2026-12-01T08:00:00.000Z", items: [expect.stringContaining("Nike Dunk")], mailSent: true } });
      expect(card.mails).toHaveLength(1);
      expect(card.mails[0].to).toBe("customer@example.com");
      expect(card.mails[0].subject).toBe("Acknowledgement of your withdrawal – order #1234");
      expect(card.mails[0].textBody).toContain("We received your withdrawal for order #1234 on 01.12.2026 at 09:00 (Swiss time, UTC+1).");
      expect(card.mails[0].textBody).toMatch(/Items covered by the withdrawal: Nike Dunk/);

      // Store credit is money back too: same acknowledgement.
      expect((await run("WRONG_SIZE", "FR", "store_credit")).result.withdrawal).toBeTruthy();

      // The mail does not leave: the portal is told, the request stands.
      mockSendReturnMail.mockResolvedValue({ sent: false, reason: "mailer not configured" });
      setupHappyPathGraphqlMocks({ countryCode: "AT" });
      const unsent = await createAndOpenReturnFromFormData(
        { orderNumber: "#1234", reason: "WRONG_SIZE", details: "", refundChoice: "original_payment" },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, autoAcceptVoluntary: true, labelMode: "return_license" }
      );
      expect(unsent).toMatchObject({ requestPending: true, withdrawal: { mailSent: false } });

      // A defect is a claim, not a withdrawal; Switzerland keeps its own flow and its own mail.
      const defect = await run("DEFECTIVE", "DE");
      expect(defect.result.withdrawal).toBeUndefined();
      expect(defect.mails).toHaveLength(0);
      const swiss = await run("WRONG_SIZE", "CH");
      expect(swiss.result.withdrawal).toBeUndefined();
      expect(swiss.result.requestPending).toBeUndefined();
      expect(swiss.mails.map((m) => m.subject)).toEqual(["Your return is approved – order #1234"]);
    } finally {
      mockSendReturnMail.mockResolvedValue({ sent: false, reason: "test" });
    }
  });

  it("an EU withdrawal: the acknowledgement mail gives the return instructions itself, nothing follows later", async () => {
    setupHappyPathGraphqlMocks({ countryCode: "FR" });
    mockSendReturnMail.mockClear();
    mockSendReturnMail.mockResolvedValue({ sent: true });
    try {
      await createAndOpenReturnFromFormData(
        { orderNumber: "#1234", reason: "WRONG_SIZE", details: "", refundChoice: "original_payment" },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, autoAcceptVoluntary: true, labelMode: "return_license" }
      );
      const text: string = mockSendReturnMail.mock.calls[0][1].textBody;
      expect(text).toContain("within 14 days of this withdrawal to: Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Switzerland.");
      expect(text).toContain("Put the order number #1234 inside the parcel.");
      expect(text).toContain('mark the parcel as "returned goods"');
      expect(text).toContain("The cost of sending the items back is yours.");
      expect(text).not.toMatch(/working days|label|post office/i);
      // No Post label, no approval, no file of ours: the request waits on Shopify.
      expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
      expect(prismaMock.marketplaceReturn.upsert).not.toHaveBeenCalled();
    } finally {
      mockSendReturnMail.mockResolvedValue({ sent: false, reason: "test" });
    }
  });

  it("the 14 days of an EU order run from the real delivery: without a delivery date from Shopify the estimate never refuses it", async () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const lookup = (countryCode: string, parcel: { createdAt: string; deliveredAt?: string | null }) => {
      setupHappyPathGraphqlMocks({ countryCode, parcel });
      return getReturnableItemsForOrder({ orderNumber: "#1234", email: "customer@example.com" });
    };
    // Shipped 40 days ago, Shopify has no delivery date: the estimate (shipped + 3 working days) is long past.
    await expect(lookup("DE", { createdAt: daysAgo(40) })).resolves.toMatchObject({ success: true, countryCode: "DE", items: [expect.objectContaining({ fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/77" })] });
    // Switzerland and Liechtenstein, and an order without a country: as before, refused on the estimate.
    for (const country of ["CH", "LI"]) await expect(lookup(country, { createdAt: daysAgo(40) })).rejects.toMatchObject({ code: "RETURN_WINDOW_EXPIRED" });
    setupHappyPathGraphqlMocks({ parcel: { createdAt: daysAgo(40) } });
    await expect(getReturnableItemsForOrder({ orderNumber: "#1234", email: "customer@example.com" })).rejects.toMatchObject({ code: "RETURN_WINDOW_EXPIRED" });
    // A real delivery date: 14 days from it, in the EU too.
    await expect(lookup("DE", { createdAt: daysAgo(40), deliveredAt: daysAgo(20) })).rejects.toMatchObject({ code: "RETURN_WINDOW_EXPIRED" });
    await expect(lookup("DE", { createdAt: daysAgo(40), deliveredAt: daysAgo(10) })).resolves.toMatchObject({ success: true });

    // The submit applies the same rule: the withdrawal goes through, the Swiss request is refused.
    const submit = (countryCode: string) => {
      setupHappyPathGraphqlMocks({ countryCode, parcel: { createdAt: daysAgo(40) } });
      return createAndOpenReturnFromFormData(
        { orderNumber: "#1234", email: "customer@example.com", reason: "WRONG_SIZE", details: "", refundChoice: "original_payment" },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, autoAcceptVoluntary: true, labelMode: "return_license" }
      );
    };
    await expect(submit("DE")).resolves.toMatchObject({ requestPending: true, withdrawal: { receivedAt: "2026-12-01T08:00:00.000Z" } });
    await expect(submit("CH")).rejects.toMatchObject({ code: "RETURN_WINDOW_EXPIRED" });
  });

  it("an EU withdrawal is never refused for a sale item or a price over CHF 650 (no exclusion left since 23.12, here locked for the EU)", async () => {
    // Every mark the old exclusions looked at: over CHF 650, struck price, sale tag and collection, 48 h pair, locked price.
    const lineItem = {
      originalUnitPriceSet: { shopMoney: { amount: "900.00", currencyCode: "CHF" } },
      variant: { id: "gid://shopify/ProductVariant/5", compareAtPrice: "1200.00", delivery48h: { value: "true" }, priceLocked: { value: "true" }, product: { tags: ["soldes"], collections: { nodes: [{ handle: "soldes" }] } } },
    };
    setupHappyPathGraphqlMocks({ countryCode: "DE", lineItem });
    const listed = await getReturnableItemsForOrder({ orderNumber: "#1234", email: "customer@example.com" });
    expect(listed.items).toEqual([expect.objectContaining({ fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/77", unitAmount: 900 })]);
    expect(listed.excludedItems).toEqual([]);

    setupHappyPathGraphqlMocks({ countryCode: "DE", lineItem });
    const result = await createAndOpenReturnFromFormData(
      { orderNumber: "#1234", email: "customer@example.com", reason: "WRONG_SIZE", details: "", refundChoice: "original_payment" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, autoAcceptVoluntary: true, labelMode: "return_license" }
    );
    expect(result).toMatchObject({ requestPending: true, withdrawal: { items: [expect.stringContaining("Nike Dunk")] } });
  });

  it("requestOnly (public return): only a return request, no approval, no file, fee by the customer's choice", async () => {
    const run = async (refundChoice: string, mocks: { restockingFee?: unknown; countryCode?: string | null }) => {
      setupHappyPathGraphqlMocks(mocks);
      mockGenerateShopifyReturnLabel.mockClear();
      prismaMock.marketplaceReturn.upsert.mockClear();
      mockShopifyGraphQL.mockClear();
      const result = await createAndOpenReturnFromFormData(
        { orderNumber: "#1234", reason: "WRONG_SIZE", details: "Too small", refundChoice },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, labelMode: "none" }
      );
      const requestCall = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnRequestCreate"));
      return { result, line: requestCall?.[1].input.returnLineItems[0] };
    };

    const credit = await run("store_credit", { countryCode: "CH", restockingFee: undefined });
    expect(credit.result).toMatchObject({ success: true, requestPending: true, refundChoice: "store_credit" });
    expect(credit.line.restockingFee).toBeUndefined();
    expect(credit.line.customerNote).toContain("avoir magasin +10 CHF");
    expect(
      mockShopifyGraphQL.mock.calls.some(([q]) => String(q).includes("mutation ReturnApproveRequest"))
    ).toBe(false);
    expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
    expect(prismaMock.marketplaceReturn.upsert).not.toHaveBeenCalled();

    const card = await run("original_payment", { countryCode: "CH", restockingFee: undefined });
    expect(card.line.restockingFee).toBeUndefined();
    expect(card.line.customerNote).toContain("remboursement carte/TWINT");

    const cardEu = await run("original_payment", { countryCode: "FR", restockingFee: undefined });
    expect(cardEu.line.restockingFee).toBeUndefined();
  });

  it("labelMode none opens the return without a label and lets Shopify notify the customer", async () => {
    setupHappyPathGraphqlMocks();
    mockGenerateShopifyReturnLabel.mockClear();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    const result = await createAndOpenReturnFromFormData(
      { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, labelMode: "none" }
    );

    expect(result.success).toBe(true);
    expect(result.returnLabelUrl).toBeNull();
    expect(result.returnTrackingNumber).toBeNull();
    expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
    expect(
      mockShopifyGraphQL.mock.calls.some(([q]) => String(q).includes("mutation CreateReverseDeliveryWithExternalLabel"))
    ).toBe(false);
    const approveCall = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnApproveRequest"));
    expect(approveCall?.[1].input.notifyCustomer).toBe(true);
    const upsertArgs = prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)?.[0];
    expect(upsertArgs.create.returnLabelNumber).toBeNull();
    expect(upsertArgs.create.auditLogJson[1].step).toBe("shopify_return_opened_without_label");
  });

  it("an order delivered in the EU never gets a Post label, whatever the SAV picked: our mail gives the return address", async () => {
    setupHappyPathGraphqlMocks({ countryCode: "DE" });
    mockGenerateShopifyReturnLabel.mockClear();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});
    mockSendReturnMail.mockResolvedValueOnce({ sent: true });
    // Our mailer can send: Shopify stays silent at the approval, the customer gets one mail, ours.
    vi.stubEnv("POSTMARK_SERVER_TOKEN", "test-token");
    vi.stubEnv("POSTMARK_FROM_EMAIL", "shop@example.com");

    const result = await createAndOpenReturnFromFormData(
      { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, labelMode: "standard_license" }
    );

    expect(result.success).toBe(true);
    expect(result.returnLabelUrl).toBeNull();
    expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
    expect(mockShopifyGraphQL.mock.calls.some(([q]) => String(q).includes("mutation CreateReverseDeliveryWithExternalLabel"))).toBe(false);
    const approveCall = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnApproveRequest"));
    expect(approveCall?.[1].input.notifyCustomer).toBe(false);
    const [to, mail] = mockSendReturnMail.mock.calls.at(-1) ?? [];
    expect(to).toBe("customer@example.com");
    expect(mail.textBody).toContain("1030 Bussigny");
    expect(mail.textBody).not.toMatch(/étiquette|Etikett|label/i);
  });

  it("an order delivered in the EU: when our mailer cannot send, Shopify tells the customer at the approval", async () => {
    setupHappyPathGraphqlMocks({ countryCode: "FR" });
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});
    vi.stubEnv("POSTMARK_SERVER_TOKEN", "");

    await createAndOpenReturnFromFormData(
      { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true }
    );

    const approveCall = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnApproveRequest"));
    expect(approveCall?.[1].input.notifyCustomer).toBe(true);
    expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
  });

  it("no exchange for an order delivered in the EU: refused before anything is written on Shopify", async () => {
    setupHappyPathGraphqlMocks({ countryCode: "AT" });

    await expect(
      createAndOpenReturnFromFormData(
        {
          orderNumber: "#1234",
          email: "customer@example.com",
          reason: "SIZE_TOO_SMALL",
          details: "",
          intent: "exchange",
          items: [{ fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/77", quantity: 1, replacementVariantId: "gid://shopify/ProductVariant/9" }],
        },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", requestOnly: true, autoAcceptVoluntary: true, labelMode: "standard_license" }
      )
    ).rejects.toMatchObject({ code: "EU_EXCHANGE_UNAVAILABLE", status: 409 });

    expect(mockShopifyGraphQL.mock.calls.some(([q]) => /^\s*mutation /m.test(String(q)))).toBe(false);
    expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();

    // The SAV opening a return "for an exchange" on an EU order: refused the same way.
    setupHappyPathGraphqlMocks({ countryCode: "AT" });
    await expect(
      createAndOpenReturnFromFormData(
        { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, labelMode: "standard_license", mailCase: "exchange" }
      )
    ).rejects.toMatchObject({ code: "EU_EXCHANGE_UNAVAILABLE" });
    expect(mockShopifyGraphQL.mock.calls.some(([q]) => /^\s*mutation /m.test(String(q)))).toBe(false);
  });

  describe("the SAV opens an exchange (2026-12-26)", () => {
    const FLI = "gid://shopify/FulfillmentLineItem/77";
    const VARIANT = "gid://shopify/ProductVariant/43";
    const withExchange = (productTitle: string, price: string) => {
      setupHappyPathGraphqlMocks({ countryCode: "CH" });
      const usual = mockShopifyGraphQL.getMockImplementation()!;
      mockShopifyGraphQL.mockImplementation(async (query: string, variables: any) => {
        if (query.includes("query ExchangeVariantSnapshot")) return { data: { productVariant: { id: VARIANT, sku: "SKU-43", displayName: `${productTitle} - 43`, title: "43", price, product: { id: "gid://shopify/Product/9", title: productTitle } } } };
        if (query.includes("ReturnReasonDefinitions")) return { data: { returnReasonDefinitions: { nodes: variables.handles.map((handle: string) => ({ id: `gid://shopify/ReturnReasonDefinition/${handle}`, handle, deleted: false })) } } };
        if (query.includes("mutation CustomerExchangeReturnCreate"))
          return { data: { returnCreate: { return: { id: "gid://shopify/Return/50", name: "#1234-R1", status: "OPEN", order: { id: "gid://shopify/Order/1", name: "#1234" }, returnLineItems: { nodes: [{ id: "r1", quantity: 1, processableQuantity: 1 }] }, exchangeLineItems: { nodes: [{ id: "e1", quantity: 1, processableQuantity: 1, variantId: VARIANT }] }, reverseFulfillmentOrders: { nodes: [{ id: "gid://shopify/ReverseFulfillmentOrder/88" }] } }, userErrors: [] } } };
        return usual(query, variables);
      });
      prismaMock.marketplaceReturn.upsert.mockResolvedValue({});
      process.env.SWISS_POST_FRANKING_LICENSE = "60000000";
    };
    const open = (over: Record<string, unknown> = {}) =>
      createAndOpenReturnFromFormData(
        { orderNumber: "1234", reason: "SIZE_CHANGE", details: "", intent: "exchange", items: [{ fulfillmentLineItemId: FLI, quantity: 1, reason: "SIZE_CHANGE", replacementVariantId: VARIANT }], ...over },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, labelMode: "standard_license", mailCase: "exchange" }
      );
    const createCall = () => mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation CustomerExchangeReturnCreate"));

    it("with the size chosen: a real Shopify exchange, bought once the return is checked, prepaid label, one mail that names the new article", async () => {
      withExchange("Nike Dunk", "115.00");
      await open();
      expect(createCall()?.[1].returnInput.exchangeLineItems).toEqual([expect.objectContaining({ variantId: VARIANT, quantity: 1 })]);
      const row = prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)![0].create;
      expect(row).toMatchObject({ returnReasonCode: "EXCHANGE", returnReasonLabel: "Échange de taille", localStatus: "pending_receipt" });
      expect(row.rawJson.customerExchange).toMatchObject({ intent: "exchange", state: "waiting_return", openedBy: "staff", lines: [expect.objectContaining({ replacementVariantId: VARIANT })] });
      const mail = mockSendReturnMail.mock.calls.at(-1)![1];
      expect(mail.textBody).toContain("Nike Dunk - 43");
      expect(mockGenerateShopifyReturnLabel.mock.calls.at(-1)?.[0].frankingLicenseOverride).toBe("60000000");
    });

    const openWithTerms = (options: Record<string, unknown>, orderNumber = "1234") =>
      createAndOpenReturnFromFormData(
        { orderNumber, reason: "SIZE_CHANGE", details: "", intent: "exchange", items: [{ fulfillmentLineItemId: FLI, quantity: 1, reason: "SIZE_CHANGE", replacementVariantId: VARIANT }] },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", labelMode: "standard_license", mailCase: "exchange", ...options }
      );
    const saved = () => prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)![0].create.rawJson.customerExchange;

    it("the SAV asks a part of the difference and buys it elsewhere: discount for the rest, kept on the file", async () => {
      withExchange("Nike Dunk", "415.00");
      await openWithTerms({ staffMode: true, exchangeTerms: { customerPays: { [FLI]: 40 }, buyByHand: true, role: "sav" } });
      expect(saved()).toMatchObject({ priceDifferenceDue: 40, priceOffered: 275, offerChosen: true, buyByHand: true, by: "SAV", paymentRequired: true });
      // 275 offered, on top of the paid-price adjustment every exchange of this order carries (100).
      expect(createCall()?.[1].returnInput.exchangeLineItems[0].appliedDiscount.value.amount.amount).toBe("375.00");
      expect(mockSendReturnMail.mock.calls.at(-1)![1].textBody).toMatch(/40\.00/);
    });

    it("above 1000 offered: refused before Shopify is touched", async () => {
      withExchange("Nike Dunk", "1500.00");
      await expect(openWithTerms({ staffMode: true, exchangeTerms: { customerPays: { [FLI]: 0 }, role: "sav" } })).rejects.toThrow(/Théo/);
      expect(createCall()).toBeUndefined();
    });

    it("the customer portal can never offer itself the difference", async () => {
      withExchange("Nike Dunk", "415.00");
      await openWithTerms({ staffMode: false, enforceReturnWindow: false, exchangeTerms: { customerPays: { [FLI]: 0 }, buyByHand: true, role: "admin" } }, "#1234");
      expect(saved().priceDifferenceDue).toBeGreaterThan(100);
      expect(saved().priceOffered).toBe(0);
      expect(saved().buyByHand).toBeUndefined();
    });

    it("another model: said on the file and in the mail", async () => {
      withExchange("Nike Shox TL", "115.00");
      await open({ reason: "STYLE" });
      expect(prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)![0].create.returnReasonLabel).toBe("Échange contre un autre modèle");
      expect(mockSendReturnMail.mock.calls.at(-1)![1].textBody).not.toMatch(/nouvelle taille|neue Grösse|new size/);
    });

    it("size not known yet: opened as a return with the exchange mail, turned into an exchange later on its file", async () => {
      withExchange("Nike Dunk", "115.00");
      await open({ items: [{ fulfillmentLineItemId: FLI, quantity: 1, reason: "SIZE_CHANGE" }] });
      expect(createCall()).toBeUndefined();
      expect(mockShopifyGraphQL.mock.calls.some(([q]) => String(q).includes("mutation ReturnRequestCreate"))).toBe(true);
    });
  });

  it("store credit without the CHF 10 (size or model changed by the customer himself): kept on the file, not promised in the mail", async () => {
    process.env.SWISS_POST_FRANKING_LICENSE = "60000000";
    setupHappyPathGraphqlMocks({ countryCode: "CH", expectedReason: "STYLE" });
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});
    const go = (storeCreditBonus: boolean) =>
      createAndOpenReturnFromFormData({ orderNumber: "1234", reason: "STYLE", details: "", refundChoice: "store_credit" }, { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, labelMode: "standard_license", storeCreditBonus });
    await go(false);
    expect(prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)![0].create.rawJson.form).toMatchObject({ storeCreditBonus: false, refundChoice: "store_credit" });
    expect(mockSendReturnMail.mock.calls.at(-1)![1].textBody).not.toMatch(/10\.00/);
    await go(true);
    expect(prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)![0].create.rawJson.form).not.toHaveProperty("storeCreditBonus");
    expect(mockSendReturnMail.mock.calls.at(-1)![1].textBody).toMatch(/10\.00/);
  });

  it("labelMode standard_license uses the shipping franking license", async () => {
    setupHappyPathGraphqlMocks();
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});
    const previous = process.env.SWISS_POST_FRANKING_LICENSE;
    process.env.SWISS_POST_FRANKING_LICENSE = "LIC-STANDARD";
    try {
      await createAndOpenReturnFromFormData(
        { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, labelMode: "standard_license" }
      );
    } finally {
      if (previous === undefined) delete process.env.SWISS_POST_FRANKING_LICENSE;
      else process.env.SWISS_POST_FRANKING_LICENSE = previous;
    }
    expect(mockGenerateShopifyReturnLabel.mock.calls.at(-1)?.[0].frankingLicenseOverride).toBe("LIC-STANDARD");
  });

  it("SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT still wins over the 5% default", async () => {
    vi.stubEnv("SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT", "10");
    try {
      setupHappyPathGraphqlMocks({ restockingFee: { percentage: 10 }, countryCode: "CH" });
      prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

      await createAndOpenReturnFromFormData(
        { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
        { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true }
      );
    } finally {
      vi.unstubAllEnvs();
    }

    const requestCall = mockShopifyGraphQL.mock.calls.findLast(([q]) => String(q).includes("mutation ReturnRequestCreate"));
    expect(requestCall?.[1].input.returnLineItems[0].restockingFee).toEqual({ percentage: 10 });
  });

  it("an order delivered in the EU gets no restocking fee by default and keeps its country", async () => {
    setupHappyPathGraphqlMocks({ restockingFee: undefined, countryCode: "FR" });
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await createAndOpenReturnFromFormData(
      { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true }
    );

    const requestCall = mockShopifyGraphQL.mock.calls.findLast(([q]) => String(q).includes("mutation ReturnRequestCreate"));
    expect(requestCall?.[1].input.returnLineItems[0]).not.toHaveProperty("restockingFee");
    const upsertArgs = prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)?.[0];
    expect(upsertArgs.create.rawJson.order.countryCode).toBe("FR");
  });

  it("the public portal applies the EU full refund too", async () => {
    setupHappyPathGraphqlMocks({ restockingFee: undefined, countryCode: "DE" });
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await createAndOpenReturnFromFormData(
      { orderNumber: "#1234", reason: "WRONG_SIZE", details: "Too small" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch" }
    );

    const requestCall = mockShopifyGraphQL.mock.calls.findLast(([q]) => String(q).includes("mutation ReturnRequestCreate"));
    expect(requestCall?.[1].input.returnLineItems[0]).not.toHaveProperty("restockingFee");
  });

  it("a fee chosen by the SAV is kept for an EU order", async () => {
    setupHappyPathGraphqlMocks({ restockingFee: { percentage: 5 }, countryCode: "FR" });
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await createAndOpenReturnFromFormData(
      { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, restockingFeePercent: 5 }
    );

    const requestCall = mockShopifyGraphQL.mock.calls.findLast(([q]) => String(q).includes("mutation ReturnRequestCreate"));
    expect(requestCall?.[1].input.returnLineItems[0].restockingFee).toEqual({ percentage: 5 });
  });

  it("staff lookup gives the delivery country and the default fee for it", async () => {
    setupHappyPathGraphqlMocks({ countryCode: "AT" });
    const eu = await getReturnableItemsForOrderAdmin({ orderNumber: "1234" });
    expect(eu).toMatchObject({ countryCode: "AT", defaultRestockingFeePercent: 0 });

    setupHappyPathGraphqlMocks({ countryCode: "CH" });
    const ch = await getReturnableItemsForOrderAdmin({ orderNumber: "1234" });
    expect(ch).toMatchObject({ countryCode: "CH", defaultRestockingFeePercent: 0 });

    setupHappyPathGraphqlMocks();
    const unknown = await getReturnableItemsForOrderAdmin({ orderNumber: "1234" });
    expect(unknown).toMatchObject({ countryCode: null, defaultRestockingFeePercent: 0 });
  });

  it("the portal gets the unit price in the currency the customer paid in (an EU order paid in EUR); a CHF order asks nothing more", async () => {
    const lookup = { orderNumber: "#1234", email: "customer@example.com" };
    const asked = () => mockShopifyGraphQL.mock.calls.filter(([q]) => String(q).includes("query PresentmentUnitPricesForReturn")).length;

    setupHappyPathGraphqlMocks({ countryCode: "DE", presentment: { amount: "106.50", currencyCode: "EUR" } });
    mockShopifyGraphQL.mockClear();
    const eur = await getReturnableItemsForOrder(lookup);
    expect(eur.items[0]).toMatchObject({ unitAmount: 100, currencyCode: "CHF", presentmentUnitAmount: 106.5, presentmentCurrencyCode: "EUR" });
    expect(asked()).toBe(1);

    // Paid in CHF (with or without the currencies in the answer): the same calls and the same item as before.
    for (const presentment of [{ amount: "100.00", currencyCode: "CHF" }, undefined]) {
      setupHappyPathGraphqlMocks({ countryCode: "CH", presentment });
      mockShopifyGraphQL.mockClear();
      const chf = await getReturnableItemsForOrder(lookup);
      expect(chf.items[0]).toMatchObject({ unitAmount: 100, currencyCode: "CHF" });
      expect(chf.items[0]).not.toHaveProperty("presentmentUnitAmount");
      expect(asked()).toBe(0);
    }

    // The extra read fails: the portal still opens, on the shop's amounts.
    setupHappyPathGraphqlMocks({ countryCode: "DE", presentment: "fails" });
    const fallback = await getReturnableItemsForOrder(lookup);
    expect(fallback.items[0]).toMatchObject({ unitAmount: 100, currencyCode: "CHF" });
    expect(fallback.items[0]).not.toHaveProperty("presentmentUnitAmount");
  });

  it("restockingFeePercent 0 sends no restocking fee", async () => {
    setupHappyPathGraphqlMocks({ restockingFee: undefined });
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    await createAndOpenReturnFromFormData(
      { orderNumber: "1234", reason: "WRONG_SIZE", details: "" },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true, restockingFeePercent: 0 }
    );

    const requestCall = mockShopifyGraphQL.mock.calls.findLast(([q]) => String(q).includes("mutation ReturnRequestCreate"));
    expect(requestCall?.[1].input.returnLineItems[0]).not.toHaveProperty("restockingFee");
  });

  it("staff mode falls back to fulfilled lines when returnableFulfillments is empty", async () => {
    mockGenerateShopifyReturnLabel.mockResolvedValue({
      labelKey: "abc123.pdf",
      labelPublicUrl: "https://solution.resell-lausanne.ch/api/shopify/returns/label/abc123.pdf",
      trackingNumber: "99.6000.1234.5678.90",
      trackingUrl: "https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.6000.1234.5678.90",
      filePath: "/tmp/abc123.pdf",
      mimeType: "application/pdf",
      swissResponse: { ok: true },
    });

    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query OrderLookupForReturn")) {
        return {
          data: {
            orders: {
              edges: [
                {
                  node: {
                    id: "gid://shopify/Order/1",
                    name: "#1234",
                    email: "customer@example.com",
                    customer: {
                      id: "gid://shopify/Customer/1",
                      email: "customer@example.com",
                      defaultEmailAddress: { emailAddress: "customer@example.com" },
                    },
                  },
                },
              ],
            },
          },
        };
      }
      if (query.includes("query ReturnableFulfillmentsForOrder")) {
        return { data: { returnableFulfillments: { edges: [] } } };
      }
      if (query.includes("query FulfilledLineItemsForOrder")) {
        return {
          data: {
            order: {
              fulfillments: [
                {
                  fulfillmentLineItems: {
                    edges: [
                      {
                        node: {
                          id: "gid://shopify/FulfillmentLineItem/77",
                          quantity: 1,
                          lineItem: {
                            id: "gid://shopify/LineItem/91",
                            title: "Nike Dunk",
                            sku: "SKU-1",
                            originalUnitPriceSet: {
                              shopMoney: { amount: "100.00", currencyCode: "CHF" },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        };
      }
      if (query.includes("mutation ReturnRequestCreate")) {
        return {
          data: {
            returnRequest: {
              return: {
                id: "gid://shopify/Return/12",
                name: "#1234-R1",
                status: "REQUESTED",
                order: { id: "gid://shopify/Order/1", name: "#1234" },
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("mutation ReturnApproveRequest")) {
        return {
          data: {
            returnApproveRequest: {
              return: {
                id: "gid://shopify/Return/12",
                name: "#1234-R1",
                status: "OPEN",
                reverseFulfillmentOrders: {
                  edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/44" } }],
                },
                order: {
                  id: "gid://shopify/Order/1",
                  name: "#1234",
                  customer: {
                    id: "gid://shopify/Customer/1",
                    email: "customer@example.com",
                  },
                },
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("query ReturnLineItemsForReceipt")) {
        return { data: { return: { returnLineItems: { edges: [] } } } };
      }
      if (query.includes("mutation CreateReverseDeliveryWithExternalLabel")) {
        return {
          data: {
            reverseDeliveryCreateWithShipping: {
              reverseDelivery: {
                id: "gid://shopify/ReverseDelivery/1",
                deliverable: {
                  label: { publicFileUrl: "https://example.com/label.pdf" },
                  tracking: { number: "99.6000.1234.5678.90", url: "https://example.com/track" },
                },
              },
              userErrors: [],
            },
          },
        };
      }
      throw new Error(`Unexpected query: ${query.slice(0, 60)}`);
    });
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({});

    const listed = await getReturnableItemsForOrderAdmin({ orderNumber: "1234" });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].fulfillmentLineItemId).toBe("gid://shopify/FulfillmentLineItem/77");

    const created = await createAndOpenReturnFromFormData(
      {
        orderNumber: "1234",
        reason: "OTHER",
        details: "",
      },
      { publicBaseUrl: "https://solution.resell-lausanne.ch", staffMode: true }
    );

    expect(created.success).toBe(true);
  });
});
