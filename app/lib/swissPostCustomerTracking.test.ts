import { describe, expect, it } from "vitest";
import {
  buildSwissPostTrackingUrl,
  guardSwissPostFulfillmentTracking,
  isRetiredSwissPostTrackingUrl,
  looksLikeSwissPostIdent,
  refreshSwissPostTrackingUrl,
  resolveSwissPostCustomerTracking,
  shopifyOrderIdAliases,
  toShopifyOrderGid,
} from "@/app/lib/swissPostCustomerTracking";

// Fake parcel codes only (never a real customer's number).
const FAKE_CODE = "99.00.123456.12345678";
const LIVE_LINK = `https://www.post.ch/swisspost-tracking?formattedParcelCodes=${FAKE_CODE}`;
const RETIRED_LINK = `https://service.post.ch/ekp-web/ui/entry/search/${FAKE_CODE}`;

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
    expect(resolved?.trackingUrl).toBe(
      "https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.60.123456"
    );
  });

  it("never hands a customer the retired service.post.ch/ekp-web link (it answers 404)", () => {
    // Shopify fulfillment made before the switch: old link next to the number.
    expect(
      resolveSwissPostCustomerTracking({ trackingNumber: FAKE_CODE, trackingUrl: RETIRED_LINK, trackingCompany: "Swiss Post" })
    ).toEqual({ trackingNumber: FAKE_CODE, trackingUrl: LIVE_LINK });
    // Only the old link: the code is read back from it.
    expect(resolveSwissPostCustomerTracking({ trackingUrl: RETIRED_LINK })).toEqual({
      trackingNumber: FAKE_CODE,
      trackingUrl: LIVE_LINK,
    });
  });

  it("keeps a current Swiss Post link as it is", () => {
    const deepLink = "https://mys.post.ch/my-consignments/deeplink-search?formattedParcelCodes=990012345612345678";
    expect(resolveSwissPostCustomerTracking({ trackingNumber: FAKE_CODE, trackingUrl: deepLink })).toEqual({
      trackingNumber: FAKE_CODE,
      trackingUrl: deepLink,
    });
    expect(resolveSwissPostCustomerTracking({ trackingNumber: FAKE_CODE, trackingUrl: LIVE_LINK })?.trackingUrl).toBe(
      LIVE_LINK
    );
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

describe("buildSwissPostTrackingUrl (public link documented on post.ch)", () => {
  it("builds www.post.ch/swisspost-tracking?formattedParcelCodes=<code>", () => {
    expect(buildSwissPostTrackingUrl(FAKE_CODE)).toBe(LIVE_LINK);
    expect(buildSwissPostTrackingUrl("990012345612345678")).toBe(
      "https://www.post.ch/swisspost-tracking?formattedParcelCodes=990012345612345678"
    );
  });

  it("never points at the retired host, swisspost.ch or a language path (all answer 404)", () => {
    const url = new URL(buildSwissPostTrackingUrl(FAKE_CODE));
    expect(url.hostname).toBe("www.post.ch");
    expect(url.pathname).toBe("/swisspost-tracking");
    expect(url.searchParams.get("formattedParcelCodes")).toBe(FAKE_CODE);
    expect(isRetiredSwissPostTrackingUrl(url.toString())).toBe(false);
  });

  it("drops blanks and encodes the code", () => {
    expect(buildSwissPostTrackingUrl("  99.00.123456.12345678 \n")).toBe(LIVE_LINK);
    expect(buildSwissPostTrackingUrl("99 00 123456 12345678")).toBe(
      "https://www.post.ch/swisspost-tracking?formattedParcelCodes=990012345612345678"
    );
    expect(buildSwissPostTrackingUrl("RR123/456&CH")).toBe(
      "https://www.post.ch/swisspost-tracking?formattedParcelCodes=RR123%2F456%26CH"
    );
  });
});

describe("retired Swiss Post links", () => {
  it("spots any service.post.ch/ekp-web link, nothing else", () => {
    expect(isRetiredSwissPostTrackingUrl(RETIRED_LINK)).toBe(true);
    expect(isRetiredSwissPostTrackingUrl("https://service.post.ch/ekp-web/ui/list")).toBe(true);
    expect(isRetiredSwissPostTrackingUrl(LIVE_LINK)).toBe(false);
    expect(isRetiredSwissPostTrackingUrl("https://service.post.ch/EasyTrack/secure/?lang=en")).toBe(false);
    expect(isRetiredSwissPostTrackingUrl("https://www.ups.com/track?tracknum=1Z999AA10123456784")).toBe(false);
    expect(isRetiredSwissPostTrackingUrl("not a url")).toBe(false);
    expect(isRetiredSwissPostTrackingUrl(null)).toBe(false);
  });

  it("rebuilds an old link from the number, or from the code it carries", () => {
    expect(refreshSwissPostTrackingUrl(RETIRED_LINK, FAKE_CODE)).toBe(LIVE_LINK);
    expect(refreshSwissPostTrackingUrl(RETIRED_LINK)).toBe(LIVE_LINK);
    expect(refreshSwissPostTrackingUrl(`https://service.post.ch/ekp-web/ui/entry/search/${encodeURIComponent(FAKE_CODE)}/`, null)).toBe(
      LIVE_LINK
    );
  });

  it("passes other links through and blanks to null", () => {
    expect(refreshSwissPostTrackingUrl(LIVE_LINK, FAKE_CODE)).toBe(LIVE_LINK);
    expect(refreshSwissPostTrackingUrl("https://www.dhl.com/track?id=1", "1")).toBe("https://www.dhl.com/track?id=1");
    expect(refreshSwissPostTrackingUrl("   ", FAKE_CODE)).toBeNull();
    expect(refreshSwissPostTrackingUrl(null)).toBeNull();
    // An old link with no code anywhere: nothing better to give, kept as is.
    expect(refreshSwissPostTrackingUrl("https://service.post.ch/ekp-web/ui/list")).toBe(
      "https://service.post.ch/ekp-web/ui/list"
    );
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
