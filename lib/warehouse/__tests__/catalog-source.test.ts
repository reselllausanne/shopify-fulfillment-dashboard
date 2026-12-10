import { afterEach, describe, expect, it, vi } from "vitest";
import { listSaleCandidates, setCatalogPriceSource, bestSaleCandidate } from "../sales";

/**
 * The sale side prices our own pairs that have no validated price at the catalogue price, read through a source the
 * application hands in (the warehouse module reads no catalogue table itself): ONE read per batch, own unpriced pairs
 * only, and the pair that sells is the one the channel mirror ranks first.
 */

const A = "4067892061461";
const B = "196149312345";

let n = 0;
function dbRow(over: Record<string, unknown> = {}) {
  n += 1;
  return {
    unitId: `unit-${n}`, labelCode: `L${n}`, aliasGtin: A, itemId: "item-a", itemName: "Nike Dunk Low Panda", itemBrand: "Nike", itemSizeLabel: "EU 42", itemImageUrl: null,
    ownerKind: "OWN", ownerName: null, presence: "PRESENT", qcState: "PASSED", saleState: "STORAGE_ONLY", siteCode: "CH01", locationId: "loc-1", locationCode: "CH01-A1",
    locationShortCode: "A1", locationKind: "RACK", locationWalkSequence: 1, receivedAt: new Date(Date.UTC(2026, 11, 1, 10, n)), partnerActive: null, agreementActive: false,
    validatedPrice: null, ...over,
  };
}
const depositor = (price: number | null, over: Record<string, unknown> = {}) =>
  dbRow({ ownerKind: "PARTNER", ownerName: "Tony", partnerActive: true, agreementActive: true, validatedPrice: price, ...over });

const conn = (rows: Record<string, unknown>[]) => ({ $queryRaw: vi.fn(async () => rows) }) as any;

afterEach(() => setCatalogPriceSource(null));

describe("listSaleCandidates with the catalogue price source", () => {
  it("reads the catalogue ONCE, for the barcodes of our own unpriced pairs only", async () => {
    const source = vi.fn(async () => new Map([["4067892061461", 149]]));
    setCatalogPriceSource(source);
    const rows = [dbRow(), dbRow(), dbRow({ aliasGtin: B }), dbRow({ validatedPrice: 200 }), depositor(180), depositor(170, { aliasGtin: "9999999999994" })];
    await listSaleCandidates(conn(rows), [A, B, "9999999999994"]);
    expect(source).toHaveBeenCalledTimes(1);
    expect([...(source.mock.calls[0] as unknown as [string[]])[0]].sort()).toEqual([B, A].sort());
  });

  it("our pair at a catalogue price cheaper than the depositor's goes first, at that price", async () => {
    setCatalogPriceSource(async () => new Map([[A, 149]]));
    const mine = dbRow();
    const theirs = depositor(180);
    const list = await listSaleCandidates(conn([theirs, mine]), [A]);
    expect(list.map((c) => c.unitId)).toEqual([mine.unitId, theirs.unitId]);
    expect(list[0]).toMatchObject({ catalogPriceChf: 149, priceChf: 149, priceSource: "CATALOG", validatedPrice: null, sellable: true });
    expect(bestSaleCandidate(A, list)?.unitId).toBe(mine.unitId);
  });

  it("dearer than the depositor's: the depositor's pair goes first", async () => {
    setCatalogPriceSource(async () => new Map([[A, 220]]));
    const mine = dbRow();
    const theirs = depositor(180);
    const list = await listSaleCandidates(conn([mine, theirs]), [A]);
    expect(list.map((c) => c.unitId)).toEqual([theirs.unitId, mine.unitId]);
  });

  it("no known price (barcode unknown to the catalogue, or no source wired): our pair sells after the depositor's priced pair", async () => {
    const mine = dbRow();
    const theirs = depositor(180);
    setCatalogPriceSource(async () => new Map());
    const unknown = await listSaleCandidates(conn([mine, theirs]), [A]);
    expect(unknown.map((c) => c.unitId)).toEqual([theirs.unitId, mine.unitId]);
    expect(unknown[1]).toMatchObject({ catalogPriceChf: null, priceChf: null, sellable: true });

    setCatalogPriceSource(null);
    const unwired = await listSaleCandidates(conn([mine, theirs]), [A]);
    expect(unwired.map((c) => c.unitId)).toEqual([theirs.unitId, mine.unitId]);
  });

  it("a validated price of ours is never replaced by the catalogue's; a depositor's pair is never given one", async () => {
    setCatalogPriceSource(async () => new Map([[A, 100]]));
    const validated = dbRow({ validatedPrice: 190 });
    const theirs = depositor(180);
    const list = await listSaleCandidates(conn([validated, theirs]), [A]);
    expect(list.map((c) => c.unitId)).toEqual([theirs.unitId, validated.unitId]);
    expect(list.find((c) => c.unitId === validated.unitId)).toMatchObject({ catalogPriceChf: null, priceChf: 190, priceSource: "VALIDATED" });
  });

  it("asks for nothing when no own pair lacks a validated price", async () => {
    const source = vi.fn(async () => new Map<string, number>());
    setCatalogPriceSource(source);
    await listSaleCandidates(conn([depositor(180), dbRow({ validatedPrice: 200 })]), [A]);
    expect(source).not.toHaveBeenCalled();
  });

  it("a source that fails: a screen still shows the pairs (price unknown), the reservation gesture refuses (strict)", async () => {
    setCatalogPriceSource(async () => {
      throw new Error("catalogue down");
    });
    const mine = dbRow();
    const theirs = depositor(180);
    const soft = await listSaleCandidates(conn([mine, theirs]), [A]);
    expect(soft.map((c) => c.unitId)).toEqual([theirs.unitId, mine.unitId]);
    await expect(listSaleCandidates(conn([mine, theirs]), [A], { strictCatalog: true })).rejects.toMatchObject({ code: "UNIT_STATE_CONFLICT" });
  });

  it("a source that fails with only our own pairs: the reservation still goes through, earliest received first", async () => {
    setCatalogPriceSource(async () => {
      throw new Error("catalogue down");
    });
    const first = dbRow();
    const second = dbRow();
    const list = await listSaleCandidates(conn([second, first]), [A], { strictCatalog: true });
    expect(list.map((c) => c.unitId)).toEqual([first.unitId, second.unitId]);
    expect(list[0]).toMatchObject({ priceChf: null, sellable: true });
  });

  it("the order is the same whatever the order the database answers in", async () => {
    setCatalogPriceSource(async () => new Map([[A, 150]]));
    const rows = [dbRow(), depositor(160), depositor(140), dbRow({ validatedPrice: 155 })];
    const forward = (await listSaleCandidates(conn(rows), [A])).map((c) => c.unitId);
    const backward = (await listSaleCandidates(conn([...rows].reverse()), [A])).map((c) => c.unitId);
    expect(backward).toEqual(forward);
  });
});
