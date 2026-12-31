import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import {
  ShopifyReturnRequestError,
  type ReturnLabelMode,
} from "@/shopify/returns/createAndOpenReturn";
import { isVoluntaryReturnReason } from "@/lib/sav/returnFees";
import {
  parseRefundChoiceFromNote,
  type CustomerRefundChoice,
} from "@/shopify/returns/refundPreference";
import { frankingLicenseForLabelMode, generateShopifyReturnLabel } from "@/shopify/returns/label";
import { buildReturnAcceptedMail, returnMailCase, returnMailReady, sendReturnMail } from "@/lib/sav/returnMail";
import { mailLanguageFromLocale, mailLanguageFromEmailDomain } from "@/app/lib/mailer/language";
import { RETURN_FEE_POLICY, isEuCountry, isEuWithdrawal } from "@/lib/sav/returnFees";
import {
  fetchShopifyReturnLineItems,
  mergeReturnLineItemsForStorage,
  normalizeReturnLineItemGid,
} from "@/shopify/returns/returnLineItemsForReceipt";

type ShopifyReturnUserError = {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
};

export type RequestedShopifyReturnLine = {
  id: string;
  title: string;
  sku: string | null;
  variantTitle: string | null;
  quantity: number;
  unitAmount: number | null;
  currencyCode: string | null;
  returnReason: string | null;
  returnReasonLabel: string | null;
  customerNote: string | null;
  restockingFeePercent: number | null;
  restockingFeeAmount: number | null;
};

export type RequestedShopifyReturn = {
  returnId: string;
  returnName: string;
  status: string;
  createdAt: string | null;
  orderId: string;
  orderName: string;
  lineItems: RequestedShopifyReturnLine[];
  totalAmount: number | null;
  currency: string;
  alreadyTracked: boolean;
  /** What the customer asked for on the portal (money back to the card, or store credit), null if not stated. */
  refundChoice: CustomerRefundChoice | null;
  /** Label rule applied on accept unless the SAV overrides it: customer pays (voluntary) or we pay (defect...). */
  defaultLabelMode: ReturnLabelMode;
  /** Delivered in the EU: never a Post label (it only works from Switzerland and Liechtenstein), whatever is chosen. */
  euDelivery: boolean;
  /**
   * An EU withdrawal (delivered in the EU, sent back of the customer's own will): a legal right for 14 days after
   * delivery. The SAV can only refuse it because that period is over (see declineRequestedShopifyReturn).
   */
  euWithdrawal: boolean;
};

type AcceptRequestedResult = {
  success: true;
  returnId: string;
  status: string;
  orderId: string;
  name: string;
  returnLabelUrl?: string | null;
  returnTrackingNumber?: string | null;
  reverseDeliveryId?: string | null;
  labelMode?: ReturnLabelMode;
  refundChoice?: CustomerRefundChoice | null;
};

const SHOPIFY_ACTIVE_RETURN_ORDER_QUERY =
  "return_status:return_requested OR return_status:in_progress";

/** Rows the ops console is working on (received, awaiting refund, refused); the admin sync leaves them alone. */
const OPS_CONSOLE_OWNED_STATUSES = new Set(["inspecting", "inspected", "refunding", "rejected"]);

const TERMINAL_SHOPIFY_RETURN_STATUSES = new Set([
  "CLOSED",
  "DECLINED",
  "CANCELED",
  "CANCELLED",
]);

const RETURN_LINE_LIST_FIELDS = /* GraphQL */ `
  returnLineItems(first: 10) {
    edges {
      node {
        ... on ReturnLineItem {
          id
          quantity
          customerNote
          restockingFee {
            percentage
            amountSet {
              shopMoney {
                amount
                currencyCode
              }
            }
          }
          returnReasonDefinition {
            handle
            name
          }
          fulfillmentLineItem {
            lineItem {
              title
              sku
              variantTitle
              originalUnitPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
            }
          }
        }
      }
    }
  }
`;

const RETURN_LINE_SYNC_FIELDS = /* GraphQL */ `
  returnLineItems(first: 20) {
    edges {
      node {
        ... on ReturnLineItem {
          id
          quantity
          customerNote
          restockingFee {
            percentage
            amountSet {
              shopMoney {
                amount
                currencyCode
              }
            }
          }
          returnReasonDefinition {
            handle
            name
          }
          fulfillmentLineItem {
            lineItem {
              id
              title
              name
              sku
              variantTitle
              originalUnitPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
            }
          }
        }
      }
    }
  }
`;

const REQUESTED_RETURNS_ORDERS_QUERY = /* GraphQL */ `
query RequestedReturnsOrders($first: Int!, $query: String!, $after: String) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
    pageInfo {
      hasNextPage
      endCursor
    }
    edges {
      node {
        id
        name
        returnStatus
        shippingAddress {
          countryCodeV2
        }
        returns(first: 5) {
          edges {
            node {
              id
              name
              status
              createdAt
              reverseFulfillmentOrders(first: 1) {
                edges {
                  node {
                    id
                  }
                }
              }
              ${RETURN_LINE_LIST_FIELDS}
            }
          }
        }
      }
    }
  }
}
`;

const SHOPIFY_RETURNS_SYNC_ORDERS_QUERY = /* GraphQL */ `
query ShopifyReturnsSyncOrders($first: Int!, $query: String!, $after: String) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
    pageInfo {
      hasNextPage
      endCursor
    }
    edges {
      node {
        id
        name
        returnStatus
        email
        customer {
          id
          defaultEmailAddress {
            emailAddress
          }
        }
        returns(first: 10) {
          edges {
            node {
              id
              name
              status
              createdAt
              reverseFulfillmentOrders(first: 3) {
                edges {
                  node {
                    id
                    reverseDeliveries(first: 3) {
                      edges {
                        node {
                          id
                          deliverable {
                            ... on ReverseDeliveryShippingDeliverable {
                              label {
                                publicFileUrl
                              }
                              tracking {
                                number
                                url
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
              ${RETURN_LINE_SYNC_FIELDS}
            }
          }
        }
      }
    }
  }
}
`;

