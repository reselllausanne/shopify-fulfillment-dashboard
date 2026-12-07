import { describe, expect, it } from "vitest";
import {
  buildStockxTokenPool,
  describeStockxGraphqlError,
  fetchBuyOrderAcrossTokens,
  isStockxGraphqlUnauthorized,
  type BuyOrderFetchResult,
} from "./stockxBuyOrderTokens";

// Shape observed in prod on 2026-12-07 (HTTP 200, data.viewer.order = null).
const UNAUTHORIZED_200 = {
  errors: [
    {
      message: "Failed to fetch from Subgraph 'order' at Path 'viewer'.",
      extensions: {
        errors: [
          {
            message: "Unauthorized",
            path: ["viewer", "order"],
            extensions: {
              httpStatusCode: 401,
              payload: { type: "UNAUTHORIZED", message: "ACCESS_DENIED" },
              code: "LEGACY_ORIGIN_SERVER_ERROR",
            },
          },
        ],
      },
    },
  ],
  data: { viewer: { order: null } },
};

describe("isStockxGraphqlUnauthorized", () => {
  it("detects the nested 401 of a foreign-account buy", () => {
    expect(isStockxGraphqlUnauthorized(UNAUTHORIZED_200)).toBe(true);
    expect(describeStockxGraphqlError(UNAUTHORIZED_200)).toMatch(/401/);
  });

  it("ignores answers without errors and other errors", () => {
    expect(isStockxGraphqlUnauthorized({ data: { viewer: { order: { id: 1 } } } })).toBe(false);
    expect(isStockxGraphqlUnauthorized(null)).toBe(false);
    const other = { errors: [{ message: "Internal error", extensions: { httpStatusCode: 500 } }] };
    expect(isStockxGraphqlUnauthorized(other)).toBe(false);
    expect(describeStockxGraphqlError(other)).toBe("Internal error");
    expect(describeStockxGraphqlError({ data: {} })).toBeNull();
  });
});

describe("buildStockxTokenPool", () => {
  it("keeps the primary first, strips Bearer, dedupes and drops empties", () => {
    expect(buildStockxTokenPool("Bearer aaa", ["bbb", " aaa ", "", null, undefined, "bbb"])).toEqual([
      "aaa",
      "bbb",
    ]);
    expect(buildStockxTokenPool("", [])).toEqual([]);
  });
});

function fetcher(answers: Record<string, BuyOrderFetchResult>, calls: string[]) {
  return async (token: string): Promise<BuyOrderFetchResult> => {
    calls.push(token);
    return answers[token] ?? { httpStatus: 200, buyOrder: null, error: "StockX GraphQL 401 (buy not visible from this account)" };
  };
}

describe("fetchBuyOrderAcrossTokens", () => {
  const order = { id: "o1", shipping: { shipment: { trackingUrl: "https://www.dhl.com/track?2727554642" } } };

  it("falls through to the account that owns the buy", async () => {
    const calls: string[] = [];
    const res = await fetchBuyOrderAcrossTokens({
      tokens: ["dash", "galaxus"],
      chainId: "c",
      orderId: "o",
      fetch: fetcher({ galaxus: { httpStatus: 200, buyOrder: order, error: null } }, calls),
    });
    expect(res.buyOrder).toBe(order);
    expect(res.tokenIndex).toBe(1);
    expect(res.attempts).toBe(2);
    expect(calls).toEqual(["dash", "galaxus"]);
  });

  it("tries the preferred account first", async () => {
    const calls: string[] = [];
    const res = await fetchBuyOrderAcrossTokens({
      tokens: ["dash", "galaxus"],
      chainId: "c",
      orderId: "o",
      preferredIndex: 1,
      fetch: fetcher({ galaxus: { httpStatus: 200, buyOrder: order, error: null } }, calls),
    });
    expect(res.tokenIndex).toBe(1);
    expect(calls).toEqual(["galaxus"]);
  });

  it("reports how many accounts were tried when none sees the buy", async () => {
    const calls: string[] = [];
    const res = await fetchBuyOrderAcrossTokens({
      tokens: ["dash", "galaxus"],
      chainId: "c",
      orderId: "o",
      fetch: fetcher({}, calls),
    });
    expect(res.buyOrder).toBeNull();
    expect(res.tokenIndex).toBeNull();
    expect(res.httpStatus).toBe(200);
    expect(res.error).toMatch(/tried 2\/2 accounts/);
  });

  it("prefers a non-auth failure as the reported error", async () => {
    const calls: string[] = [];
    const res = await fetchBuyOrderAcrossTokens({
      tokens: ["dash", "galaxus"],
      chainId: "c",
      orderId: "o",
      fetch: fetcher({ galaxus: { httpStatus: 503, buyOrder: null, error: "HTTP 503" } }, calls),
    });
    expect(res.httpStatus).toBe(503);
    expect(res.error).toMatch(/HTTP 503/);
  });

  it("honours shouldStop and an empty pool", async () => {
    const calls: string[] = [];
    const stopped = await fetchBuyOrderAcrossTokens({
      tokens: ["dash", "galaxus"],
      chainId: "c",
      orderId: "o",
      shouldStop: () => calls.length >= 1,
      fetch: fetcher({}, calls),
    });
    expect(stopped.attempts).toBe(1);
    expect(calls).toEqual(["dash"]);
    const empty = await fetchBuyOrderAcrossTokens({ tokens: [], chainId: "c", orderId: "o", fetch: fetcher({}, calls) });
    expect(empty.attempts).toBe(0);
    expect(empty.error).toMatch(/Missing/);
  });
});
