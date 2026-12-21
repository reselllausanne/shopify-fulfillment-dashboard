import { describe, expect, it } from "vitest";
import {
  mergeLineItemCustomAttributes,
  parseShopifyLineItemDelivery,
  resolveDeliveryPromise,
} from "@/app/lib/shopifyLineItemDelivery";

describe("parseShopifyLineItemDelivery", () => {
  it("reads standard delivery from line item custom attributes", () => {
    const result = parseShopifyLineItemDelivery({
      customAttributes: [
        { key: "Mode d'expédition", value: "Standard" },
        { key: "Estimation livraison", value: "5 à 12 jours ouvrés" },
        { key: "_delivery", value: "standard" },
        { key: "_express_price", value: "" },
      ],
      expressAvailableMetafield: "true",
      expressPriceMetafield: '{"amount":"199.00","currency_code":"CHF"}',
    });

    expect(result.deliveryMode).toBe("standard");
    expect(result.deliveryModeLabel).toBe("Standard");
    expect(result.deliveryEstimate).toBe("5 à 12 jours ouvrés");
    expect(result.expressAvailable).toBe(true);
    expect(result.expressPrice).toBeNull();
  });

  it("reads express delivery from line item group custom attributes", () => {
    const result = parseShopifyLineItemDelivery({
      customAttributes: mergeLineItemCustomAttributes([], [
        { key: "Mode d'expédition", value: "Livraison express 2 à 5 jours ouvrés" },
        { key: "Estimation livraison", value: "2 à 5 jours ouvrés" },
        { key: "_delivery", value: "express" },
        { key: "_express_price", value: "21900" },
      ]),
    });

    expect(result.deliveryMode).toBe("express");
    expect(result.deliveryModeLabel).toBe("Livraison express 2 à 5 jours ouvrés");
    expect(result.deliveryEstimate).toBe("2 à 5 jours ouvrés");
    expect(result.expressPrice).toBe("CHF 219.00");
  });

  it("reads express delivery from hidden attribute", () => {
    const result = parseShopifyLineItemDelivery({
      customAttributes: [
        { key: "Mode d'expédition", value: "Express" },
        { key: "Estimation livraison", value: "2 à 5 jours ouvrés" },
        { key: "_delivery", value: "express" },
        { key: "_express_price", value: '{"amount":"219.00","currency_code":"CHF"}' },
      ],
    });

    expect(result.deliveryMode).toBe("express");
    expect(result.deliveryModeLabel).toBe("Express");
    expect(result.expressPrice).toBe("CHF 219.00");
  });
});

describe("resolveDeliveryPromise (what the customer was promised: three cases, not two)", () => {
  // The three attribute sets below are copied from real orders of December 2026.
  it("48 h: same `_delivery=express` as the 2 to 5 days option, told apart by the estimate", () => {
    expect(
      resolveDeliveryPromise({
        customAttributes: [
          { key: "_delivery", value: "express" },
          { key: "Mode d'expédition", value: "Livraison express 48H" },
          { key: "_estimation_livraison", value: "48H" },
          { key: "_express_price", value: "31300" },
        ],
      })
    ).toBe("h48");
  });

  it("express 2 to 5 working days", () => {
    expect(
      resolveDeliveryPromise({
        customAttributes: [
          { key: "_delivery", value: "express" },
          { key: "Mode d'expédition", value: "Livraison express 2 à 5 jours ouvrés" },
          { key: "_estimation_livraison", value: "2 à 5 jours ouvrés" },
        ],
      })
    ).toBe("express");
  });

  it("standard", () => {
    expect(
      resolveDeliveryPromise({
        customAttributes: [
          { key: "_delivery", value: "standard" },
          { key: "Mode d'expédition", value: "Standard" },
        ],
      })
    ).toBe("standard");
  });

  it("reads the German storefront label too", () => {
    expect(
      resolveDeliveryPromise({ customAttributes: [{ key: "_delivery", value: "express" }, { key: "Mode d'expédition", value: "Express 48h" }] })
    ).toBe("h48");
  });

  it("the variant flag only decides when the line says express and nothing more", () => {
    const bare = [{ key: "_delivery", value: "express" }];
    expect(resolveDeliveryPromise({ customAttributes: bare, delivery48hMetafield: "true" })).toBe("h48");
    expect(resolveDeliveryPromise({ customAttributes: bare, delivery48hMetafield: "false" })).toBe("express");
    // The line was sold as 2 to 5 days: stock arriving in the warehouse later does not rewrite the promise.
    expect(
      resolveDeliveryPromise({
        customAttributes: [...bare, { key: "_estimation_livraison", value: "2 à 5 jours ouvrés" }],
        delivery48hMetafield: "true",
      })
    ).toBe("express");
    expect(resolveDeliveryPromise({ customAttributes: [{ key: "_delivery", value: "standard" }], delivery48hMetafield: "true" })).toBe("standard");
  });

  it("says nothing when the line carries no delivery attribute", () => {
    expect(resolveDeliveryPromise({ customAttributes: [] })).toBeNull();
    expect(resolveDeliveryPromise({ customAttributes: null, delivery48hMetafield: "true" })).toBeNull();
  });

  it("the parsed line carries the promise and the hidden estimate", () => {
    const info = parseShopifyLineItemDelivery({
      customAttributes: [
        { key: "_delivery", value: "express" },
        { key: "_estimation_livraison", value: "48H" },
      ],
    });
    expect(info.deliveryMode).toBe("express");
    expect(info.deliveryPromise).toBe("h48");
    expect(info.deliveryEstimate).toBe("48H");
  });
});
