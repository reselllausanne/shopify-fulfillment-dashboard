import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SentAccumulator, computeCrossCheck, scanArchivedFeedFiles, scanDbSnapshots } from "../sentCrossCheck";

const reported = new Map<string, string[]>([
  ["STX_198480965312", ["SPEC_MISSING"]], // sent, stock>0 -> real blocker
  ["STX_198480965329", ["IMAGE_MISSING"]], // sent, stock 0
  ["NER_2000005397011", ["GTIN_INVALID"]], // sent, no stock row
  ["REI_4000000000001", ["CATEGORY"]], // not sent any more -> stale
]);

function files() {
  const dir = mkdtempSync(join(tmpdir(), "galaxus-sent-"));
  const stock = join(dir, "StockData.csv");
  const price = join(dir, "PriceData.csv");
  writeFileSync(
    stock,
    [
      "ProviderKey,QuantityOnStock,RestockTime",
      "STX_198480965312,3,",
      "STX_198480965329,0,",
      "STX_198480965336,5,", // live-probable: stock>0, priced, not reported
      "NER_000000009999,2,", // stock>0 but no price row
      "WEL_1,0,",
    ].join("\n")
  );
  writeFileSync(
    price,
    [
      "ProviderKey,PurchasePriceExclVat_CHF,SuggestedRetailPriceInclVat_CHF,VatRatePercentage,DeliveryRouteId",
      "STX_198480965312,100.50,,8.1,",
      "STX_198480965329,90.00,,8.1,",
      "STX_198480965336,80.00,,8.1,",
      "NER_2000005397011,33.00,,8.1,",
      "WEL_1,5,,8.1,",
      "STX_500064981609,10,,8.1,", // restricted GS1 prefix, not reported
    ].join("\n")
  );
  return { stock, price };
}

describe("computeCrossCheck over archived feed files", () => {
  it("classifies reported vs sent, live-probable, stock-without-price and restricted census", async () => {
    const acc = new SentAccumulator(new Set(reported.keys()));
    await scanArchivedFeedFiles({ stockCsv: files().stock, priceCsv: files().price }, acc);
    const x = computeCrossCheck(reported, acc);
    expect(x.reportedKeys).toBe(4);
    expect(x.reportedAndSent).toBe(3);
    expect(x.reportedNotSent).toBe(1);
    expect(x.reportedSentWithStock).toBe(1);
    expect(x.reportedSentStockZero).toBe(1);
    expect(x.reportedSentNoStockRow).toBe(1);
    expect(x.liveProbable).toBe(1);
    expect(x.stockWithoutPrice).toBe(1);
    expect(x.blockersByCode).toEqual({ SPEC_MISSING: 1 });
    expect(x.samples.stale).toEqual(["REI_4000000000001"]);
    expect(x.samples.reportedSentWithStock[0]).toMatchObject({ providerKey: "STX_198480965312", stock: 3, price: 100.5 });
    expect(x.samples.liveProbable[0]).toMatchObject({ providerKey: "STX_198480965336", stock: 5, price: 80 });
    expect(x.bySupplier.STX).toMatchObject({ reported: 2, reportedSent: 2, reportedSentWithStock: 1, liveProbable: 1 });
    expect(x.bySupplier.REI).toMatchObject({ reported: 1, stale: 1 });
    // census: NER_2000005397011 (reported) + STX_500064981609 (not reported)
    expect(x.restrictedGtin).toMatchObject({ sent: 2, reported: 1, notReported: 1 });
    expect(x.restrictedGtin.notReportedSample).toEqual(["STX_500064981609"]);
  });
});

describe("scanDbSnapshots (SELECT-only keyset paging)", () => {
  it("feeds the same accumulator from a raw query client", async () => {
    const queries: string[] = [];
    const db = {
      async $queryRawUnsafe<T>(q: string): Promise<T> {
        queries.push(q);
        if (!/^SELECT /.test(q)) throw new Error("write attempted");
        if (q.includes("GalaxusFeedStockSnapshot")) return [{ k: "STX_198480965312", q: "3" }] as unknown as T;
        return [{ k: "STX_198480965312", p: "100.5" }] as unknown as T;
      },
    };
    const acc = new SentAccumulator(new Set(["STX_198480965312"]));
    await scanDbSnapshots(db, acc);
    expect(queries).toHaveLength(2);
    const x = computeCrossCheck(new Map([["STX_198480965312", ["SPEC_MISSING"]]]), acc);
    expect(x.reportedSentWithStock).toBe(1);
  });
});
