import { describe, expect, it } from "vitest";
import {
  buildUploadConversionAdjustmentsUrl,
  rowResultsFromPartialFailure,
} from "@/adsanalytics/google/conversionAdjustments";
import type { AdsConfig } from "@/adsanalytics/config";
import {
  REFUND_ADJUSTMENT_ACTION_ID,
  classifyAdjustmentResult,
  decideRefundAdjustment,
  refundAdjustmentsGate,
  type RefundOrder,
} from "../adapters/googleAdsRefundAdjustments";

const NOW = new Date("2026-12-26T12:00:00Z");
const CUSTOMER = "6261619509";

function order(over: Partial<RefundOrder> = {}): RefundOrder {
  return {
    orderId: "14008069423490",
    createdAt: new Date("2026-12-10T10:00:00Z"),
    cancelledAt: null,
    originalTotal: 250,
    received: 250,
    refunded: 0,
    lastRefundAt: null,
    currency: "CHF",
    test: false,
    ...over,
  };
}

describe("decideRefundAdjustment", () => {
  it("says nothing about an order that was neither cancelled nor refunded", () => {
    expect(decideRefundAdjustment(order(), CUSTOMER, NOW)).toEqual({ kind: "skip", reason: "nothing_refunded" });
  });

  it("retracts a fully refunded order on the production purchase action, by numeric order id", () => {
    const d = decideRefundAdjustment(
      order({ refunded: 250, lastRefundAt: new Date("2026-12-20T15:30:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d).toEqual({
      kind: "adjust",
      removedValue: 250,
      body: {
        conversionAction: `customers/${CUSTOMER}/conversionActions/${REFUND_ADJUSTMENT_ACTION_ID}`,
        adjustmentType: "RETRACTION",
        orderId: "14008069423490",
        adjustmentDateTime: "2026-12-20 16:30:00+01:00",
      },
    });
  });

  it("retracts a cancelled order even when nothing was refunded (unpaid invoice order)", () => {
    const d = decideRefundAdjustment(order({ cancelledAt: new Date("2026-12-12T08:00:00Z") }), CUSTOMER, NOW);
    expect(d.kind).toBe("adjust");
    if (d.kind === "adjust") {
      expect(d.body.adjustmentType).toBe("RETRACTION");
      expect(d.body.restatementValue).toBeUndefined();
      expect(d.body.adjustmentDateTime).toBe("2026-12-12 09:00:00+01:00");
    }
  });

  it("restates a partly refunded order to what the customer really paid", () => {
    const d = decideRefundAdjustment(
      order({ refunded: 20, lastRefundAt: new Date("2026-12-18T09:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d.kind).toBe("adjust");
    if (d.kind === "adjust") {
      expect(d.body.adjustmentType).toBe("RESTATEMENT");
      expect(d.body.restatementValue).toEqual({ adjustedValue: 230, currencyCode: "CHF" });
      expect(d.removedValue).toBe(20);
    }
  });

  it("ignores items added after the sale: an exchanged order is restated to the money received (order of 2026-11-30)", () => {
    // Paid 172.80, exchanged for a 215 pair never charged on this order (Shopify total 387.80), 20 refunded.
    const d = decideRefundAdjustment(
      order({ originalTotal: 172.8, received: 172.8, refunded: 20, lastRefundAt: new Date("2026-12-18T09:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d.kind === "adjust" && d.body.restatementValue?.adjustedValue).toBe(152.8);
    expect(d.kind === "adjust" && d.removedValue).toBe(20);
  });

  it("retracts an edited order whose payment was fully given back", () => {
    const d = decideRefundAdjustment(
      order({ originalTotal: 247, received: 247, refunded: 247, lastRefundAt: new Date("2026-12-18T09:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d.kind === "adjust" && d.body.adjustmentType).toBe("RETRACTION");
  });

  it("never raises a value: an exchange paid extra that leaves at least the sale amount is left alone", () => {
    const d = decideRefundAdjustment(
      order({ originalTotal: 200, received: 260, refunded: 20, lastRefundAt: new Date("2026-12-18T09:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d).toEqual({ kind: "skip", reason: "nothing_lost" });
  });

  it("dates a replacement now, so that Google takes it over the value sent before", () => {
    const d = decideRefundAdjustment(
      order({ refunded: 20, lastRefundAt: new Date("2026-12-18T09:00:00Z") }),
      CUSTOMER,
      NOW,
      { supersede: true },
    );
    expect(d.kind === "adjust" && d.body.adjustmentDateTime).toBe("2026-12-26 13:00:00+01:00");
  });

  it("never raises a value: a refund above the total is a retraction, not a negative restatement", () => {
    const d = decideRefundAdjustment(
      order({ refunded: 260, lastRefundAt: new Date("2026-12-18T09:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d.kind === "adjust" && d.body.adjustmentType).toBe("RETRACTION");
  });

  it("treats a refund that leaves less than 1 CHF as a full refund", () => {
    const d = decideRefundAdjustment(
      order({ refunded: 249.5, lastRefundAt: new Date("2026-12-18T09:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d.kind === "adjust" && d.body.adjustmentType).toBe("RETRACTION");
  });

  it("ignores rounding refunds under 1 CHF", () => {
    expect(
      decideRefundAdjustment(order({ refunded: 0.4, lastRefundAt: new Date("2026-12-18T09:00:00Z") }), CUSTOMER, NOW),
    ).toEqual({ kind: "skip", reason: "nothing_refunded" });
  });

  it("waits until the sale is 24 hours old (Google refuses earlier)", () => {
    const d = decideRefundAdjustment(
      order({ createdAt: new Date("2026-12-26T02:00:00Z"), refunded: 250, lastRefundAt: new Date("2026-12-26T03:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d).toEqual({ kind: "skip", reason: "too_recent" });
  });

  it("leaves sales older than 54 days alone (Google refuses them)", () => {
    const d = decideRefundAdjustment(
      order({ createdAt: new Date("2026-10-30T10:00:00Z"), refunded: 250, lastRefundAt: new Date("2026-12-20T03:00:00Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d).toEqual({ kind: "skip", reason: "too_old" });
  });

  it("never dates the adjustment before the sale", () => {
    const d = decideRefundAdjustment(
      order({ refunded: 250, lastRefundAt: new Date("2026-12-10T10:00:05Z") }),
      CUSTOMER,
      NOW,
    );
    expect(d.kind === "adjust" && d.body.adjustmentDateTime).toBe("2026-12-10 11:01:00+01:00");
  });

  it("skips test orders, zero-value orders and partial refunds without a date", () => {
    expect(decideRefundAdjustment(order({ test: true, refunded: 250 }), CUSTOMER, NOW)).toEqual({ kind: "skip", reason: "test_order" });
    expect(decideRefundAdjustment(order({ originalTotal: 0, cancelledAt: NOW }), CUSTOMER, NOW)).toEqual({ kind: "skip", reason: "zero_value" });
    expect(decideRefundAdjustment(order({ refunded: 20 }), CUSTOMER, NOW)).toEqual({ kind: "skip", reason: "no_refund_date" });
  });

  it("refuses anything but the numeric Shopify order id (the only id Google knows)", () => {
    expect(() => decideRefundAdjustment(order({ orderId: "#8249", refunded: 250 }), CUSTOMER, NOW)).toThrow(/numeric/);
  });
});

describe("classifyAdjustmentResult", () => {
  it("maps Google answers to outcomes; an unknown refusal is an error", () => {
    expect(classifyAdjustmentResult(null)).toBe("accepted");
    expect(classifyAdjustmentResult("CONVERSION_NOT_FOUND")).toBe("not_from_ads");
    expect(classifyAdjustmentResult("CONVERSION_ALREADY_RETRACTED")).toBe("already_sent");
    expect(classifyAdjustmentResult("RESTATEMENT_ALREADY_EXISTS")).toBe("already_sent");
    expect(classifyAdjustmentResult("MORE_RECENT_RESTATEMENT_FOUND")).toBe("already_sent");
    expect(classifyAdjustmentResult("TOO_RECENT_CONVERSION")).toBe("too_recent");
    expect(classifyAdjustmentResult("CONVERSION_EXPIRED")).toBe("too_old");
    expect(classifyAdjustmentResult("CUSTOMER_NOT_ALLOWLISTED_FOR_THIS_FEATURE")).toBe("error");
  });
});

describe("refundAdjustmentsGate", () => {
  it("is open by default and closed by the kill switch", () => {
    expect(refundAdjustmentsGate({}).open).toBe(true);
    expect(refundAdjustmentsGate({ TRACKING_GOOGLE_ADS_REFUND_ADJUSTMENTS_DISABLED: "1" }).open).toBe(false);
  });
});

describe("conversionAdjustments", () => {
  const cfg = {
    developerToken: "x",
    clientId: "x",
    clientSecret: "x",
    refreshToken: "x",
    loginCustomerId: null,
    customerId: "1234567890",
    apiVersion: "v25",
    timezone: "Europe/Zurich",
  } satisfies AdsConfig;

  it("builds the upload URL", () => {
    expect(buildUploadConversionAdjustmentsUrl(cfg)).toBe(
      "https://googleads.googleapis.com/v25/customers/1234567890:uploadConversionAdjustments",
    );
  });

  it("reads no partial failure as every row accepted", () => {
    expect(rowResultsFromPartialFailure(null, 2)).toEqual([{ ok: true }, { ok: true }]);
  });

  it("reads a partial failure row by row; a missing index means the first row", () => {
    const failure = {
      message: "Multiple errors",
      details: [
        {
          errors: [
            {
              errorCode: { conversionAdjustmentUploadError: "CONVERSION_NOT_FOUND" },
              message: "not found",
              location: { fieldPathElements: [{ fieldName: "conversion_adjustments" }, { fieldName: "order_id" }] },
            },
            {
              errorCode: { conversionAdjustmentUploadError: "CONVERSION_ALREADY_RETRACTED" },
              message: "already",
              location: { fieldPathElements: [{ fieldName: "conversion_adjustments", index: 2 }] },
            },
          ],
        },
      ],
    };
    expect(rowResultsFromPartialFailure(failure, 3)).toEqual([
      { ok: false, code: "CONVERSION_NOT_FOUND", message: "not found" },
      { ok: true },
      { ok: false, code: "CONVERSION_ALREADY_RETRACTED", message: "already" },
    ]);
  });

  it("throws on a failure that names no row instead of reading it as a success", () => {
    expect(() => rowResultsFromPartialFailure({ message: "whole request refused" }, 2)).toThrow(/whole request refused/);
    expect(() =>
      rowResultsFromPartialFailure(
        { details: [{ errors: [{ errorCode: { requestError: "X" }, message: "bad request", location: { fieldPathElements: [{ fieldName: "customer_id" }] } }] }] },
        2,
      ),
    ).toThrow(/bad request/);
  });
});
