import { describe, expect, it } from "vitest";
import {
  accumulateBestCandidates,
  createOrderIndependentGtinElection,
} from "@/galaxus/exports/gtinSelection";

/** Deterministic PRNG so a failure is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function uuid(rand: () => number): string {
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join("");
  return `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
}

function buildMappings(seed: number, count: number) {
  const rand = rng(seed);
  const suppliers = ["ner", "stx", "exl", "rei"];
  // Few GTINs → many contested keys; UPC-12 / EAN-13 spellings share one core.
  const gtins = Array.from({ length: 40 }, (_, i) => `4067892${String(100000 + i).slice(1)}1`);
  const spellings = [...gtins, ...gtins.slice(0, 10).map((g) => `0${g}`)];
  const prices = [50, 50, 60, 81.96];
  const stocks = [0, 0, 3, 3, 5];
  const dates = ["2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z"];
  const pick = <T,>(list: T[]) => list[Math.floor(rand() * list.length)];

  return Array.from({ length: count }, (_, n) => {
    const supplier = pick(suppliers);
    const gtin = pick(spellings);
    // Same supplier + same GTIN → same ProviderKey for two different rows (duplicate losers).
    const svId = `${supplier}_${gtin}_${n % 3}`;
    const hasImage = rand() > 0.15;
    return {
      id: uuid(rand),
      gtin,
      updatedAt: new Date(pick(dates)),
      supplierVariantId: svId,
      supplierVariant: {
        supplierVariantId: svId,
        supplierProductName: "adidas Samba OG",
        supplierBrand: "adidas",
        sourceImageUrl: hasImage ? "https://img/x.jpg" : null,
        hostedImageUrl: null,
        price: pick(prices),
        stock: pick(stocks),
        manualNote: `note-${n}`,
      },
      kickdbVariant: null,
    };
  });
}

function shuffled<T>(items: T[], seed: number): T[] {
  const rand = rng(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function pages<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const OPTIONS = {
  keyBy: "gtin" as const,
  normalizeGtinKey: true,
  requireProductName: false,
  requireImage: true,
  preferInStock: true,
  galaxusPartnerKeysLower: new Set<string>(),
};

function legacyIdDescScan(mappings: any[]) {
  const best = new Map<string, any>();
  const losers: string[] = [];
  const excluded: string[] = [];
  const idDesc = [...mappings].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  for (const page of pages(idDesc, 37)) {
    accumulateBestCandidates(page, best, {
      ...OPTIONS,
      onLoser: (c) => losers.push(`${c.providerKey}|${c.mapping.id}`),
      onExclude: (p) => excluded.push(`${p.reason}|${p.mapping.id}`),
    });
  }
  return { best, losers, excluded };
}

function heapOrderScan(mappings: any[], seed: number) {
  const losers: string[] = [];
  const excluded: string[] = [];
  const election = createOrderIndependentGtinElection({
    ...OPTIONS,
    onLoser: (c) => losers.push(`${c.providerKey}|${c.mapping.id}`),
    onExclude: (p) => excluded.push(`${p.reason}|${p.mapping.id}`),
  });
  for (const page of pages(shuffled(mappings, seed), 53)) election.add(page);
  return { best: election.finish(), losers, excluded };
}

describe("createOrderIndependentGtinElection", () => {
  it("matches the id-desc scan exactly: winners, Map order and onLoser sequence", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const mappings = buildMappings(seed, 600);
      const legacy = legacyIdDescScan(mappings);
      const heap = heapOrderScan(mappings, seed * 101);

      const entries = (best: Map<string, any>) =>
        Array.from(best.entries(), ([key, c]) => `${key}|${c.mapping.id}|${c.providerKey}|${c.sellPriceExVat}|${c.stock}`);
      expect(entries(heap.best)).toEqual(entries(legacy.best));
      expect(heap.losers).toEqual(legacy.losers);
      expect([...heap.excluded].sort()).toEqual([...legacy.excluded].sort());
      // The fixture must really exercise contested keys and full ties.
      expect(legacy.losers.length).toBeGreaterThan(100);
    }
  });

  it("full tie keeps the highest mapping id whatever the arrival order", () => {
    const [a, b] = buildMappings(9, 2);
    const base = { ...a.supplierVariant, price: 50, stock: 3, sourceImageUrl: "https://img/x.jpg" };
    const low = { ...a, id: "10000000-0000-4000-8000-000000000000", gtin: "4067892061461", supplierVariantId: "ner_a", supplierVariant: { ...base, supplierVariantId: "ner_a" } };
    const high = { ...b, id: "f0000000-0000-4000-8000-000000000000", gtin: "4067892061461", updatedAt: low.updatedAt, supplierVariantId: "ner_b", supplierVariant: { ...base, supplierVariantId: "ner_b" } };
    for (const rows of [[low, high], [high, low]]) {
      const election = createOrderIndependentGtinElection(OPTIONS);
      for (const row of rows) election.add([row]);
      const best = election.finish();
      expect(best.size).toBe(1);
      expect(Array.from(best.values())[0].mapping.id).toBe(high.id);
    }
  });
});