const RETURN_DETAIL_FOR_ACCEPT_QUERY = /* GraphQL */ `
query ReturnDetailForAccept($id: ID!) {
  return(id: $id) {
    id
    name
    status
    createdAt
    returnLineItems(first: 50) {
      edges {
        node {
          ... on ReturnLineItem {
            id
            quantity
            customerNote
            restockingFee {
              percentage
              amountSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
            }
            returnReasonDefinition {
              handle
              name
            }
            fulfillmentLineItem {
              id
              lineItem {
                id
                title
                name
                sku
                variantTitle
                originalUnitPriceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
        }
      }
    }
    order {
      id
      name
      email
      customerLocale
      presentmentCurrencyCode
      shippingAddress {
        countryCodeV2
      }
      customer {
        id
        firstName
        defaultEmailAddress {
          emailAddress
        }
      }
    }
  }
}
`;

const RETURN_APPROVE_MUTATION = /* GraphQL */ `
mutation ReturnApproveRequest($input: ReturnApproveRequestInput!) {
  returnApproveRequest(input: $input) {
    return {
      id
      name
      status
      reverseFulfillmentOrders(first: 10) {
        edges {
          node {
            id
          }
        }
      }
      order {
        id
        name
        customer {
          id
          defaultEmailAddress {
            emailAddress
          }
        }
      }
    }
    userErrors {
      code
      field
      message
    }
  }
}
`;

const RETURN_REVERSE_FULFILLMENTS_QUERY = /* GraphQL */ `
query ReturnReverseFulfillmentOrders($id: ID!) {
  return(id: $id) {
    id
    reverseFulfillmentOrders(first: 10) {
      edges {
        node {
          id
        }
      }
    }
  }
}
`;

const REVERSE_DELIVERY_CREATE_MUTATION = /* GraphQL */ `
mutation CreateReverseDeliveryWithExternalLabel(
  $reverseFulfillmentOrderId: ID!
  $labelFileUrl: URL!
  $trackingNumber: String
  $trackingUrl: URL
  $notifyCustomer: Boolean!
) {
  reverseDeliveryCreateWithShipping(
    reverseFulfillmentOrderId: $reverseFulfillmentOrderId
    labelInput: { fileUrl: $labelFileUrl }
    reverseDeliveryLineItems: []
    trackingInput: { number: $trackingNumber, url: $trackingUrl }
    notifyCustomer: $notifyCustomer
  ) {
    reverseDelivery {
      id
      deliverable {
        ... on ReverseDeliveryShippingDeliverable {
          label {
            publicFileUrl
          }
          tracking {
            number
            url
          }
        }
      }
    }
    userErrors {
      code
      field
      message
    }
  }
}
`;

function assertNoReturnUserErrors(
  payloadName: string,
  userErrors: ShopifyReturnUserError[] | undefined
) {
  if (!userErrors?.length) return;
  throw new ShopifyReturnRequestError(
    "SHOPIFY_USER_ERROR",
    `${payloadName} failed`,
    422,
    userErrors
  );
}

function mapReturnLine(
  node: any
): RequestedShopifyReturnLine {
  const id = normalizeReturnLineItemGid(node?.id) ?? "";
  const lineItem = node?.fulfillmentLineItem?.lineItem;
  const money = lineItem?.originalUnitPriceSet?.shopMoney;
  const restockMoney = node?.restockingFee?.amountSet?.shopMoney;
  const reasonDef = node?.returnReasonDefinition;
  return {
    id,
    title: String(lineItem?.title || lineItem?.name || "Item"),
    sku: lineItem?.sku ?? null,
    variantTitle: lineItem?.variantTitle ?? null,
    quantity: Number(node?.quantity ?? 0),
    unitAmount: money?.amount != null ? Number(money.amount) : null,
    currencyCode: money?.currencyCode ?? null,
    returnReason: reasonDef?.handle ?? null,
    returnReasonLabel: reasonDef?.name ?? null,
    customerNote: node?.customerNote ?? null,
    restockingFeePercent:
      node?.restockingFee?.percentage != null
        ? Number(node.restockingFee.percentage)
        : null,
    restockingFeeAmount:
      restockMoney?.amount != null ? Number(restockMoney.amount) : null,
  };
}

function buildRequestedReturn(
  returnNode: any,
  orderNode: { id: string; name: string; shippingAddress?: { countryCodeV2?: string | null } | null },
  trackedIds: Set<string>
): RequestedShopifyReturn | null {
  const status = String(returnNode?.status || "").toUpperCase();
  if (status !== "REQUESTED") {
    return null;
  }

  const hasReverseFulfillment =
    (returnNode?.reverseFulfillmentOrders?.edges?.length ?? 0) > 0;
  if (hasReverseFulfillment) {
    return null;
  }

  const returnId = String(returnNode.id || "");
  if (trackedIds.has(returnId)) {
    return null;
  }

  const lineItems: RequestedShopifyReturnLine[] =
    returnNode?.returnLineItems?.edges
      ?.map((edge: any) => mapReturnLine(edge?.node))
      .filter((line: RequestedShopifyReturnLine) => Boolean(line.id)) ?? [];
  if (!lineItems.length) return null;

  const currency =
    lineItems.find((line: RequestedShopifyReturnLine) => line.currencyCode)?.currencyCode ??
    "CHF";
  const totalAmount = lineItems.reduce((sum: number, line: RequestedShopifyReturnLine) => {
    if (line.unitAmount == null) return sum;
    return sum + line.unitAmount * line.quantity;
  }, 0);
  const euDelivery = isEuCountry(orderNode.shippingAddress?.countryCodeV2);

  return {
    returnId,
    returnName: String(returnNode.name || returnId),
    status,
    createdAt: returnNode.createdAt ?? null,
    orderId: orderNode.id,
    orderName: orderNode.name,
    lineItems,
    totalAmount: Number.isFinite(totalAmount) ? Number(totalAmount.toFixed(2)) : null,
    currency,
    alreadyTracked: false,
    refundChoice: refundChoiceOfLines(lineItems),
    defaultLabelMode: euDelivery ? "none" : defaultLabelModeOfLines(lineItems),
    euDelivery,
    euWithdrawal: isEuWithdrawalRequest(orderNode.shippingAddress?.countryCodeV2, lineItems),
  };
}

