import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {}, prismaDirect: {} }));

import { Prisma } from "@prisma/client";
import {
  createStringInterner,
  heapScanBlockRanges,
  kickdbColumnsFromSelect,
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
    expect(Object.keys(variant).sort()).toEqual(
      [...Object.keys(FEED_VARIANT_SELECT_GATE_NO_IMAGES), "hasImageSignal"].sort()
    );
  });

  it("decides the image signal from the row and never keeps the images JSON", () => {
    const images = [{ url: "https://img/y.jpg" }];
    const withUrl = supplierVariantFromHeapRow(heapRow("ner_2"));
    expect(withUrl.hasImageSignal).toBe(true);

    const fromImages = supplierVariantFromHeapRow(
      heapRow("ner_3", { hostedImageUrl: null, imagesLoaded: true, images: ["https://img/y.jpg"] })
    );
    expect(fromImages.hasImageSignal).toBe(true);
    expect("images" in fromImages).toBe(false);

    const noImage = supplierVariantFromHeapRow(
      heapRow("ner_4", { hostedImageUrl: null, imagesLoaded: true, images: null })
    );
    expect(noImage.hasImageSignal).toBe(false);

    // A non-absolute URL without the JSON in hand stays undecided (presence query decides).
    const undecided = supplierVariantFromHeapRow(heapRow("ner_5", { hostedImageUrl: "/local.jpg", images }));
    expect("hasImageSignal" in undecided).toBe(false);
  });

  it("shares the mapping's id string and interns repeated values", () => {
    const intern = createStringInterner();
    const sharedId = ["ner", "_6"].join("");
    const a = supplierVariantFromHeapRow(heapRow("ner_6", { supplierBrand: ["adi", "das"].join("") }), {
      supplierVariantId: sharedId,
      intern,
    });
    const b = supplierVariantFromHeapRow(heapRow("ner_7", { supplierBrand: ["ad", "idas"].join("") }), { intern });
    expect(a.supplierVariantId).toBe(sharedId);
    expect(b.supplierBrand).toBe(a.supplierBrand);
    expect(b.supplierBrand).toBe("adidas");
  });
});

describe("createStringInterner", () => {
  it("returns the first copy, and stops interning a field whose values are mostly unique", () => {
    const intern = createStringInterner({ probeEvery: 4, minHitRate: 0.5 });
    expect(intern("brand", "nike")).toBe("nike");
    expect(intern("brand", null)).toBeNull();
    expect(intern("brand", 3)).toBe(3);
    for (const value of ["a", "b", "c", "d", "e", "f"]) expect(intern("url", value)).toBe(value);
    expect(intern("url", "a")).toBe("a");
  });
});

describe("kickdbColumnsFromSelect", () => {
  it("reads the column lists off the Prisma select and refuses odd names", () => {
    expect(
      kickdbColumnsFromSelect({ sizeEu: true, sizeUs: true, product: { select: { urlKey: true, name: true } } })
    ).toEqual({ variantFields: ["sizeEu", "sizeUs"], productFields: ["urlKey", "name"], wantsProduct: true });
    expect(() => kickdbColumnsFromSelect({ 'x"; DROP': true })).toThrow(/unsupported column/);
  });
});

