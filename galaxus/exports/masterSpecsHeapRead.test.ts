import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: { $executeRawUnsafe: vi.fn(async () => 0) }, prismaDirect: {} }));

import { accumulateSlimGtinWinners, createSlimGtinElection, type SlimGtinWinner } from "@/galaxus/exports/gtinSelection";
import { MasterSpecsDiffWriter, masterRowHash, specsRowHash } from "@/galaxus/exports/masterSpecsDiffApply";
import { readWinnersInHeapOrder } from "@/galaxus/exports/masterSpecsHeapRead";
import { prisma } from "@/app/lib/prisma";

const winner = (n: number, extra: Partial<SlimGtinWinner> = {}): SlimGtinWinner => ({
  mappingId: `m${n}`,
  providerKey: `NER_${n}`,
  gtin: `${n}`,
  sellPriceExVat: 10,
  stock: 1,
  updatedAtMs: 0,
  supplierVariantId: `ner_${n}`,
  productId: null,
  ...extra,
});

/** Answers the size question, then the KickDB ranges, then the SupplierVariant ranges. */
function fakeClient(variants: any[], products: any[] = []) {
  const seen: string[] = [];
  return {
    seen,
    $queryRaw: async (sql: any) => {
      const text = String(sql.sql ?? sql.text ?? "");
      if (text.includes("pg_relation_size")) return [{ n: 1 }];
      seen.push(text.includes("KickDBProduct") ? "products" : "variants");
      return text.includes("KickDBProduct") ? products : variants;
    },
  };
}

describe("readWinnersInHeapOrder", () => {
  it("hands every elected article over once, with its product, and loads by id what the reading missed", async () => {
    const client = fakeClient(
      [{ supplierVariantId: "ner_1" }, { supplierVariantId: "ner_9" }, { supplierVariantId: "stx_2" }, { supplierVariantId: "ner_1" }, { supplierVariantId: "stx_4" }],
      [{ id: "p2", name: "Dunk", rawJson: null }]
    );
    const chunks: any[][] = [];
    const byId = vi.fn(async (ids: string[]) => ids.map((id) => ({ id })));
    const result = await readWinnersInHeapOrder({
      winners: [
        winner(1),
        winner(2, { supplierVariantId: "stx_2", productId: "p2" }),
        winner(3), // moved to another block during the reading
        winner(4, { supplierVariantId: "stx_4", productId: "created-since" }),
      ],
      chunkSize: 2,
      onChunk: async (mappings) => void chunks.push([...mappings]),
      client,
      loadByIds: byId,
    });
    expect(chunks.flat().map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(chunks[0]![1].kickdbVariant.product.name).toBe("Dunk");
    expect(byId).toHaveBeenCalledWith(["m3", "m4"]);
    expect(result).toEqual({ read: 2, loadedById: 2, products: 1 });
  });
});

describe("createSlimGtinElection", () => {
  const mapping = (id: string, key: string, price: number, updatedAt = "2026-12-01") => ({
    id,
    gtin: "4066766266894",
    supplierVariantId: `${key}_4066766266894`,
    updatedAt: new Date(updatedAt),
    supplierVariant: { supplierVariantId: `${key}_4066766266894`, price, stock: 3, hasImageSignal: true, updatedAt: new Date(updatedAt) },
    kickdbVariant: null,
  });
  it("elects the same row as the scan by descending id, whatever the order", () => {
    const rows = [mapping("c", "ner", 50), mapping("b", "ner", 50), mapping("a", "ner", 40), mapping("d", "ner", 40)];
    const options = { requireProductName: false, requireImage: true };
    const byId = accumulateSlimGtinWinners([...rows].sort((x, y) => (x.id < y.id ? 1 : -1)), new Map(), options);
    for (const order of [rows, [...rows].reverse(), [rows[2]!, rows[3]!, rows[0]!, rows[1]!]]) {
      const election = createSlimGtinElection(options);
      election.add(order);
      expect(election.finish().get("4066766266894")?.mappingId).toBe(byId.get("4066766266894")?.mappingId);
    }
  });
});

describe("MasterSpecsDiffWriter with the stored rows in memory", () => {
  it("sends only what changed", async () => {
    const headers = ["ProviderKey", "ProductTitle_de"];
    const master = (k: string, title: string) => ({ providerKey: k, gtin: "1", supplierKey: "NER", rowJson: { ProviderKey: k, ProductTitle_de: title } });
    const spec = (k: string, key: string, value: string) => ({ providerKey: k, specificationKey: key, rowJson: { ProviderKey: k, SpecificationKey: key, SpecificationValue: value } });
    const stored = {
      master: [{ k: "NER_1", h: masterRowHash(master("NER_1", "Same"), headers) }, { k: "NER_2", h: 5 }],
      specs: [
        { k: "NER_1", h: specsRowHash(spec("NER_1", "Brand", "Nike")) },
        { k: "NER_1", h: specsRowHash(spec("NER_1", "Clothing size", "M")) }, // rows of one product on two ranges
        { k: "NER_2", h: specsRowHash(spec("NER_2", "Brand", "Nike")) },
      ],
    };
    const client = {
      $queryRawUnsafe: async () => [{ master: 1, specs: 1 }],
      $queryRaw: async (sql: any) => (String(sql.sql ?? sql.text).includes("MasterSnapshot") ? stored.master : stored.specs),
    };
    const writer = new MasterSpecsDiffWriter();
    await writer.loadStoredHashes(headers, client);
    const execute = vi.mocked((prisma as any).$executeRawUnsafe);
    execute.mockClear();
    expect(await writer.upsertMaster([master("NER_1", "Same"), master("NER_2", "New"), master("NER_3", "Added")])).toBe(3);
    expect(execute.mock.calls[0]![1]).toEqual(["NER_2", "NER_3"]);
    execute.mockClear();
    expect(
      await writer.upsertSpecs([spec("NER_1", "Clothing size", "M"), spec("NER_1", "Brand", "Nike"), spec("NER_2", "Brand", "Adidas")])
    ).toBe(3);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![1]).toEqual(["NER_2"]);
    expect(writer.seenSpecs.size).toBe(3);
  });
});
