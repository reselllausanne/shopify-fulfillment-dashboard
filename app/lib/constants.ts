export const DEFAULT_QUERY = `query Buying(
  $first: Int
  $after: String
  $currencyCode: CurrencyCode
  $query: String
  $state: BuyingGeneralState
  $sort: BuyingSortInput
  $order: AscDescOrderInput
) {
  viewer {
    buying(
      query: $query
      state: $state
      currencyCode: $currencyCode
      first: $first
      after: $after
      sort: $sort
      order: $order
    ) {
      edges {
        node {
          chainId
          orderId
          orderNumber
          amount
          currencyCode
          purchaseDate
          creationDate
          estimatedDeliveryDateRange {
            estimatedDeliveryDate
            latestEstimatedDeliveryDate
          }
          state {
            statusKey
            statusTitle
            changedAt
            updatedAt
          }
          localizedSizeTitle
          localizedSizeType
          productVariant {
            id
            traits {
              size
              sizeDescriptor
            }
            sizeChart {
              baseType
              baseSize
              displayOptions {
                size
                type
              }
            }
            product {
              id
              name
              title
              model
              styleId
              primaryCategory
              productCategory
              contentGroup
              media {
                thumbUrl
              }
            }
          }
        }
      }
      pageInfo {
        endCursor
        hasNextPage
        totalCount
        startCursor
        hasPreviousPage
      }
    }
  }
}`;

export const DEFAULT_VARIABLES = {
  first: 50,
  after: "",
  currencyCode: "CHF",
  query: null,
  state: "PENDING",
  sort: "MATCHED_AT",
  order: "DESC",
};

/** Legacy VPS working payload (StockX Pro) */
export const STOCKX_LEGACY_OPERATION_NAME = "Buying";
export const STOCKX_LEGACY_PERSISTED_QUERY_HASH =
  "";
export const STOCKX_LEGACY_VARIABLES = {
  first: 50,
  after: "",
  currencyCode: "CHF",
  query: null,
  state: "PENDING",
  sort: "MATCHED_AT",
  order: "DESC",
};

/**
 * Same as browser Network → graphql for the buying list (hash can change on deploy).
 * 2026-12-10: StockX dropped FetchCurrentBids (PersistedQueryNotFound); the buying page now sends
 * GetBuyingTableData, same variables, same viewer.buying.edges shape.
 */
export const STOCKX_PERSISTED_OPERATION_NAME = "GetBuyingTableData";
export const STOCKX_PERSISTED_QUERY_HASH =
  "1c6bd81d62599316be18d6a2b2e9ae1c92967bc6fcbe69f8e5cc2935dc75a167";
export const STOCKX_PERSISTED_VARIABLES = {
  first: 100,
  state: "PENDING",
  sort: "MATCHED_AT",
  order: "DESC",
  currencyCode: "CHF",
  market: "CH",
  country: "CH",
  page: { index: 1 },
};

/** Single buy order (tracking, AWB, pricing) — same as browser persisted op. Hash changes on deploy. */
export const STOCKX_GET_BUY_ORDER_OPERATION_NAME = "getBuyOrder";
export const STOCKX_GET_BUY_ORDER_PERSISTED_HASH =
  "9b06bf970cee1dd33455c0ef16834ba7ddee7764fb5e1ea078d3ef368a809f17";

/** Variables required by persisted getBuyOrder (StockX adds flags over time). */
export function buildStockxGetBuyOrderVariables(params: {
  chainId: string;
  orderId?: string | null;
}): Record<string, unknown> {
  const variables: Record<string, unknown> = {
    chainId: String(params.chainId ?? "").trim(),
    country: "CH",
    market: "CH",
    isShipByDateEnabled: true,
    isDFSUpdatesEnabled: true,
    isMysteryBoxEnabled: true,
  };
  const orderId = String(params.orderId ?? "").trim();
  if (orderId) variables.orderId = orderId;
  return variables;
}

/** Purchase pricing persisted op (estimate total/adjustments). */
export const STOCKX_PURCHASE_PRICING_OPERATION_NAME = "PurchasePricing";
export const STOCKX_PURCHASE_PRICING_PERSISTED_HASH =
  "fd0522ecdbc464f7870ad6725768048a45ed761573dc26d249574be9e8562a0e";

