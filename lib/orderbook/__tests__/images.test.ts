import { beforeEach, describe, expect, it, vi } from "vitest";
import { catalogLookup, clearCatalogImageCache, firstJsonImage, gtinKeyOf, gtinSpellings, pickImage, styleKeyOf, styleSpellings, withCatalogImages } from "../images";

const db = {} as never;
const obs = (o: Partial<{ imageUrl: string | null; gtin: string | null; sku: string | null }>) => ({ imageUrl: null, gtin: null, sku: null, ...o });

describe("catalogue photos for order lines", () => {
  beforeEach(() => clearCatalogImageCache());

  it("keys barcodes without leading zeros and style codes without the size", () => {
    expect(gtinKeyOf("0194956623456")).toBe("194956623456");
    expect(gtinKeyOf("123")).toBeNull();
    expect(styleKeyOf("dz5485-612-42.5")).toBe("DZ5485-612");
  });

  it("reads the first image of a feed variant's JSON", () => {
    expect(firstJsonImage(["https://a/1.jpg"])).toBe("https://a/1.jpg");
    expect(firstJsonImage([{ src: "https://a/2.jpg" }])).toBe("https://a/2.jpg");
    expect(firstJsonImage("nope")).toBeNull();
  });

  it("keeps the channel's own photo, else barcode, else style code", () => {
    const byGtin = new Map([["194956623456", "https://kick/g.jpg"]]);
    const byStyle = new Map([["DZ5485-612", "https://kick/s.jpg"]]);
    expect(pickImage(obs({ imageUrl: "https://shop/own.jpg", gtin: "0194956623456" }), byGtin, byStyle)).toBe("https://shop/own.jpg");
    expect(pickImage(obs({ gtin: "0194956623456", sku: "DZ5485-612-42" }), byGtin, byStyle)).toBe("https://kick/g.jpg");
    expect(pickImage(obs({ gtin: "999999999999", sku: "DZ5485-612-42" }), byGtin, byStyle)).toBe("https://kick/s.jpg");
    expect(pickImage(obs({ gtin: "999999999999" }), byGtin, byStyle)).toBeNull();
  });

  it("asks the catalogue once per missing code and remembers misses", async () => {
    const lookup = vi.fn(async () => ({ byGtin: new Map<string, string | null>([["194956623456", "https://kick/g.jpg"]]), byStyle: new Map<string, string | null>() }));
    const lines = [obs({ gtin: "0194956623456" }), obs({ gtin: "0194956623456" }), obs({ gtin: "88888888" }), obs({ imageUrl: "https://own.jpg", gtin: "77777777" })];
    const out = await withCatalogImages(db, lines, lookup, 1000);
    expect(out.map((o) => o.imageUrl)).toEqual(["https://kick/g.jpg", "https://kick/g.jpg", null, "https://own.jpg"]);
    expect(lookup).toHaveBeenCalledWith(["194956623456", "88888888"], []);
    await withCatalogImages(db, lines, lookup, 2000);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("never fails: a catalogue that cannot be read leaves the lines as they came, and is retried after 2 min only", async () => {
    const lines = [obs({ gtin: "0194956623456" })];
    const broken = vi.fn(async () => {
      throw new Error("no table");
    });
    const out = await withCatalogImages(db, lines, broken, 1000);
    expect(out).toEqual(lines);
    await withCatalogImages(db, lines, broken, 1000 + 90_000);
    expect(broken).toHaveBeenCalledTimes(1);
    await withCatalogImages(db, lines, broken, 1000 + 121_000);
    expect(broken).toHaveBeenCalledTimes(2);
  });

  it("reads the whole catalogue in ONE query on plain columns (no ltrim/upper on a column)", async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const fakeDb = {
      $queryRaw: vi.fn(async (q: { sql: string; values: unknown[] }) => {
        queries.push(q);
        return [
          { kind: "g", code: "0194956623456", img: null, images: [{ src: "https://sv/1.jpg" }] },
          { kind: "s", code: "dz5485-612", img: "https://kick/s.jpg", images: null },
        ];
      }),
    } as never;
    const found = await catalogLookup(fakeDb)(["194956623456"], ["DZ5485-612"]);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).not.toMatch(/ltrim|upper\(/i);
    expect(queries[0].sql).toMatch(/UNION ALL/);
    expect(queries[0].values).toEqual(expect.arrayContaining(["194956623456", "0194956623456", "00194956623456", "DZ5485-612", "dz5485-612"]));
    expect(found.byGtin.get("194956623456")).toBe("https://sv/1.jpg");
    expect(found.byStyle.get("DZ5485-612")).toBe("https://kick/s.jpg");
  });

  it("spells codes the ways the catalogue stores them", () => {
    expect(gtinSpellings("194956623456")).toEqual(["194956623456", "0194956623456", "00194956623456"]);
    expect(gtinSpellings("88888888")).toEqual(["88888888", "000088888888", "0000088888888", "00000088888888"]);
    expect(styleSpellings("DZ5485-612")).toEqual(["DZ5485-612", "dz5485-612"]);
  });

  it("asks nothing when every line already has a photo or no code", async () => {
    const fakeDb = { $queryRaw: vi.fn() } as never;
    await catalogLookup(fakeDb)([], []);
    expect((fakeDb as { $queryRaw: ReturnType<typeof vi.fn> }).$queryRaw).not.toHaveBeenCalled();
  });
});
