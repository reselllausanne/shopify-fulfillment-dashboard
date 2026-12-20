import { describe, expect, it } from "vitest";
import { OWN_PRICING_SCOPE, scopedUnits } from "../pricing";

describe("pricing scope (own stock priced like a depositor)", () => {
  it("covers all our own pairs under the reserved scope, with or without a table alias", () => {
    expect(scopedUnits(OWN_PRICING_SCOPE).sql).toBe(`u."ownerKind" = 'OWN'`);
    expect(scopedUnits(OWN_PRICING_SCOPE, "").sql).toBe(`"ownerKind" = 'OWN'`);
  });

  it("keeps a depositor's scope to his own pairs, the id bound as a value", () => {
    const q = scopedUnits("partner-1");
    expect(q.sql).toBe(`u."ownerPartnerId" = ? AND u."ownerKind" = 'PARTNER'`);
    expect(q.values).toEqual(["partner-1"]);
    expect(scopedUnits("partner-1", "").sql).toBe(`"ownerPartnerId" = ? AND "ownerKind" = 'PARTNER'`);
  });
});
