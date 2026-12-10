import { beforeEach, describe, expect, it, vi } from "vitest";

const executeRaw = vi.fn(async (..._args: unknown[]) => 0);
vi.mock("@/app/lib/prisma", () => ({
  prisma: { $executeRaw: (...args: unknown[]) => executeRaw(...args) },
}));

import { upsertCampaignDaily, upsertProductDaily } from "@/adsanalytics/repository";
import type { AggregatedProductRow, CampaignDailyRow } from "@/adsanalytics/transform";

function productRow(i: number): AggregatedProductRow {
  return {
    date: "2026-12-01",
    campaignId: BigInt(111),
    merchantId: BigInt(222),
    feedLabel: "CH",
    languageCode: "fr",
    offerId: `shopify_CH_${i}_${i}`,
    campaignName: "PMax",
    title: `Title ${i}`,
    brand: "Brand",
    productType: "Shoes",
    customAttr0: "",
    customAttr1: "",
    customAttr2: "",
    customAttr3: "",
    customAttr4: "",
    impressions: BigInt(10),
    clicks: BigInt(1),
    costMicros: BigInt(1500000),
    conversions: 0.333333,
    conversionValue: 12.5,
    shopifyProductId: i % 2 === 0 ? BigInt(i) : null,
    shopifyVariantId: i % 2 === 0 ? BigInt(i) : null,
    attributeConflict: false,
    sourceRows: 1,
  } as unknown as AggregatedProductRow;
}

function sqlOf(callIdx: number): { text: string; values: unknown[] } {
  const sql = executeRaw.mock.calls[callIdx][0] as { strings: string[]; values: unknown[] };
  return { text: sql.strings.join("?"), values: sql.values };
}

describe("ads daily upserts write only rows that changed", () => {
  beforeEach(() => {
    executeRaw.mockReset();
    executeRaw.mockImplementation(async () => 0);
  });

  it("product daily: identical rows are dropped before the insert, batches of 300", async () => {
    const rows = Array.from({ length: 301 }, (_, i) => productRow(i));
    const written = await upsertProductDaily(rows);

    // Reported count stays "keys processed" (run stats), not rows physically written.
    expect(written).toBe(301);
    expect(executeRaw).toHaveBeenCalledTimes(2);

    const { text, values } = sqlOf(0);
    expect(text).toContain('INSERT INTO "public"."ads_product_daily"');
    expect(text).toContain('LEFT JOIN "public"."ads_product_daily" t');
    // Join on the full unique key, so a matched row is exactly the conflict row.
    for (const col of ["date", "campaign_id", "merchant_id", "feed_label", "language_code", "offer_id"]) {
      expect(text).toContain(`t."${col}" = v."${col}"`);
    }
    expect(text).toContain('WHERE t."id" IS NULL');
    expect(text).toContain("IS DISTINCT FROM");
    // Every column the DO UPDATE assigns (except updated_at) is part of the comparison.
    const assigned = Array.from(text.matchAll(/"(\w+)" = EXCLUDED\."\1"/g)).map((m) => m[1]);
    expect(assigned.length).toBe(18);
    for (const col of assigned) {
      expect(text).toContain(`t."${col}"`);
      expect(text).toContain(`v."${col}"`);
    }
    // Compared as stored: numeric(18, 6), not the raw API precision.
    expect(text).toContain("::numeric(18, 6)");
    // The upsert itself is unchanged for rows that do differ.
    expect(text).toContain(
      'ON CONFLICT ("date", "campaign_id", "merchant_id", "feed_label", "language_code", "offer_id")'
    );
    expect(text).toContain('"updated_at" = CURRENT_TIMESTAMP');
    // 25 bound values per row.
    expect(values.length).toBe(300 * 25);
  });

  it("campaign daily: same pre-filter on (date, campaign_id)", async () => {
    const row = {
      date: "2026-12-01",
      campaignId: BigInt(111),
      campaignName: "PMax",
      campaignStatus: "ENABLED",
      channelType: "PERFORMANCE_MAX",
      impressions: BigInt(10),
      clicks: BigInt(1),
      costMicros: BigInt(1500000),
      conversions: 1,
      conversionValue: 99.9,
    } as unknown as CampaignDailyRow;
    expect(await upsertCampaignDaily([row])).toBe(1);

    const { text, values } = sqlOf(0);
    expect(text).toContain('LEFT JOIN "public"."ads_campaign_daily" t');
    expect(text).toContain('t."date" = v."date" AND t."campaign_id" = v."campaign_id"');
    expect(text).toContain('WHERE t."id" IS NULL');
    const assigned = Array.from(text.matchAll(/"(\w+)" = EXCLUDED\."\1"/g)).map((m) => m[1]);
    expect(assigned.length).toBe(8);
    for (const col of assigned) {
      expect(text).toContain(`t."${col}"`);
      expect(text).toContain(`v."${col}"`);
    }
    expect(values.length).toBe(11);
  });

  it("no rows, no statement", async () => {
    expect(await upsertProductDaily([])).toBe(0);
    expect(await upsertCampaignDaily([])).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });
});
