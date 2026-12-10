import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: { $queryRawUnsafe: async () => [] } }));

import { createCatalogPriceSource } from "./warehouseCatalogPrices";
import type { Query } from "./warehouseChannelStock/load";

const A = "4067892061461";
const B = "196149312345";

const offer = (gtin: string, price: string) => ({
  id: `00000000-0000-4000-8000-${gtin.padStart(12, "0").slice(-12)}`, gtin, supplierKey: "ner", supplierVariantId: `ner_${gtin}`, updatedAt: "2026-12-01T10:00:00.000Z", price: "100.00",
  stock: 3, manualPrice: price, manualStock: 2, manualLock: true, manualNote: null, deliveryType: null, supplierProductName: "adidas Samba OG", supplierBrand: "adidas",
  supplierSku: "S", supplierProductType: null, sizeRaw: "42", hostedImageUrl: "https://img.example/x.jpg", sourceImageUrl: "https://img.example/x.jpg",
  imageSyncStatus: null, images: null, sizeEu: "42", sizeUs: "8.5", productUrlKey: null, productName: "adidas Samba OG", productBrand: "adidas", productRetailPrice: null, partnerKeys: ["ner"],
});

function setup(rows = [offer(A, "149.00")]) {
  const read = vi.fn(async (_sql: string, params: unknown[] = []) => rows.filter((r) => (params[0] as string[]).includes(r.gtin))) as unknown as Query & ReturnType<typeof vi.fn>;
  let clock = 1_000;
  const source = createCatalogPriceSource(read, () => clock);
  return { read, source, advance: (ms: number) => (clock += ms) };
}

describe("the catalogue price source of the sale side", () => {
  it("answers by barcode key, in one read, and keeps the answer for a minute (known and unknown alike)", async () => {
    const { read, source, advance } = setup();
    expect(await source([A, `0${A}`, B])).toEqual(new Map([[A, 149]]));
    expect(read).toHaveBeenCalledTimes(1);
    // Within the minute: nothing is read again, the unknown barcode stays unknown.
    advance(30_000);
    expect(await source([A, B])).toEqual(new Map([[A, 149]]));
    expect(read).toHaveBeenCalledTimes(1);
    // After it: read again.
    advance(31_000);
    await source([A, B]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("a batch asks only for the barcodes it does not already know", async () => {
    const { read, source } = setup([offer(A, "149.00"), offer(B, "99.00")]);
    await source([A]);
    const answer = await source([A, B]);
    expect(answer).toEqual(new Map([[A, 149], [B, 99]]));
    expect(read).toHaveBeenCalledTimes(2);
    const asked = (read as any).mock.calls[1][1][0] as string[];
    expect(asked).toContain(B);
    expect(asked).not.toContain(A);
  });

  it("a failed read rejects and caches nothing: the next call tries again", async () => {
    const read = vi.fn(async () => {
      throw new Error("db down");
    }) as unknown as Query & ReturnType<typeof vi.fn>;
    const source = createCatalogPriceSource(read, () => 5);
    await expect(source([A])).rejects.toThrow("db down");
    await expect(source([A])).rejects.toThrow("db down");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("nothing asked, nothing read", async () => {
    const { read, source } = setup();
    expect((await source([])).size).toBe(0);
    expect((await source(["", "x"])).size).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });
});
