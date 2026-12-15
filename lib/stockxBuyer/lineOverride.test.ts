import { describe, expect, it } from "vitest";
import { normalizeOverrideSlug, overrideBypassesBlock, overrideForLine, parseLineOverrides } from "./lineOverride";

describe("parseLineOverrides", () => {
  it("keeps line id and order+gtin rows with a positive cap", () => {
    const rows = parseLineOverrides([
      { lineId: "abc", capChf: 130 },
      { orderId: "207135489", gtin: "00198485455290", capChf: "114", maxUnits: 1 },
      { capChf: 10 },
      { lineId: "nope", capChf: 0 },
    ]);
    expect(rows).toEqual([
      { lineId: "abc", orderId: undefined, gtin: undefined, capChf: 130, maxUnits: undefined, slug: undefined, oneSize: false },
      {
        lineId: undefined,
        orderId: "207135489",
        gtin: "198485455290",
        capChf: 114,
        maxUnits: 1,
        slug: undefined,
        oneSize: false,
      },
    ]);
  });

  it("keeps a forced slug from a bare key or a buy URL", () => {
    const rows = parseLineOverrides([
      {
        lineId: "abc",
        capChf: 350,
        slug: "https://stockx.com/buy/2020-pokemon-hidden-fates-charizard-tin-4x-lot?size=OS",
        oneSize: true,
        maxUnits: 1,
      },
    ]);
    expect(rows[0]?.slug).toBe("2020-pokemon-hidden-fates-charizard-tin-4x-lot");
    expect(rows[0]?.oneSize).toBe(true);
    expect(normalizeOverrideSlug("2020-pokemon-hidden-fates-charizard-tin")).toBe(
      "2020-pokemon-hidden-fates-charizard-tin"
    );
  });
});

describe("overrideForLine", () => {
  const line = { lineId: "abc", galaxusOrderId: "207135489", gtin: "198485455290" };

  it("matches by line id or by order and gtin", () => {
    expect(overrideForLine([{ lineId: "abc", capChf: 130 }], line)?.capChf).toBe(130);
    expect(
      overrideForLine([{ orderId: "207135489", gtin: "198485455290", capChf: 114 }], line)?.capChf
    ).toBe(114);
    expect(overrideForLine([{ orderId: "207135489", gtin: "1", capChf: 10 }], line)).toBeUndefined();
  });
});

describe("overrideBypassesBlock", () => {
  it("retries margin and cap refusals, not a manual hold", () => {
    expect(overrideBypassesBlock("too_expensive", "cap")).toBe(true);
    expect(overrideBypassesBlock("too_expensive", "margin_abort")).toBe(true);
    expect(overrideBypassesBlock("needs_review", "hold_extra_units")).toBe(false);
    expect(overrideBypassesBlock("needs_review", "payment_declined")).toBe(true);
    expect(overrideBypassesBlock("needs_review", "slug_unresolved", true)).toBe(true);
    expect(overrideBypassesBlock("needs_review", "slug_unresolved", false)).toBe(false);
  });
});
