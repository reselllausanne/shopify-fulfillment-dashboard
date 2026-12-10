import { describe, expect, it } from "vitest";
import {
  buildSwissPostTrackingUrl,
  guardSwissPostFulfillmentTracking,
  looksLikeSwissPostIdent,
  resolveSwissPostCustomerTracking,
  shopifyOrderIdAliases,
  toShopifyOrderGid,
} from "@/app/lib/swissPostCustomerTracking";

describe("toShopifyOrderGid", () => {
  it("promotes a bare numeric id to the canonical GID", () => {
    expect(toShopifyOrderGid("13497769853314")).toBe("gid://shopify/Order/13497769853314");
    expect(toShopifyOrderGid(13497769853314)).toBe("gid://shopify/Order/13497769853314");
  });

  it("leaves an already canonical GID untouched", () => {
    expect(toShopifyOrderGid("gid://shopify/Order/123")).toBe("gid://shopify/Order/123");
  });

  it("returns an empty string for blank input", () => {
    expect(toShopifyOrderGid(null)).toBe("");
    expect(toShopifyOrderGid("   ")).toBe("");
  });
});

describe("swissPostCustomerTracking", () => {
  it("aliases numeric and gid order ids", () => {
    expect(shopifyOrderIdAliases("gid://shopify/Order/123")).toEqual([
      "gid://shopify/Order/123",
      "123",
    ]);
    expect(shopifyOrderIdAliases(123)).toEqual(["123", "gid://shopify/Order/123"]);
  });

  it("accepts Swiss Post ident and builds search url", () => {
    expect(looksLikeSwissPostIdent("99.01.234567")).toBe(true);
    expect(looksLikeSwissPostIdent("1Z999AA10123456784")).toBe(false);
    expect(buildSwissPostTrackingUrl("99.01.234567")).toContain("99.01.234567");
  });

  it("resolves outbound tracking from Shopify company + number", () => {
    const resolved = resolveSwissPostCustomerTracking({
      trackingNumber: "99.60.123456",
      trackingCompany: "La Poste",
    });
    expect(resolved?.trackingNumber).toBe("99.60.123456");
    expect(resolved?.trackingUrl).toContain("service.post.ch");
  });

  it("ignores StockX inbound AWB even if company says Swiss Post", () => {
    expect(
      resolveSwissPostCustomerTracking({
        trackingNumber: "1Z999AA10123456784",
        trackingCompany: "Swiss Post",
      })
    ).toBeNull();
  });
});

describe("guardSwissPostFulfillmentTracking (customer tracking is only ever Swiss Post)", () => {
  it("accepts real Swiss Post idents (dotted and compact)", () => {
    expect(guardSwissPostFulfillmentTracking({ trackingNumber: "99.60.163808.00005064" })).toEqual({ ok: true });
    expect(guardSwissPostFulfillmentTracking({ trackingNumber: "996016380800005064" })).toEqual({ ok: true });
    expect(guardSwissPostFulfillmentTracking({ trackingNumber: "99.01.234567" })).toEqual({ ok: true });
  });

  it("refuses a StockX inbound AWB (UPS / DHL shapes)", () => {
    for (const awb of ["1Z999AA10123456784", "JD014600003912345678", "1234567890"]) {
      const res = guardSwissPostFulfillmentTracking({ trackingNumber: awb });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("tracking_not_swiss_post");
    }
  });

  it("refuses a number equal to a known StockX AWB of the match, even if it looks Swiss Post", () => {
    const res = guardSwissPostFulfillmentTracking({
      trackingNumber: "99.60.163808.00005064",
      knownStockxAwbs: [null, "996016380800005064"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("tracking_is_stockx_awb");
  });

  it("compares known AWBs ignoring case, spaces and dots", () => {
    const res = guardSwissPostFulfillmentTracking({
      trackingNumber: "1z999aa10123456784",
      knownStockxAwbs: ["1Z 999AA1 0123456784"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("tracking_is_stockx_awb");
  });

  it("refuses an empty tracking number", () => {
    for (const t of ["", "   ", null, undefined]) {
      const res = guardSwissPostFulfillmentTracking({ trackingNumber: t });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("tracking_missing");
    }
  });

  it("a company name of 'Swiss Post' never makes a foreign number acceptable (number only)", () => {
    expect(guardSwissPostFulfillmentTracking({ trackingNumber: "GB123456789" }).ok).toBe(false);
  });
});
