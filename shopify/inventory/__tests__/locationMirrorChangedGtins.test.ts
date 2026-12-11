import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn() }));
vi.mock("@/shopify/inventory/physicalInStockMetafield", () => ({
  schedulePhysicalInStockSyncForVariant: vi.fn(),
}));
vi.mock("@/galaxus/exports/feedSnapshot", () => ({ patchFeedSnapshotsForProviderKeys: vi.fn() }));

import {
  changedPhysicalGtins,
  physicalLevelKey,
  type PhysicalLevel,
} from "@/shopify/inventory/locationMirror";
import { providerKeysFromRows } from "@/galaxus/ops/physicalStockFeedPatch";

const BUSSIGNY = "gid://shopify/Location/111267971458";
const COLD = "gid://shopify/Location/111272100226";

function levels(entries: Array<[string, string, number, string | null]>): Map<string, PhysicalLevel> {
  return new Map(
    entries.map(([variant, loc, available, gtin]) => [physicalLevelKey(variant, loc), { available, gtin }])
  );
}

describe("changedPhysicalGtins", () => {
  it("flags stock entered in admin for a size the mirror had at 0", () => {
    const before = levels([["v-m", BUSSIGNY, 6, "198437224202"]]);
    const after = levels([
      ["v-m", BUSSIGNY, 6, "198437224202"],
      ["v-s", BUSSIGNY, 6, "198437224196"],
    ]);
    expect(changedPhysicalGtins(before, after)).toEqual(["198437224196"]);
  });

  it("flags sell-outs (level gone from the new snapshot)", () => {
    const before = levels([["v-xxl", BUSSIGNY, 2, "198437224233"]]);
    expect(changedPhysicalGtins(before, new Map())).toEqual(["198437224233"]);
  });

  it("flags qty changes and ignores unchanged levels", () => {
    const before = levels([
      ["a", BUSSIGNY, 3, "111"],
      ["b", BUSSIGNY, 1, "222"],
    ]);
    const after = levels([
      ["a", BUSSIGNY, 2, "111"],
      ["b", BUSSIGNY, 1, "222"],
    ]);
    expect(changedPhysicalGtins(before, after)).toEqual(["111"]);
  });

  it("dedupes a GTIN that moved at several locations and skips levels without GTIN", () => {
    const before = levels([["a", BUSSIGNY, 1, "333"]]);
    const after = levels([
      ["a", COLD, 1, "333"],
      ["n", BUSSIGNY, 4, null],
    ]);
    expect(changedPhysicalGtins(before, after)).toEqual(["333"]);
  });
});

describe("providerKeysFromRows", () => {
  it("keeps marketplace keys once and drops hand-stock keys", () => {
    expect(
      providerKeysFromRows([
        { providerKey: "STX_198437224196" },
        { providerKey: " STX_198437224196 " },
        { providerKey: "NER_198437224196" },
        { providerKey: "SHOPIFY_HAND_42" },
        { providerKey: null },
      ])
    ).toEqual(["NER_198437224196", "STX_198437224196"]);
  });
});
