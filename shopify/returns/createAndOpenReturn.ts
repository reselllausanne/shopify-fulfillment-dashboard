import { exchangeSplit } from "@/shopify/returns/exchangeOffer";
import { overSelfDecideCap } from "@/lib/sav/actionRules";
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { frankingLicenseForLabelMode, generateShopifyReturnLabel } from "@/shopify/returns/label";
import { buildReturnAcceptedMail, buildWithdrawalReceivedMail, returnMailCase, returnMailReady, sendReturnMail } from "@/lib/sav/returnMail";
import { mailLanguageFromLocale, mailLanguageFromEmailDomain } from "@/app/lib/mailer/language";
import { RETURN_FEE_POLICY, isEuCountry, isEuWithdrawal, isVoluntaryReturnReason } from "@/lib/sav/returnFees";
import {
  computeUnitPriceDelta,
  snapshotReplacementVariant,
  type PublicCustomerExchangeLine,
} from "@/shopify/returns/publicCustomerExchange";
import {
  normalizeRefundChoice,
  refundChoiceNote,
  refundPreferenceForAmount,
  type CustomerRefundChoice,
} from "@/shopify/returns/refundPreference";
import { fetchShopifyReturnLineItems } from "@/shopify/returns/returnLineItemsForReceipt";
import {
  defaultReturnRestockingFeeInput,
  defaultReturnRestockingFeePercent,
} from "@/shopify/returns/restockingFee";
import { parseStrictPublicOrderNumber } from "@/shopify/returns/publicOrderNumber";
import {
  PUBLIC_RETURN_WINDOW_DAYS,
  buildFulfillmentLineDeliveryMap,
  filterReturnableLinesByWindow,
  type FulfillmentDeliveryHint,
} from "@/shopify/returns/returnWindow";
import {
  splitReturnableByEligibility,
  type ReturnExcludeReason,
} from "@/shopify/returns/returnEligibility";
import { isPackageProtectionShopifyLine } from "@/app/utils/matching";

export type CustomerReturnIntent = "return" | "exchange";

export type ReturnFormReason =
  | "WRONG_SIZE"
  | "WRONG_ITEM"
  | "DAMAGED"
  | "SIZE_CHANGE"
  | "EXCHANGE_SIZE_OR_MODEL"
  | "CHANGE_OF_MIND"
  | "DEFECTIVE_ITEM"
  | "WRONG_ITEM_RECEIVED"
  | "NON_CONFORMITY"
  | "SIZE_TOO_SMALL"
  | "SIZE_TOO_LARGE"
  | "UNWANTED"
  | "NOT_AS_DESCRIBED"
  | "DEFECTIVE"
  | "STYLE"
  | "COLOR"
  | "OTHER";

export type ShopifyReturnRequestInput = {
  orderNumber: string;
  email?: string;
  customerProvidedEmail?: string;
  reason: ReturnFormReason | string;
  details: string;
  intent?: CustomerReturnIntent | string;
  /** Public portal: money back to the payment method (5 % fee outside the EU) or store credit (+5 %). */
  refundChoice?: CustomerRefundChoice | string;
  items?: Array<{
    fulfillmentLineItemId?: string;
    lineItemId?: string;
    sku?: string;
    quantity?: number;
    reason?: ReturnFormReason | string;
    details?: string;
    replacementVariantId?: string;
  }>;
};

type ShopifyOrderNode = {
  id: string;
  name: string;
  email?: string | null;
  createdAt?: string | null;
  customerLocale?: string | null;
  /** The currency the customer paid in (EUR on an EU order); the lines carry the shop's (CHF). */
  presentmentCurrencyCode?: string | null;
  customer?: {
    id?: string | null;
    firstName?: string | null;
    email?: string | null;
    defaultEmailAddress?: { emailAddress?: string | null } | null;
  } | null;
  displayFinancialStatus?: string | null;
  displayFulfillmentStatus?: string | null;
  shippingAddress?: { countryCodeV2?: string | null } | null;
  fulfillments?: Array<{
    id?: string | null;
    status?: string | null;
    displayStatus?: string | null;
    createdAt?: string | null;
    deliveredAt?: string | null;
    fulfillmentLineItems?: {
      edges?: Array<{ node?: { id?: string | null } | null } | null> | null;
    } | null;
  }> | null;
};

type ReturnableLine = {
  fulfillmentLineItemId: string;
  quantity: number;
  title: string | null;
  sku: string | null;
  variantId: string | null;
  variantLabel: string | null;
  imageUrl: string | null;
  lineItemId: string | null;
  /** Paid-pair unit for Δ (fallback to list price when Shopify line is 0). */
  unitAmount: number | null;
  /** Raw Shopify discounted unit (may be 0 on staff/gratis orders). */
  shopifyPaidUnitAmount: number | null;
  /** Unit price before any discount: a struck price is judged against it, never against the discounted price. */
  listUnitAmount: number | null;
  currencyCode: string | null;
  compareAtPrice: number | null;
  delivery48h: string | null;
  priceLocked: string | null;
  productTags: string[];
  collectionHandles: string[];
};

type SelectedReturnLine = {
  line: ReturnableLine;
  quantity: number;
  reason: string;
  customerNote: string;
};

type NormalizedRequestedItem = {
  fulfillmentLineItemId: string | null;
  lineItemId: string | null;
  sku: string | null;
  quantity: number;
  reason: string | null;
  details: string | null;
  replacementVariantId: string | null;
};

export type ShopifyReturnableItem = {
  fulfillmentLineItemId: string;
  lineItemId: string | null;
  sku: string | null;
  title: string | null;
  variantId: string | null;
  variantLabel: string | null;
  imageUrl: string | null;
  quantity: number;
  unitAmount: number | null;
  currencyCode: string | null;
  /**
   * Public portal, order not paid in the shop's currency (EUR on an EU order): the same unit price in the currency
   * the customer paid in, which is what the portal shows him. Absent on a CHF order.
   */
  presentmentUnitAmount?: number | null;
  presentmentCurrencyCode?: string | null;
};

export type ShopifyExcludedReturnItem = ShopifyReturnableItem & {
  excludeReason: ReturnExcludeReason;
};

type ShopifyReturnUserError = {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
};

const ORDER_LOOKUP_QUERY = /* GraphQL */ `
query OrderLookupForReturn($first: Int!, $query: String!) {
  orders(first: $first, query: $query, sortKey: CREATED_AT, reverse: true) {
    edges {
      node {
        id
        name
        email
        createdAt
        customerLocale
        presentmentCurrencyCode
        customer {
          id
          firstName
          email
          defaultEmailAddress {
            emailAddress
          }
        }
        displayFinancialStatus
        displayFulfillmentStatus
        shippingAddress {
          countryCodeV2
        }
        fulfillments(first: 20) {
          id
          status
          displayStatus
          createdAt
          deliveredAt
          fulfillmentLineItems(first: 100) {
            edges {
              node {
                id
              }
            }
          }
        }
      }
    }
  }
}
`;

/** Shared line fields — keep cheap (Shopify cost was ~900+ and throttled). */
const RETURNABLE_LINE_ITEM_FIELDS = /* GraphQL */ `
  id
  title
  sku
  variantTitle
  image {
    url(transform: { maxWidth: 128, maxHeight: 128 })
  }
  originalUnitPriceSet {
    shopMoney {
      amount
      currencyCode
    }
  }
  discountedUnitPriceAfterAllDiscountsSet {
    shopMoney {
      amount
      currencyCode
    }
  }
  variant {
    id
    title
    compareAtPrice
    selectedOptions {
      name
      value
    }
    delivery48h: metafield(namespace: "custom", key: "delivery_48h") {
      value
    }
    priceLocked: metafield(namespace: "custom", key: "price_locked") {
      value
    }
    product {
      id
      tags
      collections(first: 5) {
        nodes {
          handle
        }
      }
    }
  }
`;

const FULFILLED_LINE_ITEMS_QUERY = /* GraphQL */ `
query FulfilledLineItemsForOrder($orderId: ID!) {
  order(id: $orderId) {
    fulfillments(first: 10) {
      fulfillmentLineItems(first: 40) {
        edges {
          node {
            id
            quantity
            lineItem {
              ${RETURNABLE_LINE_ITEM_FIELDS}
            }
          }
        }
      }
    }
  }
}
`;

