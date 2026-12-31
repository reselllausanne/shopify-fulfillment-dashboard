import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockShopifyGraphQL, prismaMock, mockSendReturnMail } = vi.hoisted(() => ({
  mockShopifyGraphQL: vi.fn(),
  mockSendReturnMail: vi.fn().mockResolvedValue({ sent: false, reason: "test" }),
  prismaMock: {
    marketplaceReturn: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    marketplaceReturnSyncCursor: {
      upsert: vi.fn(),
    },
  },
}));

vi.mock("@/lib/shopifyAdmin", () => ({
  shopifyGraphQL: (...args: any[]) => mockShopifyGraphQL(...args),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: prismaMock,
}));

// The customer mail never leaves in tests: the sender is a mock (builders stay real).
vi.mock("@/lib/sav/returnMail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sav/returnMail")>()),
  sendReturnMail: (...args: any[]) => mockSendReturnMail(...args),
}));

vi.mock("@/shopify/returns/label", () => ({
  frankingLicenseForLabelMode: (mode: string) => {
    if (mode !== "standard_license") return undefined;
    const standard = String(process.env.SWISS_POST_FRANKING_LICENSE || "").trim();
    if (!standard) throw new Error("SWISS_POST_FRANKING_LICENSE is not set");
    return standard;
  },
  generateShopifyReturnLabel: vi.fn().mockResolvedValue({
    labelKey: "abc123.pdf",
    labelPublicUrl: "https://solution.resell-lausanne.ch/api/shopify/returns/label/abc123.pdf",
    trackingNumber: "99.6000.1234.5678.90",
    trackingUrl: "https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.6000.1234.5678.90",
    filePath: "/tmp/abc123.pdf",
    mimeType: "application/pdf",
    swissResponse: { ok: true },
  }),
}));

import { generateShopifyReturnLabel } from "@/shopify/returns/label";
import {
  acceptRequestedShopifyReturn,
  declineRequestedShopifyReturn,
  listRequestedShopifyReturns,
  syncShopifyReturnsFromAdmin,
} from "../requestedReturns";

const mockGenerateShopifyReturnLabel = vi.mocked(generateShopifyReturnLabel);

