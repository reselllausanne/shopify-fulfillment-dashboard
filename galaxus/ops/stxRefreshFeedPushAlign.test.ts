import { beforeEach, describe, expect, it, vi } from "vitest";

const mappingFindMany = vi.fn();
const variantFindMany = vi.fn();
const variantUpdateMany = vi.fn();

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    variantMapping: { findMany: (...a: unknown[]) => mappingFindMany(...a) },
    supplierVariant: {
      findMany: (...a: unknown[]) => variantFindMany(...a),
      updateMany: (...a: unknown[]) => variantUpdateMany(...a),
    },
  },
  prismaDirect: null,
}));

import { buildProviderKey } from "@/galaxus/supplier/providerKey";
import { alignStxSupplierVariantKeysToMappings } from "@/galaxus/ops/stxRefreshFeedPush";

const G1 = "0194513902217";
const G2 = "0196151234567";
const G3 = "0197000000011";
const G4 = "0198000000028";
const pk = (gtin: string, svId: string) => buildProviderKey(gtin, svId) ?? `STX_${gtin}`;

describe("alignStxSupplierVariantKeysToMappings", () => {
  beforeEach(() => {
    mappingFindMany.mockReset();
    variantFindMany.mockReset();
    variantUpdateMany.mockReset();
    variantUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("reads the chunk once and only updates rows whose key or gtin differs", async () => {
    mappingFindMany.mockResolvedValue([
      { supplierVariantId: "stx_same", providerKey: pk(G1, "stx_same"), gtin: G1 },
      { supplierVariantId: "stx_pk", providerKey: pk(G2, "stx_pk"), gtin: G2 },
      { supplierVariantId: "stx_gtin", providerKey: pk(G3, "stx_gtin"), gtin: G3 },
      { supplierVariantId: "stx_nulls", providerKey: pk(G4, "stx_nulls"), gtin: G4 },
      { supplierVariantId: "stx_gone", providerKey: pk(G4, "stx_gone"), gtin: G4 },
    ]);
    variantFindMany.mockResolvedValue([
      { supplierVariantId: "stx_same", providerKey: pk(G1, "stx_same"), gtin: G1 },
      { supplierVariantId: "stx_pk", providerKey: "STX_OTHER", gtin: G2 },
      { supplierVariantId: "stx_gtin", providerKey: pk(G3, "stx_gtin"), gtin: "0000000000000" },
      // SQL `<>` never matches NULL: the old per-row UPDATE left such rows alone too.
      { supplierVariantId: "stx_nulls", providerKey: null, gtin: null },
    ]);

    const res = await alignStxSupplierVariantKeysToMappings([
      "stx_same",
      "stx_pk",
      "stx_gtin",
      "stx_nulls",
      "stx_gone",
    ]);

    expect(variantFindMany).toHaveBeenCalledTimes(1);
    expect(variantUpdateMany.mock.calls.map(([arg]) => arg.where.supplierVariantId)).toEqual([
      "stx_pk",
      "stx_gtin",
    ]);
    const first = variantUpdateMany.mock.calls[0][0];
    expect(first.data).toEqual({ providerKey: pk(G2, "stx_pk"), gtin: G2 });
    // The DB-side guard is kept.
    expect(first.where.OR).toEqual([
      { providerKey: { not: pk(G2, "stx_pk") } },
      { gtin: { not: G2 } },
    ]);
    expect(res).toEqual({ aligned: 2 });
  });

  it("no mappings: no SupplierVariant read, no write", async () => {
    mappingFindMany.mockResolvedValue([]);
    expect(await alignStxSupplierVariantKeysToMappings(["stx_a"])).toEqual({ aligned: 0 });
    expect(variantFindMany).not.toHaveBeenCalled();
    expect(variantUpdateMany).not.toHaveBeenCalled();
  });
});