/** A requested return that is an EU withdrawal: delivered in the EU and every line sent back of the customer's own will. */
function isEuWithdrawalRequest(countryCode: string | null | undefined, lineItems: RequestedShopifyReturnLine[]): boolean {
  return isEuWithdrawal({ countryCode, reasonCodes: lineItems.map((line) => line.returnReason ?? line.returnReasonLabel) });
}

function hasReverseFulfillment(returnNode: any): boolean {
  return (returnNode?.reverseFulfillmentOrders?.edges?.length ?? 0) > 0;
}

function extractReverseDeliveryFromReturn(returnNode: any): {
  reverseFulfillmentOrderId: string | null;
  reverseDeliveryId: string | null;
  labelPublicUrl: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
} {
  for (const rfoEdge of returnNode?.reverseFulfillmentOrders?.edges ?? []) {
    const rfoId = String(rfoEdge?.node?.id || "").trim();
    for (const deliveryEdge of rfoEdge?.node?.reverseDeliveries?.edges ?? []) {
      const deliverable = deliveryEdge?.node?.deliverable;
      const trackingNumber = String(deliverable?.tracking?.number || "").trim() || null;
      const labelPublicUrl = String(deliverable?.label?.publicFileUrl || "").trim() || null;
      const trackingUrl = String(deliverable?.tracking?.url || "").trim() || null;
      if (trackingNumber || labelPublicUrl || trackingUrl) {
        return {
          reverseFulfillmentOrderId: rfoId || null,
          reverseDeliveryId: String(deliveryEdge?.node?.id || "").trim() || null,
          labelPublicUrl,
          trackingNumber,
          trackingUrl,
        };
      }
    }
    if (rfoId) {
      return {
        reverseFulfillmentOrderId: rfoId,
        reverseDeliveryId: null,
        labelPublicUrl: null,
        trackingNumber: null,
        trackingUrl: null,
      };
    }
  }
  return {
    reverseFulfillmentOrderId: null,
    reverseDeliveryId: null,
    labelPublicUrl: null,
    trackingNumber: null,
    trackingUrl: null,
  };
}

function shouldUpsertShopifyReturnForSync(
  returnNode: any,
  existing: { localStatus: string } | null
): boolean {
  const status = String(returnNode?.status || "").toUpperCase();
  if (TERMINAL_SHOPIFY_RETURN_STATUSES.has(status)) return false;
  if (existing?.localStatus === "completed") return false;
  if (existing && OPS_CONSOLE_OWNED_STATUSES.has(existing.localStatus)) return false;
  if (status === "OPEN") return true;
  if (status === "REQUESTED" && hasReverseFulfillment(returnNode)) return true;
  return false;
}

async function fetchActiveReturnOrdersPaginated(options: {
  graphqlQuery: string;
  query: string;
  pageSize: number;
  maxPages: number;
  errorMessage: string;
}): Promise<Array<{ node: any }>> {
  const edges: Array<{ node: any }> = [];
  let after: string | undefined;

  for (let page = 0; page < options.maxPages; page += 1) {
    const variables: {
      first: number;
      query: string;
      after?: string;
    } = {
      first: options.pageSize,
      query: options.query,
    };
    if (after) variables.after = after;

    const result: Awaited<
      ReturnType<
        typeof shopifyGraphQL<{
          orders: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            edges: Array<{ node: any }>;
          };
        }>
      >
    > = await shopifyGraphQL(options.graphqlQuery, variables);

    if (result.errors?.length) {
      throw new ShopifyReturnRequestError(
        "SERVER_ERROR",
        options.errorMessage,
        502,
        result.errors
      );
    }

    const batch = result.data?.orders?.edges ?? [];
    edges.push(...batch);

    const pageInfo = result.data?.orders?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }

  return edges;
}