describe("requestedReturns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([]);
    prismaMock.marketplaceReturn.findUnique.mockResolvedValue(null);
    prismaMock.marketplaceReturn.upsert.mockResolvedValue({ id: "local-1" });
    prismaMock.marketplaceReturnSyncCursor.upsert.mockResolvedValue({ platform: "shopify" });
  });

  it("lists REQUESTED returns from Shopify orders", async () => {
    mockShopifyGraphQL.mockResolvedValueOnce({
      data: {
        orders: {
          edges: [
            {
              node: {
                id: "gid://shopify/Order/6141",
                name: "#6141",
                returns: {
                  edges: [
                    {
                      node: {
                        id: "gid://shopify/Return/99",
                        name: "#6141-R1",
                        status: "REQUESTED",
                        createdAt: "2026-06-10T20:24:00Z",
                        reverseFulfillmentOrders: { edges: [] },
                        returnLineItems: {
                          edges: [
                            {
                              node: {
                                id: "gid://shopify/ReturnLineItem/1",
                                quantity: 1,
                                customerNote: "Too wide",
                                restockingFee: {
                                  percentage: 10,
                                  amountSet: {
                                    shopMoney: { amount: "17.49", currencyCode: "CHF" },
                                  },
                                },
                                returnReasonDefinition: {
                                  handle: "too-wide",
                                  name: "Too wide",
                                },
                                fulfillmentLineItem: {
                                  lineItem: {
                                    id: "gid://shopify/LineItem/1",
                                    title: "Nike Dunk Low Retro Lettering",
                                    name: "Nike Dunk Low Retro Lettering",
                                    sku: "HV5749-110-43",
                                    variantTitle: "43",
                                    originalUnitPriceSet: {
                                      shopMoney: { amount: "189.00", currencyCode: "CHF" },
                                    },
                                  },
                                },
                              },
                            },
                          ],
                        },
                        order: {
                          id: "gid://shopify/Order/6141",
                          name: "#6141",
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
    });

    const result = await listRequestedShopifyReturns();
    expect(result.returns).toHaveLength(1);
    expect(result.returns[0].returnName).toBe("#6141-R1");
    expect(result.returns[0].lineItems[0].sku).toBe("HV5749-110-43");
    expect(result.returns[0].lineItems[0].returnReasonLabel).toBe("Too wide");
  });

  it("hides returns already approved in Shopify or tracked locally", async () => {
    mockShopifyGraphQL.mockResolvedValueOnce({
      data: {
        orders: {
          edges: [
            {
              node: {
                id: "gid://shopify/Order/1",
                name: "#6326",
                returns: {
                  edges: [
                    {
                      node: {
                        id: "gid://shopify/Return/open",
                        name: "#6326-R1",
                        status: "OPEN",
                        createdAt: "2026-07-07T11:56:00Z",
                        reverseFulfillmentOrders: {
                          edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/1" } }],
                        },
                        returnLineItems: { edges: [] },
                      },
                    },
                    {
                      node: {
                        id: "gid://shopify/Return/tracked",
                        name: "#6355-R1",
                        status: "REQUESTED",
                        createdAt: "2026-07-15T17:19:00Z",
                        reverseFulfillmentOrders: { edges: [] },
                        returnLineItems: {
                          edges: [
                            {
                              node: {
                                id: "gid://shopify/ReturnLineItem/2",
                                quantity: 1,
                                fulfillmentLineItem: {
                                  lineItem: {
                                    title: "Shorts",
                                    sku: "SKU-1",
                                    originalUnitPriceSet: {
                                      shopMoney: { amount: "59.00", currencyCode: "CHF" },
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
            },
          ],
        },
      },
    });

    prismaMock.marketplaceReturn.findMany.mockResolvedValueOnce([
      { externalReturnId: "gid://shopify/Return/tracked" },
    ]);

    const result = await listRequestedShopifyReturns();
    expect(result.returns).toHaveLength(0);
  });

  it("accepts a REQUESTED return and persists label", async () => {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query ReturnDetailForAccept")) {
        return {
          data: {
            return: {
              id: "gid://shopify/Return/99",
              name: "#6141-R1",
              status: "REQUESTED",
              returnLineItems: {
                edges: [
                  {
                    node: {
                      id: "gid://shopify/ReturnLineItem/1",
                      quantity: 1,
                      customerNote: "Too wide",
                      returnReasonDefinition: { handle: "too-wide", name: "Too wide" },
                      fulfillmentLineItem: {
                        id: "gid://shopify/FulfillmentLineItem/1",
                        lineItem: {
                          id: "gid://shopify/LineItem/1",
                          title: "Nike Dunk Low Retro Lettering",
                          sku: "HV5749-110-43",
                          variantTitle: "43",
                          originalUnitPriceSet: {
                            shopMoney: { amount: "189.00", currencyCode: "CHF" },
                          },
                        },
                      },
                    },
                  },
                ],
              },
              order: {
                id: "gid://shopify/Order/6141",
                name: "#6141",
                customer: {
                  id: "gid://shopify/Customer/1",
                  defaultEmailAddress: { emailAddress: "buyer@example.com" },
                },
              },
            },
          },
        };
      }
      if (query.includes("mutation ReturnApproveRequest")) {
        return {
          data: {
            returnApproveRequest: {
              return: {
                id: "gid://shopify/Return/99",
                name: "#6141-R1",
                status: "OPEN",
                reverseFulfillmentOrders: {
                  edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/1" } }],
                },
                order: {
                  id: "gid://shopify/Order/6141",
                  name: "#6141",
                  customer: { id: "gid://shopify/Customer/1" },
                },
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("mutation CreateReverseDeliveryWithExternalLabel")) {
        return {
          data: {
            reverseDeliveryCreateWithShipping: {
              reverseDelivery: {
                id: "gid://shopify/ReverseDelivery/1",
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
      return { data: {} };
    });

    const result = await acceptRequestedShopifyReturn("gid://shopify/Return/99", {
      publicBaseUrl: "https://solution.resell-lausanne.ch",
      labelMode: "return_license",
    });

    expect(result.success).toBe(true);
    expect(result.name).toBe("#6141-R1");
    expect(result.returnTrackingNumber).toBe("99.6000.1234.5678.90");
    expect(prismaMock.marketplaceReturn.upsert).toHaveBeenCalledTimes(1);
  });

  it("voluntary return: card gets the Post label he pays, store credit and our faults get the prepaid label, each with its mail", async () => {
    const detail = (handle: string, note: string) => ({
      data: {
        return: {
          id: "gid://shopify/Return/77",
          name: "#6200-R1",
          status: "REQUESTED",
          returnLineItems: {
            edges: [
              {
                node: {
                  id: "gid://shopify/ReturnLineItem/7",
                  quantity: 1,
                  customerNote: note,
                  returnReasonDefinition: { handle, name: handle },
                  fulfillmentLineItem: {
                    id: "gid://shopify/FulfillmentLineItem/7",
                    lineItem: {
                      id: "gid://shopify/LineItem/7",
                      title: "Nike Dunk",
                      sku: "SKU-7",
                      variantTitle: "43",
                      originalUnitPriceSet: { shopMoney: { amount: "150.00", currencyCode: "CHF" } },
                    },
                  },
                },
              },
            ],
          },
          order: { id: "gid://shopify/Order/6200", name: "#6200", customer: { id: "gid://shopify/Customer/2" } },
        },
      },
    });
    const run = async (handle: string, note: string) => {
      mockGenerateShopifyReturnLabel.mockClear();
      mockShopifyGraphQL.mockImplementation(async (query: string) => {
        if (query.includes("query ReturnDetailForAccept")) return detail(handle, note);
        if (query.includes("mutation ReturnApproveRequest")) {
          return {
            data: {
              returnApproveRequest: {
                return: {
                  id: "gid://shopify/Return/77",
                  name: "#6200-R1",
                  status: "OPEN",
                  reverseFulfillmentOrders: { edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/7" } }] },
                  order: { id: "gid://shopify/Order/6200", name: "#6200", customer: { id: "gid://shopify/Customer/2" } },
                },
                userErrors: [],
              },
            },
          };
        }
        if (query.includes("mutation CreateReverseDeliveryWithExternalLabel")) {
          return {
            data: {
              reverseDeliveryCreateWithShipping: {
                reverseDelivery: { id: "gid://shopify/ReverseDelivery/7" },
                userErrors: [],
              },
            },
          };
        }
        return { data: {} };
      });
      const result = await acceptRequestedShopifyReturn("gid://shopify/Return/77", {
        publicBaseUrl: "https://solution.resell-lausanne.ch",
      });
      const approveCall = mockShopifyGraphQL.mock.calls
        .filter(([q]) => String(q).includes("mutation ReturnApproveRequest"))
        .at(-1);
      const deliveryCall = mockShopifyGraphQL.mock.calls
        .filter(([q]) => String(q).includes("mutation CreateReverseDeliveryWithExternalLabel"))
        .at(-1);
      return { result, approveCall, deliveryCall };
    };

    // Card refund: the Post return label without postage (the customer pays at the counter), and our "card" mail.
    process.env.SWISS_POST_FRANKING_LICENSE = "LIC-STANDARD";
    mockSendReturnMail.mockResolvedValue({ sent: true });
    const voluntaryCard = await run("size-too-small", "[Choix client : remboursement carte/TWINT]");
    expect(voluntaryCard.result.labelMode).toBe("return_license");
    expect(voluntaryCard.result.refundChoice).toBe("original_payment");
    expect(mockGenerateShopifyReturnLabel).toHaveBeenCalledTimes(1);
    expect(mockGenerateShopifyReturnLabel.mock.calls[0][0].frankingLicenseOverride).toBeUndefined();
    expect(voluntaryCard.approveCall?.[1].input.notifyCustomer).toBe(false);
    // Our mail left: Shopify's label e-mail is switched off.
    expect(voluntaryCard.deliveryCall?.[1].notifyCustomer).toBe(false);
    const cardMail = mockSendReturnMail.mock.calls.at(-1)?.[1];
    expect(cardMail.subject).toContain("#6200");
    expect(cardMail.textBody).toContain("vous les payez au guichet");
    expect(cardMail.textBody).toContain("https://solution.resell-lausanne.ch/api/shopify/returns/label/abc123.pdf");
    const storedCard = prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)?.[0];
    expect(storedCard.create.rawJson.form).toEqual({ labelMode: "return_license", refundChoice: "original_payment" });
    expect(storedCard.create.rawJson.acceptedMail.by).toBe("shop");

    // Store credit chosen: prepaid label on our shipping licence, and the "store credit + CHF 10" mail.
    const voluntaryCredit = await run("size-too-small", "[Choix client : avoir magasin +5 %]");
    expect(voluntaryCredit.result.labelMode).toBe("standard_license");
    expect(voluntaryCredit.result.refundChoice).toBe("store_credit");
    expect(mockGenerateShopifyReturnLabel).toHaveBeenCalledTimes(1);
    expect(mockGenerateShopifyReturnLabel.mock.calls[0][0].frankingLicenseOverride).toBe("LIC-STANDARD");
    expect(voluntaryCredit.approveCall?.[1].input.notifyCustomer).toBe(false);
    const creditMail = mockSendReturnMail.mock.calls.at(-1)?.[1];
    expect(creditMail.textBody).toContain("étiquette prépayée");
    expect(creditMail.textBody).toContain("avoir de CHF 160.00");
    expect(creditMail.textBody).toContain("CHF 10.00 offerts");
    const storedCredit = prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)?.[0];
    expect(storedCredit.create.rawJson.form).toEqual({ labelMode: "standard_license", refundChoice: "store_credit" });

    // Our mail does not leave: Shopify's label e-mail goes out instead.
    mockSendReturnMail.mockResolvedValue({ sent: false, reason: "postmark down" });
    const defect = await run("defective", "");
    expect(defect.result.labelMode).toBe("standard_license");
    expect(mockGenerateShopifyReturnLabel).toHaveBeenCalledTimes(1);
    expect(defect.approveCall?.[1].input.notifyCustomer).toBe(false);
    expect(defect.deliveryCall?.[1].notifyCustomer).toBe(true);
    expect(prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)?.[0].create.rawJson.acceptedMail.by).toBe("shopify");

    // The SAV overrides the label of an "our fault" return to the one the customer pays: the mail follows the label,
    // it never says "at no cost for you".
    mockSendReturnMail.mockResolvedValue({ sent: true });
    mockGenerateShopifyReturnLabel.mockClear();
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query ReturnDetailForAccept")) return detail("defective", "");
      if (query.includes("mutation ReturnApproveRequest")) {
        return { data: { returnApproveRequest: { return: { id: "gid://shopify/Return/77", name: "#6200-R1", status: "OPEN", reverseFulfillmentOrders: { edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/7" } }] }, order: { id: "gid://shopify/Order/6200", name: "#6200", customer: { id: "gid://shopify/Customer/2" } } }, userErrors: [] } } };
      }
      if (query.includes("mutation CreateReverseDeliveryWithExternalLabel")) {
        return { data: { reverseDeliveryCreateWithShipping: { reverseDelivery: { id: "gid://shopify/ReverseDelivery/7" }, userErrors: [] } } };
      }
      return { data: {} };
    });
    const overridden = await acceptRequestedShopifyReturn("gid://shopify/Return/77", { publicBaseUrl: "https://solution.resell-lausanne.ch", labelMode: "return_license" });
    expect(overridden.labelMode).toBe("return_license");
    const overriddenMail = mockSendReturnMail.mock.calls.at(-1)?.[1];
    expect(overriddenMail.textBody).toContain("vous les payez au guichet");
    expect(overriddenMail.textBody).not.toContain("sans aucun frais");
    mockSendReturnMail.mockResolvedValue({ sent: false, reason: "test" });
  });

  describe("an order delivered in the EU", () => {
    const detail = (handle: string, note: string, order: Record<string, unknown> = {}) => ({
      data: {
        return: {
          id: "gid://shopify/Return/88",
          name: "#6300-R1",
          status: "REQUESTED",
          returnLineItems: {
            edges: [
              {
                node: {
                  id: "gid://shopify/ReturnLineItem/8",
                  quantity: 1,
                  customerNote: note,
                  returnReasonDefinition: { handle, name: handle },
                  fulfillmentLineItem: {
                    id: "gid://shopify/FulfillmentLineItem/8",
                    lineItem: { id: "gid://shopify/LineItem/8", title: "Nike Dunk", sku: "SKU-8", variantTitle: "43", originalUnitPriceSet: { shopMoney: { amount: "150.00", currencyCode: "CHF" } } },
                  },
                },
              },
            ],
          },
          order: {
            id: "gid://shopify/Order/6300",
            name: "#6300",
            email: "kunde@example.de",
            customerLocale: "de",
            presentmentCurrencyCode: "EUR",
            shippingAddress: { countryCodeV2: "DE" },
            customer: { id: "gid://shopify/Customer/3", firstName: "Jonas" },
            ...order,
          },
        },
      },
    });
    const accept = async (handle: string, note: string, opts: { labelMode?: "none" | "return_license" | "standard_license"; order?: Record<string, unknown> } = {}) => {
      mockGenerateShopifyReturnLabel.mockClear();
      mockSendReturnMail.mockClear();
      mockShopifyGraphQL.mockReset();
      mockShopifyGraphQL.mockImplementation(async (query: string) => {
        if (query.includes("query ReturnDetailForAccept")) return detail(handle, note, opts.order);
        if (query.includes("mutation ReturnApproveRequest")) {
          return { data: { returnApproveRequest: { return: { id: "gid://shopify/Return/88", name: "#6300-R1", status: "OPEN", reverseFulfillmentOrders: { edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/8" } }] }, order: { id: "gid://shopify/Order/6300", name: "#6300", customer: { id: "gid://shopify/Customer/3" } } }, userErrors: [] } } };
        }
        if (query.includes("mutation CreateReverseDeliveryWithExternalLabel")) throw new Error("no reverse delivery for an EU order");
        return { data: {} };
      });
      const result = await acceptRequestedShopifyReturn("gid://shopify/Return/88", { publicBaseUrl: "https://solution.resell-lausanne.ch", labelMode: opts.labelMode });
      const approve = mockShopifyGraphQL.mock.calls.find(([q]) => String(q).includes("mutation ReturnApproveRequest"));
      return { result, approve, mail: mockSendReturnMail.mock.calls.at(-1)?.[1], stored: prismaMock.marketplaceReturn.upsert.mock.calls.at(-1)?.[0].create };
    };
    const mailerReady = () => {
      vi.stubEnv("POSTMARK_SERVER_TOKEN", "test-token");
      vi.stubEnv("POSTMARK_FROM_EMAIL", "contact@example.com");
      vi.stubEnv("RETURN_MAILS", "on");
    };
    afterEach(() => {
      vi.unstubAllEnvs();
      mockSendReturnMail.mockResolvedValue({ sent: false, reason: "test" });
    });

    it("never gets a Post label, whatever the SAV picks: our mail gives the return address and says the postage is the customer's", async () => {
      mailerReady();
      mockSendReturnMail.mockResolvedValue({ sent: true });
      for (const labelMode of [undefined, "return_license", "standard_license"] as const) {
        const { result, approve, mail, stored } = await accept("size-too-small", "[Choix client : remboursement carte/TWINT]", { labelMode });
        expect(result.labelMode).toBe("none");
        expect(result.returnTrackingNumber ?? null).toBeNull();
        expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
        // Our mail speaks: Shopify's own notification is switched off.
        expect(approve?.[1].input.notifyCustomer).toBe(false);
        expect(mockSendReturnMail).toHaveBeenCalledTimes(1);
        expect(mockSendReturnMail.mock.calls[0][0]).toBe("kunde@example.de");
        expect(mail.subject).toBe("Ihre Rücksendung ist genehmigt – Bestellung #6300");
        expect(mail.textBody).toContain("Senden Sie das Paket auf eigene Kosten an folgende Adresse: Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Schweiz.");
        expect(mail.textBody).toContain("Legen Sie die Bestellnummer #6300 in das Paket. Geben Sie auf der Zollerklärung «Rücksendung – Retourware» an.");
        expect(mail.textBody).not.toMatch(/Etikett|Poststelle|Schalter|vorfrankiert/i);
        // Paid in EUR: the shop's CHF amount is not said.
        expect(mail.textBody).toContain("erstatten wir Ihnen den Preis des Artikels");
        expect(mail.textBody).not.toContain("CHF");
        expect(stored.rawJson.form).toEqual({ labelMode: "none", refundChoice: "original_payment" });
        expect(stored.rawJson.acceptedMail.by).toBe("shop");
        expect(stored.rawJson.generatedLabel).toBeNull();
        expect(stored.returnLabelNumber).toBeNull();
      }
    });

    it("store credit: no prepaid label either; an order paid in CHF keeps its amounts", async () => {
      mailerReady();
      mockSendReturnMail.mockResolvedValue({ sent: true });
      const { result, mail } = await accept("size-too-small", "[Choix client : avoir magasin +5 %]", { order: { presentmentCurrencyCode: "CHF", customerLocale: "fr" } });
      expect(result).toMatchObject({ labelMode: "none", refundChoice: "store_credit" });
      expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
      expect(mail.textBody).toContain("Envoyez le colis à vos frais à l'adresse suivante : Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Suisse.");
      expect(mail.textBody).toContain("avoir de CHF 160.00");
      expect(mail.textBody).not.toMatch(/étiquette|office de poste/);
    });

    it("a defect or a wrong article: the address without « at your expense », still at no cost for the customer", async () => {
      mailerReady();
      mockSendReturnMail.mockResolvedValue({ sent: true });
      const { result, mail } = await accept("defective", "", { order: { customerLocale: "fr" } });
      expect(result.labelMode).toBe("none");
      expect(mockGenerateShopifyReturnLabel).not.toHaveBeenCalled();
      expect(mail.textBody).toContain("Envoyez le colis à l'adresse suivante : Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Suisse.");
      expect(mail.textBody).not.toContain("à vos frais");
      expect(mail.textBody).toContain("sans aucun frais pour vous");
    });

    it("our mailer cannot send: Shopify notifies at the approval; it fails on the way: the file says nobody told the customer", async () => {
      // No mailer configured (the test default).
      const off = await accept("size-too-small", "");
      expect(off.approve?.[1].input.notifyCustomer).toBe(true);
      expect(off.stored.rawJson.acceptedMail.by).toBe("shopify");
      mailerReady();
      mockSendReturnMail.mockResolvedValue({ sent: false, reason: "postmark down" });
      const failed = await accept("size-too-small", "");
      expect(failed.approve?.[1].input.notifyCustomer).toBe(false);
      expect(failed.stored.rawJson.acceptedMail).toMatchObject({ by: "none", reason: "postmark down" });
    });

    it("the request list says so: no label to choose for an EU order, the Swiss default is untouched", async () => {
      const orderNode = (country: string | null) => ({
        node: {
          id: `gid://shopify/Order/${country}`,
          name: `#${country}`,
          ...(country ? { shippingAddress: { countryCodeV2: country } } : {}),
          returns: {
            edges: [
              {
                node: {
                  id: `gid://shopify/Return/${country}`,
                  name: `#${country}-R1`,
                  status: "REQUESTED",
                  createdAt: "2026-12-20T10:00:00Z",
                  reverseFulfillmentOrders: { edges: [] },
                  returnLineItems: { edges: [{ node: { id: `gid://shopify/ReturnLineItem/${country}`, quantity: 1, customerNote: "[Choix client : avoir magasin +5 %]", returnReasonDefinition: { handle: "too-small", name: "Too small" }, fulfillmentLineItem: { lineItem: { title: "Nike Dunk", sku: "SKU", originalUnitPriceSet: { shopMoney: { amount: "150.00", currencyCode: "CHF" } } } } } }] },
                },
              },
            ],
          },
        },
      });
      mockShopifyGraphQL.mockReset();
      mockShopifyGraphQL.mockResolvedValueOnce({ data: { orders: { edges: [orderNode("FR"), orderNode("CH"), orderNode(null)] } } });
      const { returns } = await listRequestedShopifyReturns();
      const byOrder = Object.fromEntries(returns.map((r) => [r.orderName, { euDelivery: r.euDelivery, defaultLabelMode: r.defaultLabelMode }]));
      expect(byOrder).toEqual({
        "#FR": { euDelivery: true, defaultLabelMode: "none" },
        "#CH": { euDelivery: false, defaultLabelMode: "standard_license" },
        "#null": { euDelivery: false, defaultLabelMode: "standard_license" },
      });
      // A voluntary return from the EU is a withdrawal: the SAV is told it is a legal right.
      expect(Object.fromEntries(returns.map((r) => [r.orderName, r.euWithdrawal]))).toEqual({ "#FR": true, "#CH": false, "#null": false });
    });

    it("an EU withdrawal cannot be refused for a reason of the shop: only because the 14 days are over", async () => {
      const decline = async (handle: string, reason: "OTHER" | "FINAL_SALE" | "RETURN_PERIOD_ENDED", order?: Record<string, unknown>) => {
        mockShopifyGraphQL.mockReset();
        mockShopifyGraphQL.mockImplementation(async (query: string) => {
          if (query.includes("query ReturnDetailForAccept")) return detail(handle, "", order);
          if (query.includes("mutation ReturnDeclineRequest")) return { data: { returnDeclineRequest: { return: { id: "gid://shopify/Return/88", name: "#6300-R1", status: "DECLINED" }, userErrors: [] } } };
          return { data: {} };
        });
        const sentToShopify = () => mockShopifyGraphQL.mock.calls.some(([q]) => String(q).includes("mutation ReturnDeclineRequest"));
        try {
          const r = await declineRequestedShopifyReturn("gid://shopify/Return/88", { reason, note: "non" });
          return { status: r.status, sentToShopify: sentToShopify() };
        } catch (err) {
          return { code: (err as { code?: string }).code, sentToShopify: sentToShopify() };
        }
      };
      // The customer's own will, delivered in the EU: the shop's reasons do not hold, nothing reaches Shopify.
      expect(await decline("size-too-small", "OTHER")).toEqual({ code: "EU_WITHDRAWAL_NOT_REFUSABLE", sentToShopify: false });
      expect(await decline("unwanted", "FINAL_SALE")).toEqual({ code: "EU_WITHDRAWAL_NOT_REFUSABLE", sentToShopify: false });
      // The 14 days after delivery are over: the one ground left.
      expect(await decline("size-too-small", "RETURN_PERIOD_ENDED")).toEqual({ status: "DECLINED", sentToShopify: true });
      // A defect claim is not a withdrawal: the SAV still decides.
      expect(await decline("defective", "OTHER")).toEqual({ status: "DECLINED", sentToShopify: true });
      // Delivered in Switzerland: nothing changes.
      expect(await decline("size-too-small", "OTHER", { shippingAddress: { countryCodeV2: "CH" } })).toEqual({ status: "DECLINED", sentToShopify: true });
    });
  });

  /** Shopify answers for the accept flow; `requestedAt` is the request date of the detail read (absent when undefined). */
  function mockAcceptFlow(requestedAt?: string) {
    mockShopifyGraphQL.mockImplementation(async (query: string) => {
      if (query.includes("query ReturnDetailForAccept")) {
        return {
          data: {
            return: {
              id: "gid://shopify/Return/77",
              name: "#7001-R1",
              status: "REQUESTED",
              ...(requestedAt === undefined ? {} : { createdAt: requestedAt }),
              returnLineItems: {
                edges: [
                  {
                    node: {
                      id: "gid://shopify/ReturnLineItem/7",
                      quantity: 1,
                      returnReasonDefinition: { handle: "too-small", name: "Too small" },
                      fulfillmentLineItem: {
                        lineItem: {
                          title: "Air Jordan 1",
                          sku: "AJ1-42",
                          originalUnitPriceSet: { shopMoney: { amount: "199.00", currencyCode: "CHF" } },
                        },
                      },
                    },
                  },
                ],
              },
              order: { id: "gid://shopify/Order/7001", name: "#7001", customer: { id: "gid://shopify/Customer/7" } },
            },
          },
        };
      }
      if (query.includes("mutation ReturnApproveRequest")) {
        // Our approve mutation does not ask for createdAt.
        return {
          data: {
            returnApproveRequest: {
              return: {
                id: "gid://shopify/Return/77",
                name: "#7001-R1",
                status: "OPEN",
                reverseFulfillmentOrders: { edges: [{ node: { id: "gid://shopify/ReverseFulfillmentOrder/7" } }] },
                order: { id: "gid://shopify/Order/7001", name: "#7001", customer: { id: "gid://shopify/Customer/7" } },
              },
              userErrors: [],
            },
          },
        };
      }
      if (query.includes("mutation CreateReverseDeliveryWithExternalLabel")) {
        return {
          data: {
            reverseDeliveryCreateWithShipping: {
              reverseDelivery: { id: "gid://shopify/ReverseDelivery/7", deliverable: null },
              userErrors: [],
            },
          },
        };
      }
      return { data: {} };
    });
  }

  it("keeps the Shopify request date when it accepts a return", async () => {
    mockAcceptFlow("2026-11-20T09:30:00Z");

    await acceptRequestedShopifyReturn("gid://shopify/Return/77", {
      publicBaseUrl: "https://solution.resell-lausanne.ch",
    });

    const payload = prismaMock.marketplaceReturn.upsert.mock.calls[0][0];
    for (const fields of [payload.create, payload.update]) {
      expect(fields.rawJson.return).toMatchObject({
        id: "gid://shopify/Return/77",
        name: "#7001-R1",
        status: "OPEN",
        createdAt: "2026-11-20T09:30:00Z",
      });
      // The rest of the approve payload is still stored.
      expect(fields.rawJson.return.reverseFulfillmentOrders.edges[0].node.id).toBe(
        "gid://shopify/ReverseFulfillmentOrder/7"
      );
    }
  });

  it("stores a null request date when Shopify gives none", async () => {
    mockAcceptFlow();

    await acceptRequestedShopifyReturn("gid://shopify/Return/77", {
      publicBaseUrl: "https://solution.resell-lausanne.ch",
    });

    const payload = prismaMock.marketplaceReturn.upsert.mock.calls[0][0];
    expect(payload.create.rawJson.return).toHaveProperty("createdAt", null);
    expect(payload.update.rawJson.return).toHaveProperty("createdAt", null);
  });

  it("syncs OPEN Shopify returns into local pending list", async () => {
    mockShopifyGraphQL.mockResolvedValueOnce({
      data: {
        orders: {
          edges: [
            {
              node: {
                id: "gid://shopify/Order/6326",
                name: "#6326",
                email: "buyer@example.com",
                customer: null,
                returns: {
                  edges: [
                    {
                      node: {
                        id: "gid://shopify/Return/open",
                        name: "#6326-R1",
                        status: "OPEN",
                        createdAt: "2026-07-07T11:56:00Z",
                        reverseFulfillmentOrders: {
                          edges: [
                            {
                              node: {
                                id: "gid://shopify/ReverseFulfillmentOrder/1",
                                reverseDeliveries: {
                                  edges: [
                                    {
                                      node: {
                                        id: "gid://shopify/ReverseDelivery/1",
                                        deliverable: {
                                          label: {
                                            publicFileUrl:
                                              "https://cdn.shopify.com/label.pdf",
                                          },
                                          tracking: {
                                            number: "99.6000.9999.0000.11",
                                            url: "https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.6000.9999.0000.11",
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
                        returnLineItems: {
                          edges: [
                            {
                              node: {
                                id: "gid://shopify/ReturnLineItem/1",
                                quantity: 1,
                                fulfillmentLineItem: {
                                  lineItem: {
                                    title: "Air Jordan 1",
                                    sku: "AJ1-42",
                                    originalUnitPriceSet: {
                                      shopMoney: { amount: "199.00", currencyCode: "CHF" },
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
            },
          ],
        },
      },
    });
    prismaMock.marketplaceReturn.findMany.mockResolvedValueOnce([]);

    const result = await syncShopifyReturnsFromAdmin();
    expect(result.upserted).toBe(1);
    expect(result.requestedCount).toBe(0);
    expect(prismaMock.marketplaceReturn.upsert).toHaveBeenCalledTimes(1);
    // The admin sync stores the Shopify request date too.
    expect(prismaMock.marketplaceReturn.upsert.mock.calls[0][0].create.rawJson.return.createdAt).toBe(
      "2026-07-07T11:56:00Z"
    );
    expect(prismaMock.marketplaceReturnSyncCursor.upsert).toHaveBeenCalledTimes(1);
  });

  it("keeps the delivery country stored at opening when it re-syncs a return", async () => {
    mockShopifyGraphQL.mockResolvedValueOnce({
      data: {
        orders: {
          edges: [
            {
              node: {
                id: "gid://shopify/Order/6327",
                name: "#6327",
                email: "buyer@example.com",
                customer: null,
                returns: {
                  edges: [
                    {
                      node: {
                        id: "gid://shopify/Return/eu",
                        name: "#6327-R1",
                        status: "OPEN",
                        createdAt: "2026-12-10T11:56:00Z",
                        reverseFulfillmentOrders: { edges: [] },
                        returnLineItems: {
                          edges: [
                            {
                              node: {
                                id: "gid://shopify/ReturnLineItem/2",
                                quantity: 1,
                                fulfillmentLineItem: {
                                  lineItem: {
                                    title: "Air Jordan 1",
                                    sku: "AJ1-42",
                                    originalUnitPriceSet: { shopMoney: { amount: "199.00", currencyCode: "CHF" } },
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
            },
          ],
        },
      },
    });
    prismaMock.marketplaceReturn.findMany.mockResolvedValueOnce([
      {
        externalReturnId: "gid://shopify/Return/eu",
        localStatus: "pending_receipt",
        rawJson: { order: { id: "gid://shopify/Order/6327", name: "#6327", countryCode: "FR" } },
      },
    ]);

    await syncShopifyReturnsFromAdmin();
    const order = prismaMock.marketplaceReturn.upsert.mock.calls[0][0].update.rawJson.order;
    expect(order).toMatchObject({ id: "gid://shopify/Order/6327", name: "#6327", email: "buyer@example.com", countryCode: "FR" });
  });
});
