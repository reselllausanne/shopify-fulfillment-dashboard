import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  cls: [] as Array<{ supplierVariantId: string; providerKey: string; createdAt: Date; status: string }>,
  sheets: new Set<string>(),
  owners: [] as Array<{ supplierVariantId: string; providerKey: string }>,
  sheetLookups: [] as string[],
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    channelListingState: {
      findMany: async ({ where }: any) =>
        db.cls.filter((r) => where.supplierVariantId.in.includes(r.supplierVariantId)),
    },
    galaxusFeedMasterSnapshot: {
      findMany: async ({ where }: any) => {
        db.sheetLookups.push(...where.providerKey.in);
        return where.providerKey.in.filter((k: string) => db.sheets.has(k)).map((providerKey: string) => ({ providerKey }));
      },
    },
    supplierVariant: {
      findMany: async ({ where }: any) => db.owners.filter((o) => where.providerKey.in.includes(o.providerKey)),
    },
  },
}));

import { loadGalaxusListingIdentities } from "@/galaxus/exports/listingAlias";

const cls = (supplierVariantId: string, providerKey: string) => ({
  supplierVariantId,
  providerKey,
  createdAt: new Date("2026-08-01"),
  status: "ACTIVE",
});
const keyOf = async (supplierVariantId: string, providerKey: string) =>
  (await loadGalaxusListingIdentities([{ supplierVariantId, providerKey }])).get(supplierVariantId)?.listingProviderKey;

describe("loadGalaxusListingIdentities", () => {
  beforeEach(() => {
    db.cls = [];
    db.sheets = new Set();
    db.owners = [];
    db.sheetLookups = [];
  });

  it("sends the price under the code of the product file (Ultra Mini Platform 39)", async () => {
    db.cls = [cls("stx_a", "STX_10084922")];
    db.sheets = new Set(["STX_195719883461"]);
    expect(await keyOf("stx_a", "STX_195719883461")).toBe("STX_195719883461");
  });

  it("keeps the old code until the current one has its sheet", async () => {
    db.cls = [cls("stx_a", "STX_193128916879")];
    db.sheets = new Set(["STX_193128916879"]);
    expect(await keyOf("stx_a", "STX_193128916862")).toBe("STX_193128916879");
  });

  it("never sells a size under a code that now belongs to another size", async () => {
    db.cls = [cls("stx_eu41", "STX_194500874930")];
    db.sheets = new Set(["STX_194500874930"]);
    db.owners = [{ supplierVariantId: "stx_eu42", providerKey: "STX_194500874930" }];
    expect(await keyOf("stx_eu41", "STX_194500874923")).toBe("STX_194500874923");
  });

  it("looks up nothing for variants without another code", async () => {
    db.cls = [cls("stx_a", "STX_1")];
    expect(await keyOf("stx_a", "STX_1")).toBe("STX_1");
    expect(db.sheetLookups).toEqual([]);
  });
});