export async function syncShopifyReturnsFromAdmin(options: {
  limit?: number;
} = {}): Promise<{
  success: true;
  upserted: number;
  requestedCount: number;
  syncedAt: string;
}> {
  const pageSize = Math.min(Math.max(options.limit ?? 12, 1), 20);
  const orderEdges = await fetchActiveReturnOrdersPaginated({
    graphqlQuery: SHOPIFY_RETURNS_SYNC_ORDERS_QUERY,
    query: SHOPIFY_ACTIVE_RETURN_ORDER_QUERY,
    pageSize,
    maxPages: 8,
    errorMessage: "Failed to sync Shopify returns",
  });
  const syncedAt = new Date().toISOString();
  let upserted = 0;
  let requestedCount = 0;

  const candidateReturnIds: string[] = [];
  for (const edge of orderEdges) {
    for (const returnEdge of edge?.node?.returns?.edges ?? []) {
      const returnId = String(returnEdge?.node?.id || "").trim();
      if (returnId) candidateReturnIds.push(returnId);
    }
  }

  const existingRows = candidateReturnIds.length
    ? await prisma.marketplaceReturn.findMany({
        where: {
          platform: "shopify",
          externalReturnId: { in: candidateReturnIds },
        },
        select: { externalReturnId: true, localStatus: true, rawJson: true },
      })
    : [];
  const existingByReturnId = new Map(
    existingRows.map((row) => [String(row.externalReturnId || ""), row])
  );

  for (const edge of orderEdges) {
    const orderNode = edge?.node;
    if (!orderNode?.id) continue;
    const orderEmail =
      String(orderNode?.email || "").trim() ||
      String(orderNode?.customer?.defaultEmailAddress?.emailAddress || "").trim() ||
      null;

    for (const returnEdge of orderNode.returns?.edges ?? []) {
      const returnNode = returnEdge?.node;
      if (!returnNode?.id) continue;

      const status = String(returnNode.status || "").toUpperCase();
      const lineItems =
        returnNode.returnLineItems?.edges
          ?.map((lineEdge: any) => mapReturnLine(lineEdge?.node))
          .filter((line: RequestedShopifyReturnLine) => Boolean(line.id)) ?? [];
      if (!lineItems.length) continue;

      const existing = existingByReturnId.get(returnNode.id) ?? null;
      if (status === "REQUESTED" && !hasReverseFulfillment(returnNode) && !existing) {
        requestedCount += 1;
      }

      if (!shouldUpsertShopifyReturnForSync(returnNode, existing)) continue;

      const firstLine = lineItems[0];
      const currency =
        lineItems.find((line: RequestedShopifyReturnLine) => line.currencyCode)?.currencyCode ??
        "CHF";
      const totalAmount = lineItems.reduce((sum: number, line: RequestedShopifyReturnLine) => {
        if (line.unitAmount == null) return sum;
        return sum + line.unitAmount * line.quantity;
      }, 0);
      const returnAmount = Number.isFinite(totalAmount) ? Number(totalAmount.toFixed(2)) : 0;
      const reverseDelivery = extractReverseDeliveryFromReturn(returnNode);
      const existingRaw = ((existing?.rawJson as Record<string, unknown> | null) ?? {}) as Record<
        string,
        unknown
      >;
      // An exchange stays an exchange: the sync must not turn it back into « too small » (lib/sav/exchangeState.ts).
      const isExchange = (existingRaw.customerExchange as { intent?: unknown } | undefined)?.intent === "exchange";
      const returnReasonCode = isExchange ? "EXCHANGE" : firstLine.returnReason ?? "OTHER";
      const returnReasonLabel = isExchange ? "Échange de taille" : firstLine.returnReasonLabel ?? "Other";
      const mergedLineItems = mergeReturnLineItemsForStorage(existingRaw.lineItems, lineItems);
      const existingOrder =
        existingRaw.order && typeof existingRaw.order === "object" ? (existingRaw.order as Record<string, unknown>) : {};
      const nextRawJson = {
        ...existingRaw,
        order: {
          // Keeps what the opening stored (e.g. the delivery country, for the EU full refund).
          ...existingOrder,
          id: orderNode.id,
          name: orderNode.name,
          email: orderEmail,
          customerId: orderNode.customer?.id ?? null,
        },
        return: {
          id: returnNode.id,
          name: returnNode.name,
          status,
          createdAt: returnNode.createdAt ?? null,
        },
        reverseFulfillmentOrderId: reverseDelivery.reverseFulfillmentOrderId,
        reverseDelivery: {
          id: reverseDelivery.reverseDeliveryId,
          labelPublicFileUrl: reverseDelivery.labelPublicUrl,
          trackingNumber: reverseDelivery.trackingNumber,
          trackingUrl: reverseDelivery.trackingUrl,
        },
        lineItems: mergedLineItems,
      };

      await prisma.marketplaceReturn.upsert({
        where: {
          platform_externalReturnId: {
            platform: "shopify",
            externalReturnId: returnNode.id,
          },
        },
        create: {
          platform: "shopify",
          externalReturnId: returnNode.id,
          externalOrderId: orderNode.name || orderNode.id,
          externalOrderLineId: null,
          productId: null,
          productTitle:
            lineItems.length > 1
              ? `${firstLine.title} (+${lineItems.length - 1} more)`
              : firstLine.title,
          sku: firstLine.sku,
          returnLabelNumber: reverseDelivery.trackingNumber,
          returnAmount,
          currency,
          returnReasonCode,
          returnReasonLabel,
          miraklStatus: status,
          localStatus: "pending_receipt",
          processStep: "pending",
          syncedAt: new Date(),
          quantity: lineItems.reduce(
            (sum: number, line: RequestedShopifyReturnLine) => sum + line.quantity,
            0
          ),
          apiSource: "shopify-admin-sync",
          rawJson: nextRawJson,
          auditLogJson: [
            {
              at: syncedAt,
              step: "shopify_return_sync",
              ok: true,
              status,
            },
          ],
        },
        update: {
          externalOrderId: orderNode.name || orderNode.id,
          productTitle:
            lineItems.length > 1
              ? `${firstLine.title} (+${lineItems.length - 1} more)`
              : firstLine.title,
          sku: firstLine.sku,
          returnLabelNumber: reverseDelivery.trackingNumber ?? undefined,
          returnAmount,
          currency,
          returnReasonCode,
          returnReasonLabel,
          miraklStatus: status,
          syncedAt: new Date(),
          quantity: lineItems.reduce(
            (sum: number, line: RequestedShopifyReturnLine) => sum + line.quantity,
            0
          ),
          rawJson: nextRawJson,
        },
      });
      upserted += 1;
    }
  }

  await prisma.marketplaceReturnSyncCursor.upsert({
    where: { platform: "shopify" },
    create: {
      platform: "shopify",
      lastSuccessfulSyncAt: new Date(),
    },
    update: {
      lastSuccessfulSyncAt: new Date(),
    },
  });

  return { success: true, upserted, requestedCount, syncedAt };
}

