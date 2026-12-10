import { describe, expect, it } from "vitest";
import { loadWarehouseUnits, type Query } from "./load";

describe("loadWarehouseUnits: pairs of inactive partners are left out", () => {
  it("asks only for own pairs and pairs of ACTIVE partners (a missing partner row counts as inactive)", async () => {
    const seen: string[] = [];
    const q = (async (sql: string) => {
      seen.push(sql);
      return [];
    }) as Query;
    await loadWarehouseUnits(q);
    expect(seen).toHaveLength(1);
    const sql = seen[0].replace(/\s+/g, " ");
    expect(sql).toContain(`u."presence" = 'PRESENT'`);
    expect(sql).toContain(`AND (u."ownerKind" <> 'PARTNER' OR p."active" = true)`);
    // the partner is joined (LEFT JOIN: own pairs have none) for that filter to mean something
    expect(sql).toContain(`LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"`);
  });
});
