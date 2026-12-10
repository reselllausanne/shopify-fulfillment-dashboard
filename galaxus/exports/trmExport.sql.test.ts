import { describe, expect, it, vi } from "vitest";

vi.mock("@/galaxus/config", () => ({
  GALAXUS_FEED_SUPPLIER_ALLOWLIST: "stx, NER ,wel",
  GALAXUS_FEED_SUPPLIER_BLOCKLIST: "the,trm",
}));

import { buildFeedMappingsWhere, buildFeedMappingsWhereSql } from "@/galaxus/exports/trmExport";

const squash = (sql: string) => sql.replace(/\s+/g, " ").trim();

describe("buildFeedMappingsWhereSql", () => {
  it("is the SQL of the Prisma filter: allowlist, blocklist, eligible statuses or trm", () => {
    const sql = buildFeedMappingsWhereSql(null, true);
    expect(squash(sql.text)).toBe(
      'vm."supplierKey" IN ($1,$2,$3) AND (NOT vm."supplierKey" IN ($4,$5)) AND ' +
        '((vm."status" IN ($6,$7,$8) AND vm."gtin" IS NOT NULL) OR vm."supplierKey" = $9)'
    );
    expect(sql.values).toEqual(["stx", "ner", "wel", "the", "trm", "MATCHED", "SUPPLIER_GTIN", "PARTNER_GTIN", "trm"]);

    // Same lists as the Prisma where for the same configuration.
    expect(buildFeedMappingsWhere(null, true)).toEqual({
      AND: [
        { AND: [{ supplierKey: { in: ["stx", "ner", "wel"] } }, { NOT: { supplierKey: { in: ["the", "trm"] } } }] },
        {
          OR: [
            { status: { in: ["MATCHED", "SUPPLIER_GTIN", "PARTNER_GTIN"] }, gtin: { not: null } },
            { supplierKey: "trm" },
          ],
        },
      ],
    });
  });

  it("narrows to one supplier and drops the trm branch without diagnostics", () => {
    const sql = buildFeedMappingsWhereSql(" WEL ", false);
    expect(squash(sql.text)).toBe(
      'vm."supplierKey" IN ($1,$2,$3) AND vm."supplierKey" IN ($4) AND (NOT vm."supplierKey" IN ($5,$6)) AND ' +
        '(vm."status" IN ($7,$8,$9) AND vm."gtin" IS NOT NULL)'
    );
    expect(sql.values).toEqual(["stx", "ner", "wel", "wel", "the", "trm", "MATCHED", "SUPPLIER_GTIN", "PARTNER_GTIN"]);
  });
});