export async function listRequestedShopifyReturns(options: {
  limit?: number;
} = {}): Promise<{ success: true; returns: RequestedShopifyReturn[] }> {
  const pageSize = Math.min(Math.max(options.limit ?? 20, 1), 25);
  const query = SHOPIFY_ACTIVE_RETURN_ORDER_QUERY;

  const orderEdges = await fetchActiveReturnOrdersPaginated({
    graphqlQuery: REQUESTED_RETURNS_ORDERS_QUERY,
    query,
    pageSize,
    maxPages: 5,
    errorMessage: "Failed to list requested Shopify returns",
  });
  const candidateReturnIds: string[] = [];
  for (const edge of orderEdges) {
    for (const returnEdge of edge?.node?.returns?.edges ?? []) {
      const returnId = String(returnEdge?.node?.id || "").trim();
      if (returnId) candidateReturnIds.push(returnId);
    }
  }

  const trackedRows = candidateReturnIds.length
    ? await prisma.marketplaceReturn.findMany({
        where: {
          platform: "shopify",
          externalReturnId: { in: candidateReturnIds },
        },
        select: { externalReturnId: true },
      })
    : [];
  const trackedIds = new Set(
    trackedRows.map((row) => String(row.externalReturnId || "")).filter(Boolean)
  );

  const returns: RequestedShopifyReturn[] = [];
  const seen = new Set<string>();
  for (const edge of orderEdges) {
    const orderNode = edge?.node;
    if (!orderNode?.id) continue;
    for (const returnEdge of orderNode.returns?.edges ?? []) {
      const returnNode = returnEdge?.node;
      if (!returnNode?.id || seen.has(returnNode.id)) continue;
      const mapped = buildRequestedReturn(returnNode, orderNode, trackedIds);
      if (!mapped) continue;
      seen.add(returnNode.id);
      returns.push(mapped);
    }
  }

  returns.sort((a, b) => {
    const aTime = a.createdAt ? Date.parse(a.createdAt) : 0;
    const bTime = b.createdAt ? Date.parse(b.createdAt) : 0;
    return bTime - aTime;
  });

  return { success: true, returns };
}

/** The customer's refund choice, written in the note of his return lines by the portal. */
function refundChoiceOfLines(lines: RequestedShopifyReturnLine[]): CustomerRefundChoice | null {
  return lines.map((line) => parseRefundChoiceFromNote(line.customerNote)).find(Boolean) ?? null;
}

/**
 * Which Post label a return gets by default (rule of 2026-12-20, labels of 2026-12-23):
 * - store credit chosen, or the reason is on our side (defect, wrong item): a prepaid label on our shipping licence;
 * - card refund on a voluntary return: the Post return label without postage, the customer pays at the counter.
 */
function defaultLabelModeOfLines(lines: RequestedShopifyReturnLine[]): ReturnLabelMode {
  if (refundChoiceOfLines(lines) === "store_credit") return "standard_license";
  return lines.every((line) => isVoluntaryReturnReason(line.returnReason ?? line.returnReasonLabel))
    ? "return_license"
    : "standard_license";
}

