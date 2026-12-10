import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {}, prismaDirect: {} }));

import {
  heapScanBlockRanges,
  scanFeedMappingsInHeapOrder,
  supplierVariantFromHeapRow,
} from "@/galaxus/exports/feedHeapScan";
import { FEED_VARIANT_SELECT_GATE_NO_IMAGES } from "@/galaxus/exports/variantImagePresence";

function heapRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    supplierVariantId: id,
    price: "50.00",
    stock: 3,
    manualPrice: null,
    manualStock: null,
    manualLock: false,
    manualNote: null,
    leadTimeDays: null,
    deliveryType: null,
    suggestedRetailPriceInclVat: null,
    supplierProductName: "adidas Samba OG",
    supplierBrand: "adidas",
    supplierSku: "B75806",
    supplierProductType: null,
    sizeRaw: "42",
    hostedImageUrl: "https://img/x.jpg",
    sourceImageUrl: null,
    imageSyncStatus: null,
    imagesLoaded: false,
    images: null,
    ...extra,
  };
}

describe("heapScanBlockRanges", () => {
  it("covers every block once and leaves the last range open-ended", () => {
    expect(heapScanBlockRanges(1500, 640)).toEqual([
      { from: 0, to: 640 },
      { from: 640, to: 1280 },
      { from: 1280, to: null },
    ]);
    expect(heapScanBlockRanges(640, 640)).toEqual([{ from: 0, to: null }]);
    expect(heapScanBlockRanges(0, 640)).toEqual([{ from: 0, to: null }]);
  });
});

describe("supplierVariantFromHeapRow", () => {
  it("exposes exactly the keys of the Prisma gate select", () => {
    const variant = supplierVariantFromHeapRow(heapRow("ner_1"));
    expect(Object.keys(variant).sort()).toEqual(Object.keys(FEED_VARIANT_SELECT_GATE_NO_IMAGES).sort());
  });

  it("attaches images only for rows without any image URL", () => {
    const images = [{ url: "https://img/y.jpg" }];
    const noUrl = supplierVariantFromHeapRow(
      heapRow("ner_2", { hostedImageUrl: null, imagesLoaded: true, images })
    );
    expect(noUrl.images).toEqual(images);
    expect("images" in supplierVariantFromHeapRow(heapRow("ner_3", { images }))).toBe(false);
  });
});

describe("scanFeedMappingsInHeapOrder", () => {
  it("reads each block range once in one REPEATABLE READ transaction and stitches variants onto mappings", async () => {
    const rangeSql: string[] = [];
    const rangeValues: unknown[][] = [];
    const findManyArgs: any[] = [];
    const chunks = [[heapRow("ner_1"), heapRow("stx_2")], [heapRow("stx_3")], []];
    let rangeCall = 0;
    const tx = {
      $queryRaw: vi.fn(async (query: { sql: string; values: unknown[] }) => {
        if (query.sql.includes("pg_relation_size")) return [{ blocks: 1500 }];
        rangeSql.push(query.sql);
        rangeValues.push(query.values);
        return chunks[rangeCall++] ?? [];
      }),
      variantMapping: {
        findMany: vi.fn(async (args: any) => {
          findManyArgs.push(args);
          const ids: string[] = args.where.AND[1].supplierVariantId.in;
          // stx_2 has no feed-eligible mapping.
          return ids
            .filter((id) => id !== "stx_2")
            .map((id) => ({ id: `m-${id}`, gtin: "4067892061461", updatedAt: new Date(0), supplierVariantId: id, kickdbVariant: null }));
        }),
      },
    };
    const txOptions: any[] = [];
    const client = {
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<void>, options: unknown) => {
        txOptions.push(options);
        return fn(tx);
      }),
    };
    const mappingsWhere = { status: { in: ["MATCHED"] } };
    const seen: any[] = [];

    const stats = await scanFeedMappingsInHeapOrder({
      mappingsWhere,
      kickdbVariantSelect: { product: { select: { name: true } } },
      onPage: (mappings) => {
        seen.push(...mappings);
      },
      client,
      chunkBlocks: 640,
    });

    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(txOptions[0].isolationLevel).toBe("RepeatableRead");
    expect(rangeValues).toEqual([["(0,0)", "(640,0)"], ["(640,0)", "(1280,0)"], ["(1280,0)"]]);
    expect(rangeSql[0]).toContain("sv.ctid >=");
    expect(rangeSql[2]).not.toContain("sv.ctid <");
    // The caller's where is applied untouched, AND-ed with the ids of the chunk.
    expect(findManyArgs[0].where.AND[0]).toBe(mappingsWhere);
    expect(findManyArgs[0].select.kickdbVariant).toEqual({ select: { product: { select: { name: true } } } });
    expect(seen.map((m) => m.id)).toEqual(["m-ner_1", "m-stx_3"]);
    expect(seen[0].supplierVariant.supplierVariantId).toBe("ner_1");
    expect(seen[0].supplierVariant.price).toBe("50.00");
    expect(stats).toMatchObject({ chunks: 3, variantsRead: 3, mappings: 2 });
  });
});
