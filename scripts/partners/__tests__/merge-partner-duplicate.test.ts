import { describe, expect, it } from "vitest";
import { COLUMNS, mergedKey, parseArgs } from "../merge-partner-duplicate";

describe("merge-partner-duplicate arguments", () => {
  it("needs a lower-case --from and the same key in UPPERCASE as --to", () => {
    expect(parseArgs(["--from=xnt", "--to=XNT"])).toEqual({ from: "xnt", to: "XNT" });
    expect(() => parseArgs(["--from=xnt"])).toThrow(/Usage/);
    expect(() => parseArgs(["--from=xnt", "--to=NER"])).toThrow(/même clé/);
    expect(() => parseArgs(["--from=xnt", "--to=Xnt"])).toThrow(/MAJUSCULES/);
    expect(() => parseArgs(["--from=XNT", "--to=XNT"])).toThrow(/identiques/);
  });
  it("renames the merged row with the date, so the quick login no longer sees an inactive row under the key", () => {
    expect(mergedKey("xnt", new Date("2026-12-17T10:00:00Z"))).toBe("xnt-merged-2026-12-17");
  });
  it("lists every table that names a partner, once", () => {
    const labels = COLUMNS.map((c) => `${c.table}.${c.column}`);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels).toContain("WarehouseUnit.ownerPartnerId");
    expect(labels).toContain("PartnerLedgerEntry.partnerId");
  });
});