export async function acceptRequestedShopifyReturn(
  returnId: string,
  options: { publicBaseUrl?: string; labelMode?: ReturnLabelMode } = {}
): Promise<AcceptRequestedResult> {
  const normalizedReturnId = String(returnId || "").trim();
  if (!normalizedReturnId) {
    throw new ShopifyReturnRequestError("VALIDATION_ERROR", "Missing returnId", 400);
  }

  const existing = await prisma.marketplaceReturn.findUnique({
    where: {
      platform_externalReturnId: {
        platform: "shopify",
        externalReturnId: normalizedReturnId,
      },
    },
  });
  if (existing) {
    throw new ShopifyReturnRequestError(
      "ALREADY_PROCESSED",
      "Return already accepted in our system",
      409
    );
  }

  const detailResult = await shopifyGraphQL<{
    return?: any;
  }>(RETURN_DETAIL_FOR_ACCEPT_QUERY, { id: normalizedReturnId });

  if (detailResult.errors?.length) {
    throw new ShopifyReturnRequestError(
      "SERVER_ERROR",
      "Failed to load return details",
      502,
      detailResult.errors
    );
  }

  const requestedReturn = detailResult.data?.return;
  if (!requestedReturn?.id) {
    throw new ShopifyReturnRequestError("NOT_FOUND", "Return not found", 404);
  }
  if (String(requestedReturn.status).toUpperCase() !== "REQUESTED") {
    throw new ShopifyReturnRequestError(
      "INVALID_STATE",
      `Return is not awaiting approval (status: ${requestedReturn.status})`,
      422
    );
  }

  const lineItems: RequestedShopifyReturnLine[] =
    requestedReturn.returnLineItems?.edges
      ?.map((edge: any) => mapReturnLine(edge?.node))
      .filter((line: RequestedShopifyReturnLine) => Boolean(line.id)) ?? [];
  if (!lineItems.length) {
    throw new ShopifyReturnRequestError(
      "VALIDATION_ERROR",
      "Return has no line items",
      422
    );
  }

  const refundChoice = refundChoiceOfLines(lineItems);
  // Delivered in the EU: the Post labels only work from Switzerland and Liechtenstein. Never a label there, whatever
  // was chosen: our mail gives the return address instead (lib/sav/returnAddress.ts).
  const euDelivery = isEuCountry(requestedReturn.order?.shippingAddress?.countryCodeV2);
  const labelMode: ReturnLabelMode = euDelivery ? "none" : options.labelMode ?? defaultLabelModeOfLines(lineItems);
  // Without a label Shopify tells the customer at the approval. For the EU our own mail does: Shopify only speaks
  // when our mailer cannot send.
  const approveNotifies = euDelivery ? !returnMailReady() : labelMode === "none";

  const approveResult = await shopifyGraphQL<{
    returnApproveRequest: {
      return?: {
        id: string;
        name: string;
        status: string;
        reverseFulfillmentOrders?: { edges?: Array<{ node?: { id?: string | null } | null }> } | null;
        order?: {
          id: string;
          name: string;
          customer?: {
            id?: string | null;
            defaultEmailAddress?: { emailAddress?: string | null } | null;
          } | null;
        } | null;
      } | null;
      userErrors: ShopifyReturnUserError[];
    };
  }>(RETURN_APPROVE_MUTATION, {
    input: { id: normalizedReturnId, notifyCustomer: approveNotifies },
  });

  if (approveResult.errors?.length) {
    throw new ShopifyReturnRequestError(
      "SERVER_ERROR",
      "Shopify returnApproveRequest failed",
      502,
      approveResult.errors
    );
  }

  assertNoReturnUserErrors(
    "returnApproveRequest",
    approveResult.data?.returnApproveRequest?.userErrors
  );

  const approvedReturn = approveResult.data?.returnApproveRequest?.return;
  if (!approvedReturn?.id) {
    throw new ShopifyReturnRequestError(
      "SERVER_ERROR",
      "Shopify returnApproveRequest returned no return id",
      502
    );
  }
  if (String(approvedReturn.status).toUpperCase() !== "OPEN") {
    throw new ShopifyReturnRequestError(
      "SHOPIFY_USER_ERROR",
      "Return was approved but not opened",
      422,
      { returnId: approvedReturn.id, status: approvedReturn.status }
    );
  }

  const approvedLines = await fetchShopifyReturnLineItems(approvedReturn.id);
  const storedLineItems = approvedLines.length ? approvedLines : lineItems;

  let reverseFulfillmentOrderId =
    approvedReturn.reverseFulfillmentOrders?.edges?.[0]?.node?.id ?? null;
  if (!reverseFulfillmentOrderId) {
    const reverseResult = await shopifyGraphQL<{
      return?: { reverseFulfillmentOrders?: { edges?: Array<{ node?: { id?: string | null } | null }> } | null } | null;
    }>(RETURN_REVERSE_FULFILLMENTS_QUERY, { id: approvedReturn.id });
    if (reverseResult.errors?.length) {
      throw new ShopifyReturnRequestError(
        "SERVER_ERROR",
        "Failed to fetch reverse fulfillment order",
        502,
        reverseResult.errors
      );
    }
    reverseFulfillmentOrderId =
      reverseResult.data?.return?.reverseFulfillmentOrders?.edges?.[0]?.node?.id ?? null;
  }
  if (!reverseFulfillmentOrderId) {
    throw new ShopifyReturnRequestError(
      "SERVER_ERROR",
      "Missing reverse fulfillment order on approved return",
      502
    );
  }

  const publicBaseUrl = String(options.publicBaseUrl || "").trim();
  let label: Awaited<ReturnType<typeof generateShopifyReturnLabel>> | null = null;
  let ourMail: { sent: boolean; reason?: string } = { sent: false };
  let reverseDelivery: {
    id?: string | null;
    deliverable?: {
      label?: { publicFileUrl?: string | null } | null;
      tracking?: { number?: string | null; url?: string | null } | null;
    } | null;
  } | null = null;

  // Our own mail, one per case (card, store credit, our fault), in the customer's language: with the label, or for
  // an EU delivery with our return address and no label.
  const sendAcceptedMail = async (made: Awaited<ReturnType<typeof generateShopifyReturnLabel>> | null) => {
    const mailTo = String(requestedReturn.order?.customer?.defaultEmailAddress?.emailAddress || requestedReturn.order?.email || "").trim();
    const voluntary = lineItems.every((line) => isVoluntaryReturnReason(line.returnReason ?? line.returnReasonLabel));
    const gross = lineItems.reduce((sum, line) => sum + (line.unitAmount ?? 0) * line.quantity, 0);
    const prepaid = labelMode === "standard_license";
    const asked = returnMailCase({ refundChoice, voluntary });
    // The mail follows the label really sent (the SAV can change it): "our fault, at no cost" never goes with a
    // label the customer pays. From the EU there is no label at all: our fault stays our fault.
    const kind = asked === "our_fault" && !prepaid && !euDelivery ? "card" : asked;
    const bonusOk = !euDelivery || RETURN_FEE_POLICY.euStoreCreditBonus;
    const currency = lineItems.find((line) => line.currencyCode)?.currencyCode ?? "CHF";
    // An EU order paid in another currency (EUR): the shop's amount is not what the customer paid, so it is not said.
    const paidIn = String(requestedReturn.order?.presentmentCurrencyCode ?? "").trim().toUpperCase();
    const sayAmount = gross > 0 && !(euDelivery && paidIn && paidIn !== currency.toUpperCase());
    const mail = buildReturnAcceptedMail(
      {
        kind,
        orderName: requestedReturn.order?.name || approvedReturn.order?.name || "",
        firstName: requestedReturn.order?.customer?.firstName ?? null,
        items: lineItems.map((line) => [line.title, line.variantTitle].filter(Boolean).join(", ")),
        labelUrl: made?.labelPublicUrl ?? null,
        prepaid,
        trackingNumber: made?.trackingNumber ?? null,
        amount: sayAmount ? Number(gross.toFixed(2)) : null,
        bonus: kind === "store_credit" && bonusOk ? RETURN_FEE_POLICY.storeCreditBonusFlat : 0,
        currency,
        euReturn: euDelivery,
      },
      mailLanguageFromLocale(requestedReturn.order?.customerLocale) ?? mailLanguageFromEmailDomain(mailTo)
    );
    return sendReturnMail(mailTo, mail).catch((err) => ({ sent: false, reason: (err as Error)?.message }));
  };

  if (euDelivery) {
    ourMail = await sendAcceptedMail(null);
    if (!ourMail.sent && !approveNotifies) console.warn("[RETURN_MAIL] EU accepted mail not sent and Shopify was not asked to notify: write to the customer", { returnId: normalizedReturnId, reason: ourMail.reason });
  }
  if (labelMode !== "none") {
    label = await generateShopifyReturnLabel({
      reference: approvedReturn.name || requestedReturn.order?.name || normalizedReturnId,
      publicBaseUrl,
      frankingLicenseOverride: frankingLicenseForLabelMode(labelMode),
    });

    // Sent before Shopify is told about the label: if it does not leave, Shopify's label e-mail goes out instead.
    ourMail = await sendAcceptedMail(label);
    if (!ourMail.sent) console.warn("[RETURN_MAIL] accepted mail not sent, Shopify notifies instead", { returnId: normalizedReturnId, reason: ourMail.reason });

    const reverseDeliveryResult = await shopifyGraphQL<{
      reverseDeliveryCreateWithShipping: {
        reverseDelivery?: {
          id?: string | null;
          deliverable?: {
            label?: { publicFileUrl?: string | null } | null;
            tracking?: { number?: string | null; url?: string | null } | null;
          } | null;
        } | null;
        userErrors: ShopifyReturnUserError[];
      };
    }>(REVERSE_DELIVERY_CREATE_MUTATION, {
      reverseFulfillmentOrderId,
      labelFileUrl: label.labelPublicUrl,
      trackingNumber: label.trackingNumber,
      trackingUrl: label.trackingUrl,
      notifyCustomer: !ourMail.sent,
    });
    if (reverseDeliveryResult.errors?.length) {
      throw new ShopifyReturnRequestError(
        "SERVER_ERROR",
        "Shopify reverseDeliveryCreateWithShipping failed",
        502,
        reverseDeliveryResult.errors
      );
    }
    assertNoReturnUserErrors(
      "reverseDeliveryCreateWithShipping",
      reverseDeliveryResult.data?.reverseDeliveryCreateWithShipping?.userErrors
    );
    reverseDelivery =
      reverseDeliveryResult.data?.reverseDeliveryCreateWithShipping?.reverseDelivery ?? null;
    if (!reverseDelivery?.id) {
      throw new ShopifyReturnRequestError(
        "SERVER_ERROR",
        "Reverse delivery was not created",
        502
      );
    }
  }
  const labelPublicFileUrl =
    reverseDelivery?.deliverable?.label?.publicFileUrl || label?.labelPublicUrl || null;
  const labelTrackingNumber =
    reverseDelivery?.deliverable?.tracking?.number || label?.trackingNumber || null;
  const labelTrackingUrl =
    reverseDelivery?.deliverable?.tracking?.url || label?.trackingUrl || null;

  const order = requestedReturn.order;
  const firstLine = storedLineItems[0];
  const totalAmount = storedLineItems.reduce((sum: number, line: RequestedShopifyReturnLine) => {
    if (line.unitAmount == null) return sum;
    return sum + line.unitAmount * line.quantity;
  }, 0);
  const returnAmount = Number.isFinite(totalAmount) ? Number(totalAmount.toFixed(2)) : 0;
  const currency =
    storedLineItems.find((line: RequestedShopifyReturnLine) => line.currencyCode)?.currencyCode ??
    "CHF";
  const customerId =
    approvedReturn.order?.customer?.id || order?.customer?.id || null;
  const customerEmail =
    order?.customer?.defaultEmailAddress?.emailAddress || order?.email || null;
  const returnReasonCode = firstLine.returnReason ?? "OTHER";
  const returnReasonLabel = firstLine.returnReasonLabel ?? "Other";
  // The approve payload has no createdAt: keep the request date read above, so the 14-day window
  // counts to the customer's request in Shopify, not to the day we accepted it.
  const storedReturn = { ...approvedReturn, createdAt: requestedReturn.createdAt ?? null };

  const rawJson = {
    order: {
      id: order?.id || approvedReturn.order?.id || null,
      name: order?.name || approvedReturn.order?.name || null,
      email: customerEmail,
      customerId,
    },
    return: storedReturn,
    reverseFulfillmentOrderId,
    reverseDelivery: reverseDelivery
      ? {
          id: reverseDelivery.id,
          labelPublicFileUrl: labelPublicFileUrl,
          trackingNumber: labelTrackingNumber,
          trackingUrl: labelTrackingUrl,
        }
      : null,
    generatedLabel: label
      ? {
          key: label.labelKey,
          localPath: label.filePath,
          url: label.labelPublicUrl,
          mimeType: label.mimeType,
        }
      : null,
    source: "shopify_return_request_accept",
    // What the customer asked for on the portal: the SAV credits / refunds accordingly (fees and bonus: lib/sav).
    form: { labelMode, refundChoice },
    // Which mail told the customer: ours (lib/sav/returnMail.ts), Shopify's own notification, or none (EU, ours failed).
    acceptedMail: { by: ourMail.sent ? "shop" : labelMode !== "none" || approveNotifies ? "shopify" : "none", at: new Date().toISOString(), reason: ourMail.reason ?? null },
    lineItems: storedLineItems,
  };
  const sharedFields = {
    externalOrderId: order?.name || order?.id || approvedReturn.order?.name || "",
    productTitle:
      storedLineItems.length > 1
        ? `${firstLine.title} (+${storedLineItems.length - 1} more)`
        : firstLine.title,
    sku: firstLine.sku,
    returnLabelNumber: label?.trackingNumber ?? null,
    labelKey: label?.labelKey ?? null,
    labelStorageUrl: label?.labelStorageUrl ?? null,
    returnAmount,
    currency,
    returnReasonCode,
    returnReasonLabel,
    miraklStatus: approvedReturn.status,
    localStatus: "pending_receipt",
    processStep: "pending",
    syncedAt: new Date(),
    quantity: storedLineItems.reduce(
      (sum: number, line: RequestedShopifyReturnLine) => sum + line.quantity,
      0
    ),
    apiSource: "shopify-admin-request-accept",
    rawJson,
  };

  await prisma.marketplaceReturn.upsert({
    where: {
      platform_externalReturnId: {
        platform: "shopify",
        externalReturnId: approvedReturn.id,
      },
    },
    create: {
      platform: "shopify",
      externalReturnId: approvedReturn.id,
      externalOrderLineId: null,
      productId: null,
      ...sharedFields,
      auditLogJson: [
        {
          at: new Date().toISOString(),
          step: "shopify_return_request_accepted",
          ok: true,
          requestedReturnId: normalizedReturnId,
          status: approvedReturn.status,
          labelMode,
          refundChoice,
        },
        label && reverseDelivery
          ? {
              at: new Date().toISOString(),
              step: "shopify_reverse_delivery_label_created",
              ok: true,
              reverseDeliveryId: reverseDelivery.id,
              reverseFulfillmentOrderId,
              trackingNumber: label.trackingNumber,
              labelPublicUrl: label.labelPublicUrl,
            }
          : {
              at: new Date().toISOString(),
              step: "customer_pays_return_label",
              ok: true,
              reverseFulfillmentOrderId,
            },
      ],
    },
    update: {
      ...sharedFields,
      failureMessage: null,
    },
  });

  return {
    success: true,
    returnId: approvedReturn.id,
    status: approvedReturn.status,
    orderId: order?.id || approvedReturn.order?.id || "",
    name: approvedReturn.name ?? approvedReturn.id,
    returnLabelUrl: labelPublicFileUrl,
    returnTrackingNumber: labelTrackingNumber,
    reverseDeliveryId: reverseDelivery?.id || null,
    labelMode,
    refundChoice,
  };
}

