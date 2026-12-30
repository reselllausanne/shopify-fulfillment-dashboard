import { describe, expect, it } from "vitest";
import {
  applyListingAliasToCandidates,
  buildGalaxusListingIdentity,
  pickGalaxusListingProviderKey,
} from "@/galaxus/exports/listingAlias";

describe("pickGalaxusListingProviderKey", () => {
  const OLD = "STX_6931571022945";
  const CURRENT = "STX_6931571025366";
  const pick = (currentProviderKey: string | null, clsProviderKeys: string[], sheets: string[]) =>
    pickGalaxusListingProviderKey({
      currentProviderKey,
      clsProviderKeys,
      masterProviderKeys: new Set(sheets),
    });

  it("uses the current key once it has its product sheet, whatever the old key has", () => {
    expect(pick(CURRENT, [OLD, CURRENT], [CURRENT])).toBe(CURRENT);
    expect(pick(CURRENT, [OLD, CURRENT], [OLD, CURRENT])).toBe(CURRENT);
    // First push after the remap: the current key has no listing row yet.
    expect(pick(CURRENT, [OLD], [CURRENT])).toBe(CURRENT);
  });

  it("keeps the old key while it is the only one with a product sheet", () => {
    expect(pick(CURRENT, [OLD, CURRENT], [OLD])).toBe(OLD);
    expect(pick(CURRENT, [OLD], [OLD])).toBe(OLD);
  });

  it("never falls back to an old key without a sheet: Galaxus emptied that record", () => {
    expect(pick(CURRENT, [OLD, CURRENT], [])).toBe(CURRENT);
    expect(pick(CURRENT, [OLD], [])).toBe(CURRENT);
  });

  it("uses a listing key when the variant has no current key", () => {
    expect(pick(null, [OLD], [])).toBe(OLD);
    expect(pick(null, [OLD, CURRENT], [CURRENT])).toBe(CURRENT);
    expect(pick(null, [], [])).toBeNull();
  });
});

describe("applyListingAliasToCandidates", () => {
  it("rewrites ProviderKey to listing alias and marks superseded current key", () => {
    const identities = new Map([
      [
        "stx_ced60fe1-9421-47ec-89bd-5bbc354199f4",
        buildGalaxusListingIdentity({
          supplierVariantId: "stx_ced60fe1-9421-47ec-89bd-5bbc354199f4",
          currentProviderKey: "STX_6931571025366",
          listingProviderKey: "STX_6931571022945",
        })!,
      ],
    ]);
    const { candidates, supersededProviderKeys } = applyListingAliasToCandidates(
      [
        {
          providerKey: "STX_6931571025366",
          variant: { supplierVariantId: "stx_ced60fe1-9421-47ec-89bd-5bbc354199f4" },
        },
      ],
      identities
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.providerKey).toBe("STX_6931571022945");
    expect(supersededProviderKeys).toEqual(["STX_6931571025366"]);
  });
});