describe("scanFeedMappingsInHeapOrder", () => {
  it("reads every table by block range in one REPEATABLE READ transaction and joins in memory", async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const variantChunks = [[heapRow("ner_1"), heapRow("stx_2")], [heapRow("stx_3"), heapRow("stx_4")], []];
    let variantCall = 0;
    const tx = {
      $queryRaw: vi.fn(async (query: { sql: string; values: unknown[] }) => {
        if (query.sql.includes("pg_relation_size")) {
          return [{ variantBlocks: 1500, mappingBlocks: 10, kickdbVariantBlocks: 10, kickdbProductBlocks: 10 }];
        }
        statements.push({ sql: query.sql, values: query.values });
        if (query.sql.includes('"VariantMapping" vm')) {
          // stx_2 has no feed-eligible mapping; stx_4 points to a KickDB variant.
          return [
            { id: "m-ner_1", gtin: "4067892061461", updatedAt: new Date(0), supplierVariantId: "ner_1", kickdbVariantId: null },
            { id: "m-stx_3", gtin: "4067892061462", updatedAt: new Date(0), supplierVariantId: "stx_3", kickdbVariantId: "kv-1" },
            { id: "m-stx_4", gtin: "4067892061463", updatedAt: new Date(0), supplierVariantId: "stx_4", kickdbVariantId: "kv-1" },
            { id: "m-gone", gtin: "4067892061464", updatedAt: new Date(0), supplierVariantId: "stx_gone", kickdbVariantId: null },
          ];
        }
        if (query.sql.includes('"KickDBVariant" kv')) {
          return [
            { id: "kv-1", productId: "kp-1", sizeEu: "42" },
            { id: "kv-other", productId: "kp-2", sizeEu: "43" },
          ];
        }
        if (query.sql.includes('"KickDBProduct" kp')) {
          return [
            { id: "kp-1", name: "Samba OG", retailPrice: 120 },
            { id: "kp-2", name: "Unused", retailPrice: 1 },
          ];
        }
        return variantChunks[variantCall++] ?? [];
      }),
    };
    const txOptions: any[] = [];
    const client = {
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<void>, options: unknown) => {
        txOptions.push(options);
        return fn(tx);
      }),
    };
    const pages: any[][] = [];

    const stats = await scanFeedMappingsInHeapOrder({
      mappingsWhereSql: Prisma.sql`vm."status" IN (${"MATCHED"})`,
      kickdbVariantSelect: { sizeEu: true, product: { select: { name: true, retailPrice: true } } },
      onPage: (mappings) => {
        pages.push(mappings);
      },
      client,
      chunkBlocks: 640,
    });

    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(txOptions[0].isolationLevel).toBe("RepeatableRead");

    const mappingSql = statements.find((s) => s.sql.includes('"VariantMapping" vm'))!;
    expect(mappingSql.sql).toContain("vm.ctid >=");
    expect(mappingSql.sql).toContain('vm."status" IN');
    expect(mappingSql.values).toEqual(["(0,0)", "MATCHED"]);
    expect(statements.find((s) => s.sql.includes('"KickDBVariant" kv'))!.sql).toContain('kv."sizeEu"');
    expect(statements.find((s) => s.sql.includes('"KickDBProduct" kp'))!.sql).toContain('kp."retailPrice"');
    // No statement looks anything up by key: block ranges only.
    expect(statements.every((s) => /\.ctid >=/.test(s.sql) && !/ IN \(\?(,\?){3,}/.test(s.sql))).toBe(true);
    const variantRanges = statements
      .filter((s) => s.sql.includes('"SupplierVariant" sv'))
      .map((s) => s.values);
    expect(variantRanges).toEqual([["(0,0)", "(640,0)"], ["(640,0)", "(1280,0)"], ["(1280,0)"]]);

    expect(pages.map((page) => page.map((m) => m.id))).toEqual([["m-ner_1"], ["m-stx_3", "m-stx_4"]]);
    const [ner] = pages[0];
    expect(Object.keys(ner).sort()).toEqual(["gtin", "id", "kickdbVariant", "supplierVariant", "supplierVariantId", "updatedAt"]);
    expect(ner.kickdbVariant).toBeNull();
    expect(ner.supplierVariant.supplierVariantId).toBe("ner_1");
    expect(ner.supplierVariant.price).toBe("50.00");
    const [stx3, stx4] = pages[1];
    expect(stx3.kickdbVariant).toEqual({ sizeEu: "42", product: { name: "Samba OG", retailPrice: 120 } });
    // One product object for all its mappings.
    expect(stx4.kickdbVariant.product).toBe(stx3.kickdbVariant.product);
    expect(stats).toMatchObject({
      mappingsPreloaded: 4,
      kickdbVariants: 1,
      kickdbProducts: 1,
      chunks: 3,
      variantsRead: 4,
      mappings: 3,
    });
  });
});