const RETURN_DECLINE_MUTATION = /* GraphQL */ `
mutation ReturnDeclineRequest($input: ReturnDeclineRequestInput!) {
  returnDeclineRequest(input: $input) {
    return { id name status }
    userErrors { code field message }
  }
}
`;

export type ReturnDeclineReason = "RETURN_PERIOD_ENDED" | "FINAL_SALE" | "OTHER";

/** Refuses a customer return request on Shopify. Shopify e-mails the customer the note when notifyCustomer is on. */
export async function declineRequestedShopifyReturn(
  returnId: string,
  options: { reason: ReturnDeclineReason; note?: string; notifyCustomer?: boolean }
): Promise<{ success: true; returnId: string; name: string; status: string }> {
  const id = String(returnId || "").trim();
  if (!id) throw new ShopifyReturnRequestError("VALIDATION_ERROR", "Missing returnId", 400);
  const note = String(options.note ?? "").trim().slice(0, 500);

  // An EU withdrawal is a legal right for 14 days after delivery (Directive 2011/83/EU, art. 9): the shop cannot
  // refuse it because the article was on sale, dear, or for any reason of its own. The only ground left is that the
  // period is over. The state of the article is judged at the warehouse check, not here.
  if (options.reason !== "RETURN_PERIOD_ENDED") {
    const detail = await shopifyGraphQL<{ return?: any }>(RETURN_DETAIL_FOR_ACCEPT_QUERY, { id });
    if (detail.errors?.length) {
      throw new ShopifyReturnRequestError("SERVER_ERROR", "Failed to load return details", 502, detail.errors);
    }
    const lines: RequestedShopifyReturnLine[] =
      detail.data?.return?.returnLineItems?.edges
        ?.map((edge: any) => mapReturnLine(edge?.node))
        .filter((line: RequestedShopifyReturnLine) => Boolean(line.id)) ?? [];
    if (isEuWithdrawalRequest(detail.data?.return?.order?.shippingAddress?.countryCodeV2, lines)) {
      throw new ShopifyReturnRequestError(
        "EU_WITHDRAWAL_NOT_REFUSABLE",
        "Rétractation UE : le client a 14 jours après la livraison pour se rétracter, sans motif. Ce retour ne peut être refusé que si ce délai est dépassé (motif « Délai de retour dépassé »). Acceptez-le : l'état de l'article se contrôle à l'arrivée du colis.",
        409
      );
    }
  }

  const result = await shopifyGraphQL<{
    returnDeclineRequest: {
      return?: { id: string; name: string; status: string } | null;
      userErrors: ShopifyReturnUserError[];
    };
  }>(RETURN_DECLINE_MUTATION, {
    input: {
      id,
      declineReason: options.reason,
      ...(note ? { declineNote: note } : {}),
      notifyCustomer: options.notifyCustomer ?? true,
    },
  });
  if (result.errors?.length) {
    throw new ShopifyReturnRequestError("SERVER_ERROR", "Shopify returnDeclineRequest failed", 502, result.errors);
  }
  assertNoReturnUserErrors("returnDeclineRequest", result.data?.returnDeclineRequest?.userErrors);
  const declined = result.data?.returnDeclineRequest?.return;
  if (!declined?.id) {
    throw new ShopifyReturnRequestError("SERVER_ERROR", "Shopify returnDeclineRequest returned no return", 502);
  }
  return { success: true, returnId: declined.id, name: declined.name, status: declined.status };
}
