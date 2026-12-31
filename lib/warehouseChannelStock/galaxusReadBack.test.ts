import { describe, expect, it, vi } from "vitest";
import { judgeGalaxusLines, lineKeys, readBackGalaxus, type FeedLine, type HeldRow, type OfferRow } from "./galaxusReadBack";

const pair = (gtin: string, priceChf: number | null): HeldRow => ({ gtinKey: gtin, gtin, name: "x", sizeLabel: "38", priceChf });
const line = (providerKey: string, priceChf: number, stock = 1): FeedLine => ({ providerKey, priceChf, stock });
const offer = (providerKey: string, supplierVariantId: string, priceChf: number, stock: number): OfferRow => ({ providerKey, supplierVariantId, priceChf, stock });
const NONE = { standIns: [], orphans: [], stale: [] };

describe("what Galaxus is told, against the shelf", () => {
  it("28.12: a copy of our own pair under NER, without VAT, is found", () => {
    const r = judgeGalaxusLines([pair("57205571", 101.95)], [line("NER_57205571", 94.31)], [offer("NER_57205571", "ner:DO6485-600-37.5-37.5", 94.31, 1)]);
    expect(r).toEqual({ standIns: ["ner:DO6485-600-37.5-37.5"], orphans: [], stale: ["NER_57205571"] });
  });

  it("a line whose offer was deleted is found; its StockX twin at the shelf price is right", () => {
    const r = judgeGalaxusLines(
      [pair("194500800984", 165.5)],
      [line("NER_194500800984", 155.45, 5), line("STX_194500800984", 165.5, 5)],
      [offer("STX_194500800984", "stx_1", 167.16, 4)]
    );
    expect(r).toEqual({ ...NONE, orphans: ["NER_194500800984"] });
  });

  it("a real offer that is cheaper is right, whatever our price", () => {
    expect(judgeGalaxusLines([pair("1", 88.89)], [line("NER_1", 78)], [offer("NER_1", "ner:a", 78, 1)])).toEqual(NONE);
    expect(judgeGalaxusLines([pair("1", 166.67)], [line("STX_1", 148.28, 8)], [offer("STX_1", "stx_1", 128, 8)])).toEqual(NONE);
  });

  it("a sold-out offer that carries our pair must show our price", () => {
    const offers = [offer("NER_1", "ner:a", 92.51, 0)];
    expect(judgeGalaxusLines([pair("1", 100)], [line("NER_1", 100)], offers)).toEqual(NONE);
    expect(judgeGalaxusLines([pair("1", 100)], [line("NER_1", 92.51)], offers)).toEqual({ ...NONE, stale: ["NER_1"] });
  });

  it("another spelling of the barcode is the same line; a StockX line without offer may be a sister barcode", () => {
    expect(judgeGalaxusLines([pair("194956810957", 100)], [line("NER_0194956810957", 90)], [offer("NER_194956810957", "ner:a", 90, 3)])).toEqual(NONE);
    expect(judgeGalaxusLines([pair("4066749735470", 80)], [line("STX_4066749735470", 110)], [])).toEqual(NONE);
    expect(lineKeys([pair("57205571", 1)], ["NER"])).toEqual(["NER_57205571", "NER_000057205571", "NER_0000057205571", "NER_00000057205571"]);
  });

  it("sold-out lines, pairs without a price and barcodes we do not hold say nothing", () => {
    expect(judgeGalaxusLines([pair("1", null)], [line("NER_1", 90)], [offer("NER_1", "ner:a", 90, 0)])).toEqual(NONE);
    expect(judgeGalaxusLines([pair("1", 100)], [line("NER_1", 90, 0), line("NER_2", 90)], [])).toEqual(NONE);
  });
});

describe("the hourly pass", () => {
  const world = (lines: FeedLine[], offers: OfferRow[]) => {
    const written: Array<[string, unknown[]]> = [];
    const q = (async (sql: string) => {
      if (sql.includes('"WarehouseChannelStock" WHERE')) return [pair("57205571", 101.95), pair("9", 50)];
      if (sql.includes('FROM "Partner"')) return [{ key: "NER" }];
      if (sql.includes("GalaxusFeedStockSnapshot")) return lines;
      return offers;
    }) as never;
    return { q, exec: async (sql: string, params: unknown[] = []) => void written.push([sql.trim().split("\n")[0]!, params]), written, push: vi.fn(async () => {}), pushFile: vi.fn(async () => {}) };
  };

  it("repairs, reports, and only complains when the same line is still wrong an hour later", async () => {
    const w = world([line("NER_57205571", 94.31), line("NER_9", 40)], [offer("NER_57205571", "ner:a", 94.31, 1)]);
    const first = await readBackGalaxus(w);
    expect(first).toMatchObject({ standIns: 1, orphans: 1, stale: 1, stillWrong: [] });
    expect(w.push).toHaveBeenCalledWith(["NER_57205571"]);
    expect(w.pushFile).toHaveBeenCalledTimes(1);
    expect(w.written.map(([sql]) => sql.slice(0, 40))).toEqual([expect.stringContaining('UPDATE "SupplierVariant" SET "stock" = 0'), expect.stringContaining('UPDATE "GalaxusFeedStockSnapshot"'), expect.stringContaining("INSERT INTO")]);
    expect(w.written.at(-1)![1][0]).toBeNull();

    const second = await readBackGalaxus({ ...w, before: first.repaired });
    expect(second.stillWrong.sort()).toEqual(["NER_57205571", "NER_9"]);
    expect(String(w.written.at(-1)![1][0])).toMatch(/2 ligne\(s\) encore fausse/);
  });

  it("nothing wrong: nothing written but the report", async () => {
    const w = world([line("WHS_9", 50)], [offer("WHS_9", "whs:9", 50, 1)]);
    expect(await readBackGalaxus(w)).toMatchObject({ standIns: 0, orphans: 0, stale: 0, stillWrong: [] });
    expect(w.written).toHaveLength(1);
    expect(w.push).not.toHaveBeenCalled();
    expect(w.pushFile).not.toHaveBeenCalled();
  });
});
