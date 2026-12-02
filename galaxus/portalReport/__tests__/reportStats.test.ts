import { describe, expect, it } from "vitest";
import { ReportAggregator, diffProviderKeys, supplierCodeMatrix } from "../reportStats";

const r = (providerKey: string, errorCode: string, errorTitle = errorCode, gtin: string | null = "1") => ({
  providerKey,
  gtin,
  supplierKey: providerKey.split("_")[0],
  errorTitle,
  errorCode: errorCode as never,
  actionType: "Add",
  description: `desc ${errorTitle}`,
  failureDate: null,
});

describe("ReportAggregator", () => {
  it("counts rows, distinct keys and supplier x code", () => {
    const a = new ReportAggregator();
    a.add(r("NER_1", "SPEC_MISSING"));
    a.add(r("NER_1", "IMAGE_MISSING"));
    a.add(r("STX_2", "SPEC_MISSING"));
    a.add(r("STX_3", "SPEC_MISSING", "Property value missing", null));
    const s = a.summary();
    expect(s.errorRows).toBe(4);
    expect(s.distinctProviderKeys).toBe(3);
    expect(s.keysBySupplier).toEqual({ NER: 1, STX: 2 });
    expect(s.bySupplierCode.NER).toEqual({ SPEC_MISSING: 1, IMAGE_MISSING: 1 });
    expect(s.byCode.SPEC_MISSING).toBe(3);
    expect(s.topTitles[0]).toEqual(["SPEC_MISSING", 2]);
    expect(s.titleDescriptions["Property value missing"]).toBe("desc Property value missing");
    expect(supplierCodeMatrix(s.bySupplierCode).map((m) => m.total)).toEqual([2, 2]);
  });
});

describe("diffProviderKeys", () => {
  it("splits new / resolved / persistent per supplier", () => {
    const prev = new Set(["NER_1", "NER_2", "STX_1"]);
    const cur = new Set(["NER_2", "STX_1", "STX_2", "STX_3"]);
    const d = diffProviderKeys(prev, cur, 1);
    expect(d).toMatchObject({
      previousCount: 3,
      currentCount: 4,
      newCount: 2,
      resolvedCount: 1,
      persistentCount: 2,
      newBySupplier: { STX: 2 },
      resolvedBySupplier: { NER: 1 },
    });
    expect(d.newSample).toHaveLength(1);
    expect(d.resolvedSample).toEqual(["NER_1"]);
  });

  it("handles identical and empty sets", () => {
    const s = new Set(["A_1"]);
    expect(diffProviderKeys(s, s)).toMatchObject({ newCount: 0, resolvedCount: 0, persistentCount: 1 });
    expect(diffProviderKeys(new Set(), new Set())).toMatchObject({ newCount: 0, persistentCount: 0 });
  });
});