const RETURNABLE_FULFILLMENTS_QUERY = /* GraphQL */ `
query ReturnableFulfillmentsForOrder($orderId: ID!, $first: Int!) {
  returnableFulfillments(orderId: $orderId, first: $first) {
    edges {
      node {
        id
        returnableFulfillmentLineItems(first: 40) {
          edges {
            node {
              quantity
              fulfillmentLineItem {
                id
                lineItem {
                  ${RETURNABLE_LINE_ITEM_FIELDS}
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

/** Unit prices in the currency the customer paid in. Asked only for an order not paid in the shop's currency. */
const PRESENTMENT_UNIT_PRICES_QUERY = /* GraphQL */ `
query PresentmentUnitPricesForReturn($orderId: ID!) {
  order(id: $orderId) {
    lineItems(first: 50) {
      nodes {
        id
        originalUnitPriceSet {
          presentmentMoney {
            amount
            currencyCode
          }
        }
        discountedUnitPriceAfterAllDiscountsSet {
          presentmentMoney {
            amount
            currencyCode
          }
        }
      }
    }
  }
}
`;

const RETURN_REQUEST_MUTATION = /* GraphQL */ `
mutation ReturnRequestCreate($input: ReturnRequestInput!) {
  returnRequest(input: $input) {
    return {
      id
      name
      status
      createdAt
      order {
        id
        name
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
        customerLocale
        customer {
          id
          firstName
          email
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

const RETURN_REASON_LABELS: Record<string, string> = {
  WRONG_SIZE: "Wrong size",
  WRONG_ITEM: "Wrong item",
  DAMAGED: "Damaged item",
  SIZE_CHANGE: "Changement de taille",
  EXCHANGE_SIZE_OR_MODEL: "Echange taille ou modele",
  CHANGE_OF_MIND: "Changement d'avis",
  DEFECTIVE_ITEM: "Article recu defectueux",
  WRONG_ITEM_RECEIVED: "Mauvais article recu",
  NON_CONFORMITY: "Non-conformite",
  SIZE_TOO_SMALL: "Taille trop petite",
  SIZE_TOO_LARGE: "Taille trop grande",
  UNWANTED: "Changement d'avis",
  NOT_AS_DESCRIBED: "Article non conforme",
  DEFECTIVE: "Article endommage ou defectueux",
  STYLE: "Style",
  COLOR: "Couleur",
  OTHER: "Autre",
};

const RETURN_REASON_MAP: Record<string, string> = {
  WRONG_SIZE: "SIZE_TOO_SMALL",
  SIZE_CHANGE: "SIZE_TOO_SMALL",
  EXCHANGE_SIZE_OR_MODEL: "SIZE_TOO_SMALL",
  WRONG_ITEM: "WRONG_ITEM",
  WRONG_ITEM_RECEIVED: "WRONG_ITEM",
  DAMAGED: "DEFECTIVE",
  DEFECTIVE_ITEM: "DEFECTIVE",
  CHANGE_OF_MIND: "UNWANTED",
  NON_CONFORMITY: "NOT_AS_DESCRIBED",
  SIZE_TOO_SMALL: "SIZE_TOO_SMALL",
  SIZE_TOO_LARGE: "SIZE_TOO_LARGE",
  UNWANTED: "UNWANTED",
  NOT_AS_DESCRIBED: "NOT_AS_DESCRIBED",
  DEFECTIVE: "DEFECTIVE",
  STYLE: "STYLE",
  COLOR: "COLOR",
  OTHER: "OTHER",
};

export class ShopifyReturnRequestError extends Error {
  code: string;
  status: number;
  details?: unknown;

  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = "ShopifyReturnRequestError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function isShopifyThrottleErrors(errors: unknown): boolean {
  if (!Array.isArray(errors)) return false;
  return errors.some((entry) => {
    const code = String((entry as { extensions?: { code?: string } })?.extensions?.code ?? "")
      .trim()
      .toUpperCase();
    const message = String((entry as { message?: string })?.message ?? "").toLowerCase();
    return code === "THROTTLED" || message.includes("throttled");
  });
}

function throwShopifyLookupFailed(kind: string, errors: unknown): never {
  if (isShopifyThrottleErrors(errors)) {
    throw new ShopifyReturnRequestError(
      "RATE_LIMITED",
      "Shopify is busy — wait a few seconds and try again.",
      503,
      errors
    );
  }
  throw new ShopifyReturnRequestError(
    "SERVER_ERROR",
    `Shopify ${kind} lookup failed`,
    502,
    errors
  );
}

export function normalizeOrderNumber(value: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
}

function assertStrictPublicOrderNumber(raw: string): string {
  const parsed = parseStrictPublicOrderNumber(raw);
  if (!parsed) {
    throw new ShopifyReturnRequestError(
      "INVALID_ORDER_NUMBER",
      "Order number must use format #1234 (hash + digits only).",
      400
    );
  }
  return parsed;
}

export function mapFormReasonToShopify(value: string): string {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (normalized in RETURN_REASON_MAP) {
    return RETURN_REASON_MAP[normalized];
  }
  return RETURN_REASON_MAP["OTHER"];
}

function mapReasonLabel(value: string): string {
  const normalized = String(value ?? "").trim().toUpperCase();
  return RETURN_REASON_LABELS[normalized] ?? RETURN_REASON_LABELS["OTHER"];
}

function cleanEmail(value: string): string {
  return String(value ?? "").trim().toLowerCase();
}

function orderNodeEmail(node: ShopifyOrderNode) {
  return (
    node.customer?.defaultEmailAddress?.emailAddress ||
    node.customer?.email ||
    node.email ||
    ""
  );
}

const SIZE_OPTION_NAME = /^(taille|size|größe|grosse|pointure)$/i;

export function normalizeVariantSizeToken(value: string): string {
  return value.trim().toLowerCase().replace(",", ".");
}

export function variantSizeTokensFromOptions(
  selectedOptions?: Array<{ name?: string | null; value?: string | null } | null> | null
): string[] {
  const tokens: string[] = [];
  for (const o of selectedOptions ?? []) {
    const name = String(o?.name ?? "").trim();
    const value = String(o?.value ?? "").trim();
    if (!value) continue;
    if (SIZE_OPTION_NAME.test(name)) {
      tokens.push(normalizeVariantSizeToken(value));
    }
  }
  return [...new Set(tokens.filter(Boolean))];
}

export function lineItemVariantLabel(
  lineItem: {
    sku?: string | null;
    variantTitle?: string | null;
    variant?: {
      title?: string | null;
      selectedOptions?: Array<{ name?: string | null; value?: string | null } | null> | null;
    } | null;
  } | null
  | undefined
): string | null {
  for (const o of lineItem?.variant?.selectedOptions ?? []) {
    const name = String(o?.name ?? "").trim();
    const value = String(o?.value ?? "").trim();
    if (value && SIZE_OPTION_NAME.test(name)) return value;
  }
  const variantTitle = String(lineItem?.variantTitle ?? "").trim();
  if (variantTitle) return variantTitle;
  const title = String(lineItem?.variant?.title ?? "").trim();
  if (title && title !== "Default Title") return title;
  const sku = String(lineItem?.sku ?? "").trim();
  const fromSku = sku.match(/-(\d+(?:\.\d+)?)$/);
  if (fromSku?.[1]) return fromSku[1];
  return null;
}


/** Delivery country of the order (two letters), null when Shopify has no shipping address. */
function orderShippingCountry(node: ShopifyOrderNode): string | null {
  return String(node.shippingAddress?.countryCodeV2 ?? "").trim().toUpperCase() || null;
}

type ReturnLineItemFields = {
  id?: string | null;
  title?: string | null;
  sku?: string | null;
  variantTitle?: string | null;
  image?: { url?: string | null } | null;
  originalUnitPriceSet?: {
    shopMoney?: { amount?: string | null; currencyCode?: string | null } | null;
  } | null;
  /** What the customer actually paid per unit after line + order discounts (excludes other lines). */
  discountedUnitPriceAfterAllDiscountsSet?: {
    shopMoney?: { amount?: string | null; currencyCode?: string | null } | null;
  } | null;
  variant?: {
    id?: string | null;
    title?: string | null;
    selectedOptions?: Array<{ name?: string | null; value?: string | null } | null> | null;
    compareAtPrice?: string | null;
    image?: { url?: string | null } | null;
    delivery48h?: { value?: string | null } | null;
    priceLocked?: { value?: string | null } | null;
    product?: {
      id?: string | null;
      tags?: string[] | null;
      featuredMedia?: { preview?: { image?: { url?: string | null } | null } | null } | null;
      collections?: { nodes?: Array<{ handle?: string | null } | null> | null } | null;
    } | null;
  } | null;
};

function lineItemImageUrl(lineItem: ReturnLineItemFields | null | undefined): string | null {
  const fromLine = String(lineItem?.image?.url ?? "").trim();
  if (fromLine) return fromLine;
  const fromVariant = String(lineItem?.variant?.image?.url ?? "").trim();
  if (fromVariant) return fromVariant;
  const fromProduct = String(
    lineItem?.variant?.product?.featuredMedia?.preview?.image?.url ?? ""
  ).trim();
  return fromProduct || null;
}

export type CreateReturnOptions = {
  publicBaseUrl?: string;
  /** Staff/admin form: skip 14-day window and sale/price exclusions. */
  staffMode?: boolean;
  /** Public portal only; ignored when staffMode is true. */
  enforceReturnWindow?: boolean;
  /**
   * Which Swiss Post label goes to the customer. Default `return_license` (same as the
   * customer portal). `standard_license` bills the shipping license; `none` opens the
   * return without a label and lets Shopify email the return instructions.
   */
  labelMode?: ReturnLabelMode;
  /**
   * Public portal: with `requestOnly`, a voluntary return is still accepted at once (label and mail leave now);
   * only a defect / wrong article waits for the SAV.
   */
  autoAcceptVoluntary?: boolean;
  /**
   * Staff only: store credit without the CHF 10 (Théo, 2026-12-26). A customer who changes size or model and picks it
   * himself on the shop gets what he paid. Kept on the file: the refund and the mails follow it.
   */
  storeCreditBonus?: boolean;
  /**
   * Staff only, never read from the customer's form: how an exchange towards a dearer article is settled (Théo,
   * 2026-12-26). `customerPays` by fulfillment line: what is asked per article (0 = all offered), else the rule.
   * `buyByHand`: a person buys it elsewhere, the StockX buyer leaves it alone.
   */
  exchangeTerms?: { customerPays?: Record<string, number>; buyByHand?: boolean; role?: import("@/lib/sav/actionRules").ActorRole };
  /** Staff only: which mail the customer gets (e.g. "exchange" when the SAV opens the return for a size exchange). */
  mailCase?: import("@/lib/sav/returnMail").ReturnMailCase;
  /**
   * Public return: only send the request to Shopify (status REQUESTED). The SAV accepts it in the Retours list,
   * then the customer gets the instructions. No approval, no label, no file here.
   */
  requestOnly?: boolean;
  /**
   * Restocking fee per line, in percent. Default: the shop rule (5 %, SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT
   * overrides it), none for an order delivered in the EU. 0 = no fee.
   */
  restockingFeePercent?: number;
};

export type ReturnLabelMode = "return_license" | "standard_license" | "none";

type ReverseDeliveryNode = {
  id?: string | null;
  deliverable?: {
    label?: { publicFileUrl?: string | null } | null;
    tracking?: { number?: string | null; url?: string | null } | null;
  } | null;
};

function moneyAmount(
  set:
    | { shopMoney?: { amount?: string | null; currencyCode?: string | null } | null }
    | null
    | undefined
): { amount: number | null; currencyCode: string | null } {
  const amountRaw = Number(set?.shopMoney?.amount ?? NaN);
  const currencyCode = set?.shopMoney?.currencyCode
    ? String(set.shopMoney.currencyCode)
    : null;
  return {
    amount: Number.isFinite(amountRaw) ? amountRaw : null,
    currencyCode,
  };
}

/**
 * Paid unit for this line only (after cart/order discounts).
 * Not order total — package protection / upsells are other line items.
 * If line was 100% discounted (staff gratis), fall back to checkout list unit
 * so exchange Δ stays meaningful vs replacement catalog price.
 */
export function paidUnitAmountFromLineItem(
  lineItem: ReturnLineItemFields | null | undefined
): { amount: number | null; currencyCode: string | null } {
  const paid = moneyAmount(lineItem?.discountedUnitPriceAfterAllDiscountsSet);
  const list = moneyAmount(lineItem?.originalUnitPriceSet);
  if (paid.amount != null && paid.amount > 0.009) {
    return { amount: paid.amount, currencyCode: paid.currencyCode ?? list.currencyCode };
  }
  if (list.amount != null) {
    return list;
  }
  return paid.amount != null
    ? { amount: paid.amount, currencyCode: paid.currencyCode }
    : { amount: null, currencyCode: null };
}

function buildReturnableLine(
  fulfillmentLineItemId: string,
  quantity: number,
  lineItem: ReturnLineItemFields | null | undefined
): ReturnableLine | null {
  if (!fulfillmentLineItemId || quantity <= 0) return null;

  // Protection colis / shipping protection = separate SKU — never exchange base.
  if (isPackageProtectionShopifyLine(lineItem?.title, lineItem?.sku)) {
    return null;
  }

  const paid = paidUnitAmountFromLineItem(lineItem);
  const shopifyPaid = moneyAmount(lineItem?.discountedUnitPriceAfterAllDiscountsSet);
  const list = moneyAmount(lineItem?.originalUnitPriceSet);
  const compareAtRaw = Number(lineItem?.variant?.compareAtPrice ?? NaN);
  const collectionHandles = (lineItem?.variant?.product?.collections?.nodes ?? [])
    .map((node) => String(node?.handle ?? "").trim())
    .filter(Boolean);
  const productTags = Array.isArray(lineItem?.variant?.product?.tags)
    ? lineItem!.variant!.product!.tags!.map((tag) => String(tag))
    : [];

  return {
    fulfillmentLineItemId,
    quantity,
    title: lineItem?.title ?? null,
    sku: lineItem?.sku ?? null,
    variantId: lineItem?.variant?.id ?? null,
    variantLabel: lineItemVariantLabel(lineItem),
    imageUrl: lineItemImageUrl(lineItem),
    lineItemId: lineItem?.id ?? null,
    // Exchange Δ = replacement catalog − what customer paid for this pair.
    unitAmount: paid.amount,
    shopifyPaidUnitAmount: shopifyPaid.amount,
    listUnitAmount: list.amount,
    currencyCode: paid.currencyCode ?? list.currencyCode,
    compareAtPrice: Number.isFinite(compareAtRaw) ? compareAtRaw : null,
    delivery48h: lineItem?.variant?.delivery48h?.value ?? null,
    priceLocked: lineItem?.variant?.priceLocked?.value ?? null,
    productTags,
    collectionHandles,
  };
}

function validateInput(input: ShopifyReturnRequestInput, staffMode = false) {
  const orderNumber = staffMode
    ? normalizeOrderNumber(String(input.orderNumber ?? ""))
    : assertStrictPublicOrderNumber(String(input.orderNumber ?? ""));
  const emailRaw = String(input.email ?? "").trim();
  const email = emailRaw ? cleanEmail(emailRaw) : null;
  const customerProvidedEmail = String(input.customerProvidedEmail ?? "").trim();
  const reason = String(input.reason ?? "").trim().toUpperCase() || "OTHER";
  const details =
    String(input.details ?? "").trim() || (staffMode ? "Return opened by staff." : "");
  const requestedItems = normalizeRequestedItems(input.items);
  const intentRaw = String(input.intent ?? "").trim().toLowerCase();
  const intent: CustomerReturnIntent =
    reason === "EXCHANGE_SIZE_OR_MODEL" || intentRaw === "exchange" ? "exchange" : "return";

  if (!orderNumber) {
    throw new ShopifyReturnRequestError(
      "VALIDATION_ERROR",
      "Missing orderNumber",
      400
    );
  }
  if (email && !email.includes("@")) {
    throw new ShopifyReturnRequestError(
      "VALIDATION_ERROR",
      "Invalid email",
      400
    );
  }
  if (!staffMode && !String(input.reason ?? "").trim()) {
    throw new ShopifyReturnRequestError(
      "VALIDATION_ERROR",
      "Missing reason",
      400
    );
  }

  if (!staffMode && intent === "exchange" && requestedItems.length > 0) {
    for (const item of requestedItems) {
      if (!item.replacementVariantId) {
        throw new ShopifyReturnRequestError(
          "VALIDATION_ERROR",
          "Exchange requires a replacement variant for each selected item",
          400
        );
      }
    }
  }

  const refundChoice = normalizeRefundChoice(input.refundChoice);

  return { orderNumber, email, customerProvidedEmail, reason, details, requestedItems, intent, refundChoice };
}

function normalizeRequestedItems(input: ShopifyReturnRequestInput["items"]): NormalizedRequestedItem[] {
  if (!Array.isArray(input)) return [];
  const normalized: NormalizedRequestedItem[] = [];
  for (const item of input) {
    const fulfillmentLineItemId = String(item?.fulfillmentLineItemId ?? "").trim() || null;
    const lineItemId = String(item?.lineItemId ?? "").trim() || null;
    const sku = String(item?.sku ?? "").trim() || null;
    const quantityRaw = Number(item?.quantity ?? 1);
    const quantity = Number.isFinite(quantityRaw) ? Math.max(0, Math.floor(quantityRaw)) : 0;
    if (!fulfillmentLineItemId && !lineItemId && !sku) continue;
    if (quantity <= 0) {
      throw new ShopifyReturnRequestError(
        "VALIDATION_ERROR",
        "Each selected item quantity must be at least 1",
        400
      );
    }
    const reason = String(item?.reason ?? "").trim().toUpperCase() || null;
    const details = String(item?.details ?? "").trim() || null;
    const replacementVariantId =
      String(item?.replacementVariantId ?? "").trim() || null;
    normalized.push({
      fulfillmentLineItemId,
      lineItemId,
      sku,
      quantity,
      reason,
      details,
      replacementVariantId,
    });
  }
  return normalized;
}

async function findOrderByNumberAndEmail(orderNumber: string, email?: string | null) {
  const query = `name:${orderNumber}`;
  const { data, errors } = await shopifyGraphQL<{
    orders: { edges: Array<{ node: ShopifyOrderNode }> };
  }>(ORDER_LOOKUP_QUERY, { first: 5, query });

  if (errors?.length) {
    throw new ShopifyReturnRequestError(
      "SERVER_ERROR",
      "Shopify order lookup failed",
      502,
      errors
    );
  }

  const nodes = data?.orders?.edges?.map((edge) => edge.node) ?? [];
  if (!nodes.length) {
    throw new ShopifyReturnRequestError(
      "ORDER_NOT_FOUND",
      "Order not found",
      404
    );
  }

  const exactNameNodes = nodes.filter((node) => normalizeOrderNumber(node.name) === orderNumber);
  const candidateNodes = exactNameNodes.length > 0 ? exactNameNodes : nodes;

  if (!email) {
    return candidateNodes[0];
  }

  const emailMatch = candidateNodes.find((node) => {
    const anyEmail = cleanEmail(orderNodeEmail(node));
    const orderEmail = cleanEmail(node.email ?? "");
    const customerEmail = cleanEmail(node.customer?.email ?? "");
    const defaultEmail = cleanEmail(node.customer?.defaultEmailAddress?.emailAddress ?? "");
    return email === anyEmail || email === orderEmail || email === customerEmail || email === defaultEmail;
  });

  if (!emailMatch) {
    throw new ShopifyReturnRequestError(
      "EMAIL_MISMATCH",
      "Order found but email does not match",
      403
    );
  }

  return emailMatch;
}

function fulfillmentDeliveryHintsFromOrder(order: ShopifyOrderNode): FulfillmentDeliveryHint[] {
  return (order.fulfillments ?? []).map((fulfillment) => ({
    deliveredAt: fulfillment.deliveredAt ?? null,
    createdAt: fulfillment.createdAt ?? null,
    fulfillmentLineItemIds: (fulfillment.fulfillmentLineItems?.edges ?? [])
      .map((edge) => edge?.node?.id ?? null)
      .filter((id): id is string => Boolean(id)),
  }));
}

/**
 * Public portal only: drop lines delivered more than 14 days ago.
 * Throws when every returnable line is outside the window.
 * Delivered in the EU: counted from the real delivery only, never from the estimate (see returnWindow.ts).
 */
function enforcePublicReturnWindow(order: ShopifyOrderNode, lines: ReturnableLine[]): ReturnableLine[] {
  const deliveryByLineId = buildFulfillmentLineDeliveryMap(fulfillmentDeliveryHintsFromOrder(order), {
    realDeliveryOnly: isEuCountry(orderShippingCountry(order)),
  });
  const { allowed, expired } = filterReturnableLinesByWindow(lines, deliveryByLineId);
  if (allowed.length > 0) return allowed;
  if (expired.length > 0) {
    throw new ShopifyReturnRequestError(
      "RETURN_WINDOW_EXPIRED",
      `Return window closed: more than ${PUBLIC_RETURN_WINDOW_DAYS} days since delivery.`,
      422,
      { windowDays: PUBLIC_RETURN_WINDOW_DAYS, expiredCount: expired.length }
    );
  }
  return lines;
}

/**
 * What the customer paid per unit in his own currency, by order line: only for an order not paid in the shop's
 * currency (an EU order paid in EUR), so a Swiss order costs no extra call. Same rule as paidUnitAmountFromLineItem
 * (the list price when the line was given for free). A failure leaves the portal on the shop's amounts, as before.
 */
async function presentmentUnitPrices(order: ShopifyOrderNode, shopCurrency: string): Promise<Map<string, { amount: number; currencyCode: string }>> {
  const prices = new Map<string, { amount: number; currencyCode: string }>();
  const own = String(order.presentmentCurrencyCode ?? "").trim().toUpperCase();
  if (!own || own === shopCurrency.trim().toUpperCase()) return prices;
  type Bag = { presentmentMoney?: { amount?: string | null; currencyCode?: string | null } | null } | null;
  try {
    const { data, errors } = await shopifyGraphQL<{
      order?: { lineItems?: { nodes?: Array<{ id: string; originalUnitPriceSet?: Bag; discountedUnitPriceAfterAllDiscountsSet?: Bag }> } | null } | null;
    }>(PRESENTMENT_UNIT_PRICES_QUERY, { orderId: order.id });
    if (errors?.length) throw new Error(JSON.stringify(errors).slice(0, 300));
    for (const node of data?.order?.lineItems?.nodes ?? []) {
      const paid = Number(node.discountedUnitPriceAfterAllDiscountsSet?.presentmentMoney?.amount ?? NaN);
      const list = Number(node.originalUnitPriceSet?.presentmentMoney?.amount ?? NaN);
      const amount = paid > 0.009 ? paid : list;
      if (Number.isFinite(amount)) prices.set(node.id, { amount, currencyCode: own });
    }
  } catch (err) {
    console.warn("[SHOPIFY][RETURNS] presentment prices not read, the portal shows the shop's amounts", { order: order.name, reason: (err as Error)?.message });
  }
  return prices;
}

function toPublicReturnableItem(line: ReturnableLine): ShopifyReturnableItem {
  return {
    fulfillmentLineItemId: line.fulfillmentLineItemId,
    lineItemId: line.lineItemId,
    sku: line.sku,
    title: line.title,
    variantId: line.variantId,
    variantLabel: line.variantLabel,
    imageUrl: line.imageUrl,
    quantity: line.quantity,
    unitAmount: line.unitAmount,
    currencyCode: line.currencyCode,
  };
}

function enforcePublicReturnPolicy(lines: ReturnableLine[], options: { euDelivery?: boolean } = {}): {
  allowed: ReturnableLine[];
  excluded: Array<ReturnableLine & { excludeReason: ReturnExcludeReason }>;
} {
  // Delivered in the EU: the 14-day withdrawal right covers every article, sale prices and dear ones included
  // (Directive 2011/83/EU, art. 9). The shop's own exclusions only hold for Swiss deliveries.
  if (options.euDelivery) return { allowed: lines, excluded: [] };
  const { allowed, excluded } = splitReturnableByEligibility(lines);
  if (allowed.length > 0) return { allowed, excluded };
  if (excluded.length > 0) {
    throw new ShopifyReturnRequestError(
      "RETURN_POLICY_EXCLUDED",
      "No returnable items under the return policy (sale/promo or price over limit).",
      422,
      {
        excluded: excluded.map((line) => ({
          ...toPublicReturnableItem(line),
          excludeReason: line.excludeReason,
        })),
      }
    );
  }
  return { allowed, excluded };
}

async function listReturnableLineItems(orderId: string): Promise<ReturnableLine[]> {
  const { data, errors } = await shopifyGraphQL<{
    returnableFulfillments: {
      edges: Array<{
        node: {
          returnableFulfillmentLineItems: {
            edges: Array<{
              node: {
                quantity: number;
                fulfillmentLineItem: {
                  id: string;
                  lineItem?: ReturnLineItemFields | null;
                };
              };
            }>;
          };
        };
      }>;
    };
  }>(RETURNABLE_FULFILLMENTS_QUERY, { orderId, first: 10 });

  if (errors?.length) {
    throwShopifyLookupFailed("returnable items", errors);
  }

  const lines: ReturnableLine[] = [];
  const fulfillments = data?.returnableFulfillments?.edges ?? [];
  for (const fulfillment of fulfillments) {
    const items = fulfillment.node.returnableFulfillmentLineItems.edges ?? [];
    for (const edge of items) {
      const fulfillmentLineItemId = edge.node.fulfillmentLineItem.id;
      const quantityRaw = Number(edge.node.quantity ?? 0);
      const quantity = Number.isFinite(quantityRaw) ? Math.max(0, Math.floor(quantityRaw)) : 0;
      const line = buildReturnableLine(
        fulfillmentLineItemId,
        quantity,
        edge.node.fulfillmentLineItem.lineItem
      );
      if (line) lines.push(line);
    }
  }

  if (!lines.length) {
    // Nothing left to return: either everything is already in a return (customer request waiting for the SAV, or a
    // return the SAV opened) — then say so, the same return must not be opened twice — or nothing was fulfilled.
    const active = await activeReturnsOnOrder(orderId);
    if (active.length) {
      throw new ShopifyReturnRequestError(
        "RETURN_ALREADY_IN_PROGRESS",
        `A return is already in progress for this order (${active.map((r) => r.name).join(", ")}).`,
        409,
        { returns: active }
      );
    }
    throw new ShopifyReturnRequestError(
      "NO_RETURNABLE_ITEMS",
      "No returnable items available on this order",
      422
    );
  }

  return lines;
}

const ACTIVE_RETURNS_QUERY = /* GraphQL */ `
query ActiveReturnsOnOrder($id: ID!) {
  order(id: $id) {
    returns(first: 20) {
      edges { node { id name status } }
    }
  }
}
`;

/** Returns of the order still alive on Shopify: asked by the customer (REQUESTED) or accepted and not closed (OPEN). */
async function activeReturnsOnOrder(
  orderId: string
): Promise<Array<{ id: string; name: string; status: string }>> {
  let result;
  try {
    result = await shopifyGraphQL<{
      order?: { returns?: { edges?: Array<{ node?: { id: string; name?: string | null; status?: string | null } | null }> } | null } | null;
    }>(ACTIVE_RETURNS_QUERY, { id: orderId });
  } catch {
    return []; // best effort: only sharpens the error message, never blocks
  }
  const { data, errors } = result;
  if (errors?.length) return [];
  const out: Array<{ id: string; name: string; status: string }> = [];
  for (const edge of data?.order?.returns?.edges ?? []) {
    const node = edge?.node;
    const status = String(node?.status ?? "").toUpperCase();
    if (!node?.id || (status !== "REQUESTED" && status !== "OPEN")) continue;
    out.push({ id: node.id, name: String(node.name ?? node.id), status });
  }
  return out;
}

/** Staff-only fallback when Shopify returnableFulfillments is empty (e.g. outside store window). */
async function listFulfilledLineItemsFromOrder(orderId: string): Promise<ReturnableLine[]> {
  const { data, errors } = await shopifyGraphQL<{
    order?: {
      fulfillments?: Array<{
        fulfillmentLineItems?: {
          edges?: Array<{
            node?: {
              id?: string | null;
              quantity?: number | null;
              lineItem?: ReturnLineItemFields | null;
            } | null;
          } | null> | null;
        } | null;
      } | null> | null;
    } | null;
  }>(FULFILLED_LINE_ITEMS_QUERY, { orderId });

  if (errors?.length) {
    throwShopifyLookupFailed("fulfilled items", errors);
  }

  const byLineId = new Map<string, ReturnableLine>();
  for (const fulfillment of data?.order?.fulfillments ?? []) {
    for (const edge of fulfillment?.fulfillmentLineItems?.edges ?? []) {
      const fulfillmentLineItemId = String(edge?.node?.id ?? "").trim();
      const quantityRaw = Number(edge?.node?.quantity ?? 0);
      const quantity = Number.isFinite(quantityRaw) ? Math.max(0, Math.floor(quantityRaw)) : 0;
      const parsed = buildReturnableLine(fulfillmentLineItemId, quantity, edge?.node?.lineItem);
      if (!parsed) continue;
      const existing = byLineId.get(parsed.fulfillmentLineItemId);
      if (existing) {
        existing.quantity += parsed.quantity;
      } else {
        byLineId.set(parsed.fulfillmentLineItemId, parsed);
      }
    }
  }

  return Array.from(byLineId.values());
}

/** Staff/admin: Shopify returnable lines first, then all fulfilled lines as fallback. */
async function listReturnableLineItemsForStaff(orderId: string): Promise<ReturnableLine[]> {
  try {
    return await listReturnableLineItems(orderId);
  } catch (error) {
    if (!(error instanceof ShopifyReturnRequestError && error.code === "NO_RETURNABLE_ITEMS")) {
      throw error;
    }
  }

  const fallback = await listFulfilledLineItemsFromOrder(orderId);
  if (!fallback.length) {
    throw new ShopifyReturnRequestError(
      "NO_RETURNABLE_ITEMS",
      "No fulfilled items available on this order",
      422
    );
  }
  return fallback;
}

function pickRequestedLines(
  allLines: ReturnableLine[],
  requestedItems: NormalizedRequestedItem[],
  fallbackReason: string,
  fallbackDetails: string
): SelectedReturnLine[] {
  if (requestedItems.length === 0) {
    return allLines.map((line) => ({
      line,
      quantity: line.quantity,
      reason: fallbackReason,
      customerNote: fallbackDetails,
    }));
  }

  const remainingByLine = new Map<string, number>();
  for (const line of allLines) {
    remainingByLine.set(line.fulfillmentLineItemId, line.quantity);
  }

  const selected = new Map<string, SelectedReturnLine>();

  const addSelection = (line: ReturnableLine, qty: number, reason: string, customerNote: string) => {
    const existing = selected.get(line.fulfillmentLineItemId);
    if (existing) {
      existing.quantity += qty;
      return;
    }
    selected.set(line.fulfillmentLineItemId, {
      line,
      quantity: qty,
      reason,
      customerNote,
    });
  };

  for (const requested of requestedItems) {
    const requestedReason = requested.reason
      ? mapFormReasonToShopify(requested.reason)
      : fallbackReason;
    const requestedNote = requested.details || fallbackDetails;
    const targetQuantity = requested.quantity;

    let candidates = allLines;
    if (requested.fulfillmentLineItemId) {
      candidates = allLines.filter(
        (line) => line.fulfillmentLineItemId === requested.fulfillmentLineItemId
      );
    } else if (requested.lineItemId) {
      candidates = allLines.filter((line) => line.lineItemId === requested.lineItemId);
    } else if (requested.sku) {
      const sku = requested.sku.toLowerCase();
      candidates = allLines.filter((line) => String(line.sku ?? "").toLowerCase() === sku);
    }

    if (candidates.length === 0) {
      throw new ShopifyReturnRequestError(
        "ITEM_NOT_RETURNABLE",
        "One selected item is not returnable on this order",
        422,
        requested
      );
    }

    let remaining = targetQuantity;
    for (const candidate of candidates) {
      const available = remainingByLine.get(candidate.fulfillmentLineItemId) ?? 0;
      if (available <= 0) continue;
      const useQty = Math.min(available, remaining);
      if (useQty <= 0) continue;
      remainingByLine.set(candidate.fulfillmentLineItemId, available - useQty);
      addSelection(candidate, useQty, requestedReason, requestedNote);
      remaining -= useQty;
      if (remaining <= 0) break;
    }

    if (remaining > 0) {
      throw new ShopifyReturnRequestError(
        "ITEM_QTY_EXCEEDS_RETURNABLE",
        "Selected quantity exceeds returnable quantity",
        422,
        requested
      );
    }
  }

  const selectedLines = Array.from(selected.values()).filter((entry) => entry.quantity > 0);
  if (!selectedLines.length) {
    throw new ShopifyReturnRequestError(
      "VALIDATION_ERROR",
      "Select at least one returnable item",
      400
    );
  }
  return selectedLines;
}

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

async function afterReturnOpened(_returnId: string) {
  return;
}

type CreateAndOpenResult = {
  success: true;
  returnId: string;
  status: string;
  orderId: string;
  name: string;
  returnLabelUrl?: string | null;
  returnTrackingNumber?: string | null;
  reverseDeliveryId?: string | null;
  intent?: CustomerReturnIntent;
  priceDifferenceDue?: number | null;
  priceCreditDue?: number | null;
  exchangeInvoiceUrl?: string | null;
  labelPendingPayment?: boolean;
  /** True when the return waits for the SAV acceptance (request only). */
  requestPending?: boolean;
  refundChoice?: CustomerRefundChoice | null;
  /**
   * EU withdrawal confirmed on the portal: what the acknowledgement says (articles, moment of receipt), and
   * whether its mail left.
   */
  withdrawal?: { receivedAt: string; items: string[]; mailSent: boolean };
};

type OpenedShopifyReturn = {
  id: string;
  name: string;
  status: string;
  createdAt?: string | null;
  reverseFulfillmentOrders?: {
    edges?: Array<{ node?: { id?: string | null } | null }>;
    nodes?: Array<{ id?: string | null }>;
  } | null;
  order?: {
    id: string;
    name: string;
    statusPageUrl?: string | null;
    customer?: {
      id?: string | null;
      email?: string | null;
      defaultEmailAddress?: { emailAddress?: string | null } | null;
    } | null;
  } | null;
};

type ReturnableItemsResult = {
  success: true;
  orderId: string;
  orderName: string;
  items: ShopifyReturnableItem[];
  excludedItems?: ShopifyExcludedReturnItem[];
  /** Delivery country of the order (two letters), null when unknown. */
  countryCode?: string | null;
  /** Fee a return gets when none is chosen (shop rule, none in the EU). */
  defaultRestockingFeePercent?: number;
};

export async function getReturnableItemsForOrder(input: {
  orderNumber: string;
  email?: string;
}): Promise<ReturnableItemsResult> {
  const orderNumber = assertStrictPublicOrderNumber(String(input.orderNumber ?? ""));
  const emailRaw = String(input.email ?? "").trim();
  const email = emailRaw ? cleanEmail(emailRaw) : null;
  if (!email) {
    throw new ShopifyReturnRequestError("VALIDATION_ERROR", "Missing email", 400);
  }
  if (!email.includes("@")) {
    throw new ShopifyReturnRequestError("VALIDATION_ERROR", "Invalid email", 400);
  }

  const order = await findOrderByNumberAndEmail(orderNumber, email);
  const windowLines = enforcePublicReturnWindow(order, await listReturnableLineItems(order.id));
  const { allowed, excluded } = enforcePublicReturnPolicy(windowLines, { euDelivery: isEuCountry(orderShippingCountry(order)) });
  // An order paid in another currency (EUR in the EU): the portal shows the customer what he paid, in that currency.
  // All the lines or none: the portal never adds up two currencies.
  const own = await presentmentUnitPrices(order, [...allowed, ...excluded].find((line) => line.currencyCode)?.currencyCode ?? "CHF");
  const ownPrice = (line: ReturnableLine) => (line.lineItemId ? own.get(line.lineItemId) : undefined);
  const complete = own.size > 0 && [...allowed, ...excluded].every((line) => ownPrice(line));
  const toItem = (line: ReturnableLine): ShopifyReturnableItem => {
    const paid = complete ? ownPrice(line) : undefined;
    return { ...toPublicReturnableItem(line), ...(paid ? { presentmentUnitAmount: paid.amount, presentmentCurrencyCode: paid.currencyCode } : {}) };
  };
  return {
    success: true,
    orderId: order.id,
    orderName: order.name,
    items: allowed.map(toItem),
    excludedItems: excluded.map((line) => ({
      ...toItem(line),
      excludeReason: line.excludeReason,
    })),
    // The customer's own order (e-mail checked): the portal shows him the fee that applies to his country.
    countryCode: orderShippingCountry(order),
    defaultRestockingFeePercent: defaultReturnRestockingFeePercent(orderShippingCountry(order)),
  };
}

/**
 * Admin variant: look up returnable line items by order number only (no email,
 * no public API key). Used by the staff/admin return-opening form so the operator
 * can pick which line items to return when an order has multiple products.
 * Does not enforce the public 14-day delivery window.
 */
export async function getReturnableItemsForOrderAdmin(input: {
  orderNumber: string;
}): Promise<ReturnableItemsResult> {
  const orderNumber = normalizeOrderNumber(String(input.orderNumber ?? ""));
  if (!orderNumber) {
    throw new ShopifyReturnRequestError("VALIDATION_ERROR", "Missing orderNumber", 400);
  }
  const order = await findOrderByNumberAndEmail(orderNumber, null);
  const lines = await listReturnableLineItemsForStaff(order.id);
  const countryCode = orderShippingCountry(order);
  return {
    success: true,
    orderId: order.id,
    orderName: order.name,
    items: lines.map(toPublicReturnableItem),
    excludedItems: [],
    countryCode,
    defaultRestockingFeePercent: defaultReturnRestockingFeePercent(countryCode),
  };
}

export async function createAndOpenReturnFromFormData(
  input: ShopifyReturnRequestInput,
  options: CreateReturnOptions = {}
): Promise<CreateAndOpenResult> {
  const staffMode = Boolean(options.staffMode);
  const validated = validateInput(input, staffMode);
  const order = await findOrderByNumberAndEmail(validated.orderNumber, validated.email);
  const enforcePublicRules = staffMode
    ? false
    : (options.enforceReturnWindow ?? Boolean(validated.email));
  const listed = staffMode
    ? await listReturnableLineItemsForStaff(order.id)
    : await listReturnableLineItems(order.id);
  const windowed = enforcePublicRules ? enforcePublicReturnWindow(order, listed) : listed;
  const allReturnableLines = enforcePublicRules
    ? enforcePublicReturnPolicy(windowed, { euDelivery: isEuCountry(orderShippingCountry(order)) }).allowed
    : windowed;
  const defaultReason = mapFormReasonToShopify(validated.reason);
  const selectedLines = pickRequestedLines(
    allReturnableLines,
    validated.requestedItems,
    defaultReason,
    validated.details
  );

  // The SAV opens an exchange the same way as the customer, once the replacement is chosen for every article. An
  // exchange whose size is not known yet is opened as a return, and turned into an exchange on its file later.
  const isCustomerExchange =
    validated.intent === "exchange" &&
    (!staffMode || (validated.requestedItems.length > 0 && validated.requestedItems.every((item) => item.replacementVariantId)));
  const creditBonus = !(staffMode && options.storeCreditBonus === false);
  // A voluntary return asked on the portal is accepted at once (Théo, 2026-12-23, against his rule of 12-14): the
  // customer already chose everything, and money only moves after the warehouse check. A defect or a wrong article
  // stays a request for the SAV: that reason gives the prepaid label, so it is checked by a person first.
  const autoAccept =
    Boolean(options.autoAcceptVoluntary) &&
    !staffMode &&
    !isCustomerExchange &&
    selectedLines.length > 0 &&
    selectedLines.every((entry) => isVoluntaryReturnReason(entry.reason)) &&
    // The Post label only works from Switzerland and Liechtenstein: a return from abroad stays with the SAV.
    ["CH", "LI"].includes(orderShippingCountry(order) ?? "CH");
  const countryCode = orderShippingCountry(order);
  // Delivered in the EU: the Post labels only work from Switzerland and Liechtenstein, and a new size would cross
  // customs again (import VAT a second time). So no exchange there: the customer sends the article back for a
  // refund and orders the size he wants. And never a label, whoever opens the return: our mail gives the address.
  const euDelivery = isEuCountry(countryCode);
  if (euDelivery && (isCustomerExchange || options.mailCase === "exchange")) {
    throw new ShopifyReturnRequestError(
      "EU_EXCHANGE_UNAVAILABLE",
      "Exchanges are not available for orders delivered in the EU: return the item for a refund, then order the size you want.",
      409
    );
  }
  const labelMode: ReturnLabelMode = euDelivery
    ? "none"
    : autoAccept
      ? validated.refundChoice === "store_credit"
        ? "standard_license"
        : "return_license"
      : options.labelMode ?? "return_license";
  const feePercent = options.restockingFeePercent;

  let requestedReturn: OpenedShopifyReturn;
  let approvedReturn: OpenedShopifyReturn;
  let nativeReverseFulfillmentOrderId: string | null = null;
  /** What the shop offered on the exchange lines (under 20 more per pair). */
  let nativeExchangeLinesOffered = 0;
  /** What the SAV settles on the exchange herself: only from the staff form. */
  const exchangeTerms = staffMode ? options.exchangeTerms ?? null : null;
  /** What the customer gets instead, in words, and whether it is another article than the one he sends back. */
  const replacementTitles: string[] = [];
  let anotherModel = false;
  let nativeExchangeResult:
    | Awaited<
        ReturnType<
          typeof import("@/shopify/returns/customerNativeExchange").openNativeCustomerExchange
        >
      >
    | null = null;

  if (isCustomerExchange) {
    const requestedByFli = new Map(
      validated.requestedItems
        .filter((item) => item.fulfillmentLineItemId)
        .map((item) => [item.fulfillmentLineItemId!, item])
    );
    const { openNativeCustomerExchange } = await import(
      "@/shopify/returns/customerNativeExchange"
    );
    const nativeExchangeLines = [];
    for (const entry of selectedLines) {
      const replacementVariantId = String(
        requestedByFli.get(entry.line.fulfillmentLineItemId)?.replacementVariantId ?? ""
      ).trim();
      if (!replacementVariantId) {
        throw new ShopifyReturnRequestError(
          "VALIDATION_ERROR",
          "Exchange requires a replacement variant for each selected item",
          400
        );
      }
      const snap = await snapshotReplacementVariant(replacementVariantId);
      if (snap.title) replacementTitles.push(snap.title);
      if (snap.productTitle && entry.line.title && snap.productTitle.trim().toLowerCase() !== entry.line.title.trim().toLowerCase()) anotherModel = true;
      const displayPaid = entry.line.unitAmount;
      const shopifyPaid = entry.line.shopifyPaidUnitAmount;
      const discountPerUnit =
        displayPaid != null && shopifyPaid != null
          ? Math.max(0, Number((displayPaid - shopifyPaid).toFixed(2)))
          : displayPaid != null && (shopifyPaid == null || shopifyPaid < 0.01)
            ? displayPaid
            : 0;
      // Under 20 more per pair: offered (shopify/returns/exchangeOffer.ts), on top of the paid-price adjustment.
      const offeredPerUnit =
        displayPaid != null && snap.unitPrice != null
          ? exchangeSplit(snap.unitPrice - displayPaid, exchangeTerms?.customerPays?.[entry.line.fulfillmentLineItemId]).offered
          : 0;
      const discountTotal = (discountPerUnit + offeredPerUnit) * entry.quantity;
      nativeExchangeLines.push({
        variantId: replacementVariantId,
        quantity: entry.quantity,
        unitPrice: snap.unitPrice,
        currencyCode: entry.line.currencyCode ?? "CHF",
        appliedDiscountAmount: discountTotal > 0 ? Number(discountTotal.toFixed(2)) : 0,
        offeredAmount: offeredPerUnit > 0 ? Number((offeredPerUnit * entry.quantity).toFixed(2)) : 0,
      });
      nativeExchangeLinesOffered += offeredPerUnit * entry.quantity;
    }
    const tooMuch = exchangeTerms?.role
      ? overSelfDecideCap({ role: exchangeTerms.role, amount: nativeExchangeLinesOffered, totalRefunded: null, currency: "CHF" })
      : null;
    if (tooMuch) throw new ShopifyReturnRequestError("VALIDATION_ERROR", tooMuch, 403);
    nativeExchangeResult = await openNativeCustomerExchange({
      orderId: order.id,
      customerEmail: orderNodeEmail(order),
      returnLines: selectedLines.map((entry) => ({
        fulfillmentLineItemId: entry.line.fulfillmentLineItemId,
        quantity: entry.quantity,
        returnReason: entry.reason,
        paidUnitAmount: entry.line.unitAmount,
        reasonNote: [mapReasonLabel(entry.reason), entry.customerNote]
          .filter(Boolean)
          .join(" — "),
      })),
      exchangeLines: nativeExchangeLines,
    });
    requestedReturn = nativeExchangeResult.return;
    approvedReturn = nativeExchangeResult.return;
    nativeReverseFulfillmentOrderId = nativeExchangeResult.reverseFulfillmentOrderId;
  } else {
    // No fee chosen: the shop rule (env override wins), none for an EU delivery. A chosen fee is kept as is.
    // Store credit asked by the customer: no card fee (the +5 % bonus is added by the SAV when it credits).
    const restockingFee =
      feePercent == null
        ? validated.refundChoice === "store_credit"
          ? undefined
          : defaultReturnRestockingFeeInput(countryCode)
        : feePercent > 0
          ? { percentage: feePercent }
          : undefined;
    const choiceNote = validated.refundChoice ? refundChoiceNote(validated.refundChoice, creditBonus) : null;
    const returnLineItems = selectedLines.map((entry) => ({
      fulfillmentLineItemId: entry.line.fulfillmentLineItemId,
      quantity: entry.quantity,
      returnReason: entry.reason,
      customerNote: [entry.customerNote, choiceNote].filter(Boolean).join(" ").slice(0, 300) || undefined,
      ...(restockingFee ? { restockingFee } : {}),
    }));

    const requestResult = await shopifyGraphQL<{
      returnRequest: {
        return?: OpenedShopifyReturn | null;
        userErrors: ShopifyReturnUserError[];
      };
    }>(RETURN_REQUEST_MUTATION, {
      input: {
        orderId: order.id,
        returnLineItems,
      },
    });

    if (requestResult.errors?.length) {
      throw new ShopifyReturnRequestError(
        "SERVER_ERROR",
        "Shopify returnRequest failed",
        502,
        requestResult.errors
      );
    }

    assertNoReturnUserErrors("returnRequest", requestResult.data?.returnRequest?.userErrors);
    const requested = requestResult.data?.returnRequest?.return;
    if (!requested?.id) {
      throw new ShopifyReturnRequestError(
        "SERVER_ERROR",
        "Shopify returnRequest returned no return id",
        502
      );
    }
    requestedReturn = requested;

    if (options.requestOnly && !staffMode && !autoAccept) {
      // EU withdrawal (lib/sav/returnFees.ts): the customer gets his acknowledgement now, by mail, with the
      // articles and the date and time of receipt. A return from abroad always stops here, so it leaves from here.
      let withdrawal: CreateAndOpenResult["withdrawal"];
      if (isEuWithdrawal({ countryCode, reasonCodes: selectedLines.map((entry) => entry.reason) })) {
        // The moment Shopify recorded the request: the same one the 14 days are counted to.
        const recorded = new Date(requested.createdAt ?? "");
        const receivedAt = (Number.isNaN(recorded.getTime()) ? new Date() : recorded).toISOString();
        const items = selectedLines.map((entry) => `${[entry.line.title, entry.line.variantLabel].filter(Boolean).join(", ")}${entry.quantity > 1 ? ` × ${entry.quantity}` : ""}`);
        const mailTo = orderNodeEmail(order);
        const mail = buildWithdrawalReceivedMail(
          { orderName: order.name, firstName: order.customer?.firstName ?? null, items, receivedAt },
          mailLanguageFromLocale(order.customerLocale) ?? mailLanguageFromEmailDomain(mailTo)
        );
        const sent = await sendReturnMail(mailTo, mail).catch((err) => ({ sent: false, reason: (err as Error)?.message }));
        if (!sent.sent) console.warn("[RETURN_MAIL] withdrawal acknowledgement not sent", { order: order.name, reason: sent.reason });
        withdrawal = { receivedAt, items, mailSent: sent.sent };
      }
      return {
        success: true,
        returnId: requested.id,
        status: requested.status,
        orderId: order.id,
        name: requested.name ?? requested.id,
        intent: "return",
        requestPending: true,
        refundChoice: validated.refundChoice,
        ...(withdrawal ? { withdrawal } : {}),
      };
    }

    const approveResult = await shopifyGraphQL<{
      returnApproveRequest: {
        return?: OpenedShopifyReturn | null;
        userErrors: ShopifyReturnUserError[];
      };
    }>(RETURN_APPROVE_MUTATION, {
      input: { id: requestedReturn.id, notifyCustomer: euDelivery ? !returnMailReady() : labelMode === "none" },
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

    const approved = approveResult.data?.returnApproveRequest?.return;
    if (!approved?.id) {
      throw new ShopifyReturnRequestError(
        "SERVER_ERROR",
        "Shopify returnApproveRequest returned no return id",
        502
      );
    }
    approvedReturn = approved;
    if (String(approvedReturn.status).toUpperCase() !== "OPEN") {
      throw new ShopifyReturnRequestError(
        "SHOPIFY_USER_ERROR",
        "Return was created but not opened",
        422,
        { returnId: approvedReturn.id, status: approvedReturn.status }
      );
    }
  }

  // The return is open on Shopify from here: whatever fails next (label, reverse delivery), our file must exist,
  // else the SAV never sees it, opens a second one, and the first is left open on Shopify (2026-12-11 cleanup).
  let rowWritten = false;
  try {
    let reverseFulfillmentOrderId =
      nativeReverseFulfillmentOrderId ??
      approvedReturn.reverseFulfillmentOrders?.edges?.[0]?.node?.id ??
      null;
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

    // Exchange bookkeeping: what the replacement pair costs more / less than the returned one.
    const exchangeLines: PublicCustomerExchangeLine[] = [];
    /** What the new articles really cost us above what the customer paid; null when one cost is not known. */
    let realExtra: number | null = isCustomerExchange && exchangeTerms ? 0 : null;
    const priceDifferenceDue = nativeExchangeResult?.priceDifferenceDue ?? 0;
    const priceCreditDue = nativeExchangeResult?.priceCreditDue ?? 0;
    if (isCustomerExchange) {
      const byFli = new Map(
        validated.requestedItems
          .filter((item) => item.fulfillmentLineItemId)
          .map((item) => [item.fulfillmentLineItemId!, item])
      );
      for (const entry of selectedLines) {
        const req = byFli.get(entry.line.fulfillmentLineItemId);
        const replacementVariantId = req?.replacementVariantId;
        if (!replacementVariantId) continue;
        const snap = await snapshotReplacementVariant(replacementVariantId);
        const unitDelta = computeUnitPriceDelta(entry.line.unitAmount, snap.unitPrice);
        const purchase = exchangeTerms && (nativeExchangeLinesOffered > 0 || exchangeTerms.buyByHand) ? await (await import("@/lib/sav/exchangeCost")).purchaseCostOf(replacementVariantId, entry.line.unitAmount) : null;
        realExtra = realExtra === null || !purchase || entry.line.unitAmount === null ? null : realExtra + (purchase.chf - entry.line.unitAmount) * entry.quantity;
        exchangeLines.push({
          fulfillmentLineItemId: entry.line.fulfillmentLineItemId,
          replacementVariantId,
          replacementSku: snap.sku,
          replacementTitle: snap.title,
          unitPriceDelta: unitDelta,
          ...(purchase ? { purchase } : {}),
        });
      }
    }
    const exchangePayment: {
      orderId: string;
      orderName: string | null;
      invoiceUrl: string | null;
    } | null = nativeExchangeResult
      ? {
          // Native exchange invoice belongs to the original order.
          orderId: order.id,
          orderName: order.name,
          invoiceUrl: nativeExchangeResult.invoiceUrl,
        }
      : null;
    // The file waits for the customer's payment of the difference before anything else happens.
    // Only an exchange processed at once waits for the payment before the label. The usual one is processed after
    // the warehouse check (lib/sav/exchange.ts): the label goes now (an exchange never costs the customer the label)
    // and the difference is asked at the release.
    const awaitingExchangePayment = isCustomerExchange && priceDifferenceDue > 0 && !staffMode && nativeExchangeResult?.processed === true;
    // A label we pay for is only sent once the difference is paid; `none` = the customer buys the label at the Post.
    const deferLabelUntilExchangePayment = awaitingExchangePayment && labelMode !== "none";

    let label: Awaited<ReturnType<typeof generateShopifyReturnLabel>> | null = null;
    let ourMail: { sent: boolean; reason?: string } = { sent: false };
    let reverseDelivery: ReverseDeliveryNode | null = null;

    // Our own mail, one per case (card, store credit, exchange, our fault), in the customer's language: with the
    // label, or for an EU delivery with our return address and no label (lib/sav/returnAddress.ts).
    const sendAcceptedMail = async (made: Awaited<ReturnType<typeof generateShopifyReturnLabel>> | null) => {
      const mailTo = orderNodeEmail(order);
      const voluntary = selectedLines.every((entry) => isVoluntaryReturnReason(entry.reason));
      const gross = selectedLines.reduce((sum, entry) => sum + (entry.line.unitAmount ?? 0) * entry.quantity, 0);
      const prepaid = labelMode === "standard_license";
      const asked = options.mailCase ?? returnMailCase({
        refundChoice: validated.refundChoice,
        voluntary,
        exchange: validated.intent === "exchange",
      });
      // The mail follows the label really sent: "our fault, at no cost" is never said with a label he pays. From
      // the EU there is no label at all: our fault stays our fault.
      const kind = asked === "our_fault" && !prepaid && !euDelivery ? "card" : asked;
      const bonusOk = !euDelivery || RETURN_FEE_POLICY.euStoreCreditBonus;
      const currency = selectedLines.find((entry) => entry.line.currencyCode)?.line.currencyCode ?? "CHF";
      // An EU order paid in another currency (EUR): the shop's amount is not what the customer paid, so it is not said.
      const paidIn = String(order.presentmentCurrencyCode ?? "").trim().toUpperCase();
      const sayAmount = gross > 0 && !(euDelivery && paidIn && paidIn !== currency.toUpperCase());
      const mail = buildReturnAcceptedMail(
        {
          kind,
          orderName: order.name,
          firstName: order.customer?.firstName ?? null,
          items: selectedLines.map((entry) => [entry.line.title, entry.line.variantLabel].filter(Boolean).join(", ")),
          labelUrl: made?.labelPublicUrl ?? null,
          prepaid,
          trackingNumber: made?.trackingNumber ?? null,
          amount: sayAmount ? Number(gross.toFixed(2)) : null,
          bonus: kind === "store_credit" && bonusOk && creditBonus ? RETURN_FEE_POLICY.storeCreditBonusFlat : 0,
          currency,
          exchange: isCustomerExchange
            ? { due: priceDifferenceDue, offered: Number(nativeExchangeLinesOffered.toFixed(2)), credit: priceCreditDue, newItems: replacementTitles, anotherModel }
            : null,
          euReturn: euDelivery,
        },
        mailLanguageFromLocale(order.customerLocale) ?? mailLanguageFromEmailDomain(mailTo)
      );
      return sendReturnMail(mailTo, mail).catch((err) => ({ sent: false, reason: (err as Error)?.message }));
    };

    if (euDelivery) {
      ourMail = await sendAcceptedMail(null);
      if (!ourMail.sent && returnMailReady()) console.warn("[RETURN_MAIL] EU accepted mail not sent and Shopify was not asked to notify: write to the customer", { order: order.name, reason: ourMail.reason });
    }
    if (labelMode !== "none" && !deferLabelUntilExchangePayment) {
      let license: string | undefined;
      try {
        license = frankingLicenseForLabelMode(labelMode);
      } catch (err) {
        throw new ShopifyReturnRequestError("SERVER_ERROR", (err as Error).message, 500);
      }
      label = await generateShopifyReturnLabel({
        reference: approvedReturn.name || validated.orderNumber,
        publicBaseUrl,
        frankingLicenseOverride: license,
      });

      // Sent before Shopify is told about the label: if it does not leave, Shopify's label e-mail goes out instead.
      ourMail = await sendAcceptedMail(label);
      if (!ourMail.sent) console.warn("[RETURN_MAIL] accepted mail not sent, Shopify notifies instead", { order: order.name, reason: ourMail.reason });

      const reverseDeliveryResult = await shopifyGraphQL<{
        reverseDeliveryCreateWithShipping: {
          reverseDelivery?: ReverseDeliveryNode | null;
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

    const totalAmount = selectedLines.reduce((sum, entry) => {
      if (entry.line.unitAmount == null) return sum;
      return sum + entry.line.unitAmount * entry.quantity;
    }, 0);
    const returnAmount = Number.isFinite(totalAmount) ? Number(totalAmount.toFixed(2)) : 0;
    const currency = selectedLines.find((entry) => entry.line.currencyCode)?.line.currencyCode ?? "CHF";
    const storedLineItems = await fetchShopifyReturnLineItems(approvedReturn.id);
    const receiptLineItems =
      storedLineItems.length > 0
        ? storedLineItems
        : selectedLines.map((entry) => ({
            id: "",
            title: entry.line.title ?? "Item",
            sku: entry.line.sku ?? null,
            variantTitle: null,
            quantity: entry.quantity,
            unitAmount: entry.line.unitAmount,
            currencyCode: entry.line.currencyCode ?? null,
            returnReason: entry.reason,
            returnReasonLabel: mapReasonLabel(entry.reason),
            customerNote: entry.customerNote,
            restockingFeePercent: null,
            restockingFeeAmount: null,
          }));
    const firstLine = selectedLines[0]?.line;
    const customerId =
      approvedReturn.order?.customer?.id || order.customer?.id || null;
    const customerEmail = orderNodeEmail(order);
    const customerEmailComment = validated.customerProvidedEmail
      ? `Customer declared order email: ${validated.customerProvidedEmail}`
      : null;

    const exchangeCreditRefundPreference =
      isCustomerExchange && priceCreditDue > 0
        ? nativeExchangeResult?.refundPreference ?? refundPreferenceForAmount(priceCreditDue)
        : null;
    const customerExchangePayload = isCustomerExchange
      ? {
          intent: "exchange" as const,
          lines: exchangeLines,
          priceDifferenceDue,
          priceOffered: Number(nativeExchangeLinesOffered.toFixed(2)),
          priceCreditDue: priceCreditDue > 0 ? priceCreditDue : null,
          creditRefundPreference: exchangeCreditRefundPreference,
          paymentRequired: priceDifferenceDue > 0,
          /** waiting_return → (warehouse check ok) awaiting_payment | released. See lib/sav/exchangeState.ts. */
          state: nativeExchangeResult?.processed ? ("released" as const) : ("waiting_return" as const),
          openedBy: staffMode ? ("staff" as const) : ("customer" as const),
          at: new Date().toISOString(),
          ...(exchangeTerms?.role ? { by: exchangeTerms.role === "sav" ? "SAV" : "Admin" } : {}),
          ...(nativeExchangeLinesOffered > 0 && Object.keys(exchangeTerms?.customerPays ?? {}).length ? { offerChosen: true } : {}),
          ...(exchangeTerms?.buyByHand ? { buyByHand: true } : {}),
          ...(realExtra !== null ? { realExtra: Number(realExtra.toFixed(2)) } : {}),
          exchangePaymentStatus: awaitingExchangePayment
            ? ("pending" as const)
            : ("not_required" as const),
          publicBaseUrl: publicBaseUrl || null,
          /** Native Shopify exchange balance on the original order. */
          paymentOrder: exchangePayment,
        }
      : undefined;
    const processStep = awaitingExchangePayment ? "awaiting_exchange_payment" : "pending";

    const rawJson = {
      order: {
        id: order.id,
        name: order.name,
        email: customerEmail || null,
        customerId,
        countryCode,
      },
      customerExchange: customerExchangePayload,
      // Who told the customer (our mail, or Shopify's as fallback): the SAV sees it without opening Postmark.
      acceptedMail: label
        ? { by: ourMail.sent ? "shop" : "shopify", at: new Date().toISOString(), reason: ourMail.reason ?? null }
        : null,
      // Request date from the returnRequest payload (the approve payload has none): the 14-day window counts to it.
      return: { ...approvedReturn, createdAt: requestedReturn.createdAt ?? null },
      reverseFulfillmentOrderId,
      reverseDelivery: reverseDelivery
        ? {
            id: reverseDelivery.id,
            labelPublicFileUrl,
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
      form: {
        reason: String(validated.reason).toUpperCase(),
        details: validated.details,
        intent: validated.intent,
        customerProvidedEmail: validated.customerProvidedEmail || null,
        comment: customerEmailComment,
        labelMode,
        restockingFeePercent: feePercent ?? null,
        refundChoice: validated.refundChoice ?? null,
        ...(creditBonus ? {} : { storeCreditBonus: false }),
      },
      swissPost: label?.swissResponse ?? null,
      lineItems: receiptLineItems,
    };
    const sharedFields = {
      externalOrderId: order.name || order.id,
      externalOrderLineId: firstLine?.fulfillmentLineItemId ?? null,
      productId: firstLine?.lineItemId ?? null,
      productTitle:
        selectedLines.length > 1
          ? `${firstLine?.title ?? "Item"} (+${selectedLines.length - 1} more)`
          : firstLine?.title ?? null,
      sku: firstLine?.sku ?? null,
      returnLabelNumber: label?.trackingNumber ?? null,
      labelKey: label?.labelKey ?? null,
      labelStorageUrl: label?.labelStorageUrl ?? null,
      returnAmount,
      currency,
      returnReasonCode: isCustomerExchange
        ? "EXCHANGE"
        : String(validated.reason).toUpperCase(),
      returnReasonLabel: isCustomerExchange
        ? anotherModel
          ? "Échange contre un autre modèle"
          : staffMode
            ? "Échange de taille"
            : "Échange client"
        : mapReasonLabel(validated.reason),
      miraklStatus: approvedReturn.status,
      localStatus: "pending_receipt",
      processStep,
      syncedAt: new Date(),
      quantity: selectedLines.reduce((sum, entry) => sum + entry.quantity, 0),
      apiSource: "shopify-admin-graphql",
      rawJson,
    };

    const auditEntries: object[] = [
      {
        at: new Date().toISOString(),
        step: "shopify_return_auto_open",
        ok: true,
        requestReturnId: requestedReturn.id,
        status: approvedReturn.status,
      },
    ];
    if (awaitingExchangePayment) {
      auditEntries.push({
        at: new Date().toISOString(),
        step: "exchange_payment_required",
        ok: true,
        priceDifferenceDue,
        labelMode,
        orderId: exchangePayment?.orderId ?? order.id,
      });
    }
    if (reverseDelivery && label) {
      auditEntries.push({
        at: new Date().toISOString(),
        step: "shopify_reverse_delivery_label_created",
        ok: true,
        reverseDeliveryId: reverseDelivery.id,
        reverseFulfillmentOrderId,
        trackingNumber: label.trackingNumber,
        labelPublicUrl: label.labelPublicUrl,
        labelMode,
        customerProvidedEmail: validated.customerProvidedEmail || null,
      });
    } else if (!deferLabelUntilExchangePayment) {
      auditEntries.push({
        at: new Date().toISOString(),
        step: "shopify_return_opened_without_label",
        ok: true,
        reverseFulfillmentOrderId,
        customerProvidedEmail: validated.customerProvidedEmail || null,
      });
    }

    rowWritten = true;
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
        ...sharedFields,
        auditLogJson: auditEntries,
      },
      update: {
        ...sharedFields,
        failureMessage: null,
      },
    });

    await afterReturnOpened(approvedReturn.id);

    return {
      success: true,
      returnId: approvedReturn.id,
      status: approvedReturn.status,
      orderId: order.id,
      name: approvedReturn.name ?? approvedReturn.id,
      returnLabelUrl: deferLabelUntilExchangePayment ? null : labelPublicFileUrl,
      returnTrackingNumber: deferLabelUntilExchangePayment ? null : labelTrackingNumber,
      reverseDeliveryId: reverseDelivery?.id || null,
      intent: validated.intent,
      priceDifferenceDue: isCustomerExchange ? priceDifferenceDue : null,
      priceCreditDue: isCustomerExchange && priceCreditDue > 0 ? priceCreditDue : null,
      exchangeInvoiceUrl: exchangePayment?.invoiceUrl ?? null,
      labelPendingPayment: deferLabelUntilExchangePayment,
    };
  } catch (error) {
    if (!rowWritten) {
      await recordIncompleteOpen({
        returnId: approvedReturn.id,
        returnName: approvedReturn.name ?? null,
        requestReturnId: requestedReturn.id,
        requestedAt: requestedReturn.createdAt ?? null,
        order,
        orderNumber: validated.orderNumber,
        reason: String(validated.reason).toUpperCase(),
        error,
      }).catch((e) => console.error("[RETURNS][OPEN] could not record the incomplete return", approvedReturn.id, e));
    }
    throw error;
  }
}

/**
 * A return opened on Shopify whose label or reverse delivery then failed: kept as a file with the error, so it shows
 * in « À remettre à plat » instead of being invisible here and open on Shopify.
 */
async function recordIncompleteOpen(input: {
  returnId: string;
  returnName: string | null;
  requestReturnId: string;
  requestedAt: string | null;
  order: { id: string; name?: string | null };
  orderNumber: string;
  reason: string;
  error: unknown;
}) {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  const at = new Date().toISOString();
  await prisma.marketplaceReturn.upsert({
    where: { platform_externalReturnId: { platform: "shopify", externalReturnId: input.returnId } },
    create: {
      platform: "shopify",
      externalReturnId: input.returnId,
      externalOrderId: input.order.name || input.order.id,
      returnAmount: 0,
      currency: "CHF",
      returnReasonCode: input.reason,
      miraklStatus: "OPEN",
      localStatus: "pending_receipt",
      processStep: "pending",
      syncedAt: new Date(),
      apiSource: "shopify-admin-graphql",
      failureMessage: `Retour ouvert sur Shopify mais pas terminé : ${message}`.slice(0, 500),
      rawJson: {
        order: { id: input.order.id, name: input.order.name ?? input.orderNumber },
        return: { id: input.returnId, name: input.returnName, status: "OPEN", createdAt: input.requestedAt },
      },
      auditLogJson: [{ at, step: "shopify_return_open_incomplete", ok: false, requestReturnId: input.requestReturnId, error: message }],
    },
    update: {
      failureMessage: `Retour ouvert sur Shopify mais pas terminé : ${message}`.slice(0, 500),
    },
  });
}
