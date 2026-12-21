import { describe, expect, it } from "vitest";
import { mirror48hEnabled, mirrorCombineMode, mirrorSellablePolicy, warehouseGalaxusMirrorMode } from "./config";
import { demandByGtinKey, diffMirrorRows, gtinKey, planWarehouseChannelStock, unitSkipReason, type MirrorUnit, type StoredRow } from "./plan";

const POLICY = mirrorSellablePolicy({});

let n = 0;
function unit(over: Partial<MirrorUnit> = {}): MirrorUnit {
  n += 1;
  return {
    unitId: `u${n}`,
    itemId: "item-a",
    itemStatus: "ACTIVE",
    gtin: "196149312345",
    aliasGtins: [],
    name: "Nike Dunk Low Panda",
    brand: "Nike",
    sizeLabel: "EU 42",
    ownerKind: "OWN",
    partnerKey: null,
    presence: "PRESENT",
    qcState: "PASSED",
    saleState: "STORAGE_ONLY",
    condition: "NEW",
    boxCondition: "GOOD",
    siteCode: "CH01",
    reserved: false,
    validatedPrice: null,
    partnerActive: false,
    agreementActive: false,
    receivedAt: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}
/** An accepted depositor's pair: partner active, agreement ACTIVE, a price entered. Stored « stockage seul » (the reception default). */
const partner = (over: Partial<MirrorUnit> = {}) =>
  unit({ ownerKind: "PARTNER", partnerKey: "TONY", saleState: "STORAGE_ONLY", validatedPrice: 180, partnerActive: true, agreementActive: true, ...over });

describe("switch", () => {
  it("is off unless asked, and has a shadow position that is not live", () => {
    expect(warehouseGalaxusMirrorMode({})).toBe("off");
    expect(warehouseGalaxusMirrorMode({ WAREHOUSE_GALAXUS_MIRROR: "0" })).toBe("off");
    expect(warehouseGalaxusMirrorMode({ WAREHOUSE_GALAXUS_MIRROR: "anything" })).toBe("off");
    expect(warehouseGalaxusMirrorMode({ WAREHOUSE_GALAXUS_MIRROR: "shadow" })).toBe("shadow");
    expect(warehouseGalaxusMirrorMode({ WAREHOUSE_GALAXUS_MIRROR: "1", WAREHOUSE_SHIP_LIVE: "1" })).toBe("live");
    expect(warehouseGalaxusMirrorMode({ WAREHOUSE_GALAXUS_MIRROR: " Live ", WAREHOUSE_SHIP_LIVE: "true" })).toBe("live");
    // Belt and braces with the warehouse « mode à blanc »: live needs WAREHOUSE_SHIP_LIVE too, else it stays shadow.
    expect(warehouseGalaxusMirrorMode({ WAREHOUSE_GALAXUS_MIRROR: "1" })).toBe("shadow");
    expect(warehouseGalaxusMirrorMode({ WAREHOUSE_GALAXUS_MIRROR: "live", WAREHOUSE_SHIP_LIVE: "0" })).toBe("shadow");
  });

  it("defaults: the warehouse count replaces the Shopify one, on the 2-day route", () => {
    expect(mirrorCombineMode({})).toBe("replace");
    expect(mirrorCombineMode({ WAREHOUSE_GALAXUS_MIRROR_COMBINE: "add" })).toBe("add");
    expect(mirror48hEnabled({})).toBe(true);
    expect(mirror48hEnabled({ WAREHOUSE_GALAXUS_MIRROR_48H: "0" })).toBe(false);
  });
});

describe("which pair may be offered", () => {
  it("an own pair, checked, new, on site: yes, without the sale right (as on the shipping screen)", () => {
    expect(unitSkipReason(unit(), POLICY)).toBeNull();
    expect(unitSkipReason(unit({ saleState: "SALE_AUTHORIZED" }), POLICY)).toBeNull();
  });

  it("strict mode asks the sale right of an own pair too", () => {
    const strict = mirrorSellablePolicy({ WAREHOUSE_GALAXUS_MIRROR_STRICT_SALE_RIGHT: "1" });
    expect(unitSkipReason(unit(), strict)).toBe("OWN_NO_SALE_RIGHT");
    expect(unitSkipReason(unit({ saleState: "SALE_AUTHORIZED" }), strict)).toBeNull();
  });

  it("never: gone, reserved, unchecked, quarantined, blocked, used, damaged box, provisional, no barcode", () => {
    expect(unitSkipReason(unit({ presence: "OUT" }), POLICY)).toBe("NOT_PRESENT");
    expect(unitSkipReason(unit({ reserved: true }), POLICY)).toBe("RESERVED");
    expect(unitSkipReason(unit({ qcState: "PENDING" }), POLICY)).toBe("QC_PENDING");
    expect(unitSkipReason(unit({ qcState: "QUARANTINE" }), POLICY)).toBe("QUARANTINE");
    expect(unitSkipReason(unit({ saleState: "BLOCKED" }), POLICY)).toBe("SALE_BLOCKED");
    expect(unitSkipReason(unit({ condition: "USED" }), POLICY)).toBe("NOT_NEW");
    expect(unitSkipReason(unit({ condition: "UNKNOWN" }), POLICY)).toBe("NOT_NEW");
    expect(unitSkipReason(unit({ boxCondition: "MISSING" }), POLICY)).toBe("BOX");
    expect(unitSkipReason(unit({ itemStatus: "PROVISIONAL" }), POLICY)).toBe("ITEM_PROVISIONAL");
    expect(unitSkipReason(unit({ gtin: null }), POLICY)).toBe("NO_GTIN");
    expect(unitSkipReason(unit({ ownerKind: "UNKNOWN" }), POLICY)).toBe("OWNER_UNKNOWN");
  });

  it("a depositor's pair of an accepted partner is sellable with no per-pair authorisation", () => {
    expect(unitSkipReason(partner(), POLICY)).toBeNull();
    expect(unitSkipReason(partner({ saleState: "SALE_AUTHORIZED" }), POLICY)).toBeNull();
    // Any price he wants: no validation by us.
    expect(unitSkipReason(partner({ validatedPrice: 1 }), POLICY)).toBeNull();
    expect(unitSkipReason(partner({ validatedPrice: 5000 }), POLICY)).toBeNull();
  });

  it("a depositor's pair is not sellable when the partner is inactive, has no active agreement, or entered no price", () => {
    expect(unitSkipReason(partner({ partnerActive: false }), POLICY)).toBe("PARTNER_INACTIVE");
    expect(unitSkipReason(partner({ agreementActive: false }), POLICY)).toBe("PARTNER_NO_AGREEMENT");
    expect(unitSkipReason(partner({ validatedPrice: null }), POLICY)).toBe("PARTNER_NO_PRICE");
    expect(unitSkipReason(partner({ validatedPrice: 0 }), POLICY)).toBe("PARTNER_NO_PRICE");
  });

  it("a failed control or a blocked pair (the explicit exclusions) is never sellable, whoever owns it", () => {
    expect(unitSkipReason(partner({ qcState: "QUARANTINE", saleState: "BLOCKED" }), POLICY)).toBe("QUARANTINE");
    expect(unitSkipReason(partner({ qcState: "PENDING" }), POLICY)).toBe("QC_PENDING");
    expect(unitSkipReason(partner({ saleState: "BLOCKED" }), POLICY)).toBe("SALE_BLOCKED");
    expect(unitSkipReason(partner({ presence: "OUT" }), POLICY)).toBe("NOT_PRESENT");
  });

  it("a site list keeps other sites out", () => {
    const policy = mirrorSellablePolicy({ WAREHOUSE_GALAXUS_MIRROR_SITES: "ch01" });
    expect(unitSkipReason(unit(), policy)).toBeNull();
    expect(unitSkipReason(unit({ siteCode: "SHOP" }), policy)).toBe("SITE");
  });
});

describe("plan", () => {
  it("counts pairs per barcode, whatever the padding, and says who owns them", () => {
    const plan = planWarehouseChannelStock({
      units: [unit(), unit(), partner(), unit({ itemId: "item-b", gtin: "4066749735470", name: "Yeezy Slide Flax", sizeLabel: "EU 37" }), unit({ qcState: "PENDING" })],
      policy: POLICY,
    });
    expect(plan.rows.map((r) => [r.gtinKey, r.onHand, r.qty, r.ownQty, r.partnerQty])).toEqual([
      ["196149312345", 3, 3, 2, 1],
      ["4066749735470", 1, 1, 1, 0],
    ]);
    expect(plan.totals).toMatchObject({ units: 5, sellableUnits: 4, publishedUnits: 4, skippedUnits: 1, skippedByReason: { QC_PENDING: 1 } });
    expect(plan.skipped[0]).toMatchObject({ reason: "QC_PENDING", owner: "Stock propre" });
  });

  it("publishes the price of the cheapest sellable pair, own or depositor", () => {
    const cheapest = planWarehouseChannelStock({ units: [unit({ validatedPrice: 210 }), partner({ validatedPrice: 180 }), partner({ validatedPrice: 195 })], policy: POLICY });
    expect(cheapest.rows[0]).toMatchObject({ priceChf: 180, priceSource: "WAREHOUSE_PRICE", onHand: 3 });
    const ours = planWarehouseChannelStock({ units: [unit({ validatedPrice: 150 }), partner({ validatedPrice: 180 })], policy: POLICY });
    expect(ours.rows[0]).toMatchObject({ priceChf: 150, priceSource: "WAREHOUSE_PRICE" });
  });

  it("an own pair with no validated price goes out at the catalogue price; with no known price it sells after the depositors' priced pairs", () => {
    const market = planWarehouseChannelStock({ units: [unit()], policy: POLICY });
    expect(market.rows[0]).toMatchObject({ priceChf: null, priceSource: "CATALOG", onHand: 1 });
    // We do not sell blind: the depositor's priced pair is the one sold and priced.
    const mixed = planWarehouseChannelStock({ units: [partner({ unitId: "dep", validatedPrice: 180 }), unit({ unitId: "own" })], policy: POLICY });
    expect(mixed.rows[0].unitIds).toContain("own");
    expect(mixed.rows[0]).toMatchObject({ priceChf: 180, priceSource: "WAREHOUSE_PRICE", nextUnitId: "dep", onHand: 2 });
  });

  it("with the catalogue price known, the cheaper of it and the depositor's price wins", () => {
    const units = () => [partner({ validatedPrice: 180 }), unit()];
    const catalogCheaper = planWarehouseChannelStock({ units: units(), policy: POLICY, catalogPrices: new Map([["196149312345", 150]]) });
    expect(catalogCheaper.rows[0]).toMatchObject({ priceChf: null, priceSource: "CATALOG" });
    const depositorCheaper = planWarehouseChannelStock({ units: units(), policy: POLICY, catalogPrices: new Map([["196149312345", 220]]) });
    expect(depositorCheaper.rows[0]).toMatchObject({ priceChf: 180, priceSource: "WAREHOUSE_PRICE" });
  });

  it("the catalogue price is looked up under any barcode of the article, and a depositor's pair never uses it", () => {
    const aliased = unit({ unitId: "own", gtin: "196149312345", aliasGtins: ["0196149312345", "4066749735470"] });
    const dep = partner({ unitId: "dep", validatedPrice: 180 });
    // Known only under the alias key: still found.
    const byAlias = planWarehouseChannelStock({ units: [aliased, dep], policy: POLICY, catalogPrices: new Map([["4066749735470", 150]]) });
    expect(byAlias.rows[0]).toMatchObject({ nextUnitId: "own", priceChf: null, priceSource: "CATALOG" });
    // A catalogue price that cannot be used (zero, NaN) is no price.
    const zero = planWarehouseChannelStock({ units: [aliased, dep], policy: POLICY, catalogPrices: new Map([["196149312345", 0]]) });
    expect(zero.rows[0]).toMatchObject({ nextUnitId: "dep", priceChf: 180 });
    // The catalogue never lowers a validated price.
    const validated = planWarehouseChannelStock({ units: [unit({ unitId: "own-v", validatedPrice: 200 }), dep], policy: POLICY, catalogPrices: new Map([["196149312345", 100]]) });
    expect(validated.rows[0]).toMatchObject({ nextUnitId: "dep", priceChf: 180 });
  });

  it("the pairs held for orders already placed go cheapest first: the next pair to sell sets the price", () => {
    const cheap = partner({ validatedPrice: 150 });
    const dear = partner({ validatedPrice: 200 });
    const plan = planWarehouseChannelStock({ units: [dear, cheap], policy: POLICY, demand: new Map([["196149312345", 1]]) });
    expect(plan.rows[0]).toMatchObject({ onHand: 2, held: 1, qty: 1, priceChf: 200, nextUnitId: dear.unitId });
    // Every pair held: nothing to sell, the price stays that of the cheapest pair.
    const all = planWarehouseChannelStock({ units: [dear, cheap], policy: POLICY, demand: new Map([["196149312345", 5]]) });
    expect(all.rows[0]).toMatchObject({ qty: 0, priceChf: 150, nextUnitId: null });
  });

  it("an article with two barcodes is offered under ONE: the one the catalogue knows", () => {
    const two = unit({ gtin: "0196149312345", aliasGtins: ["4066749735470"] });
    const unknownPrimary = planWarehouseChannelStock({ units: [two], policy: POLICY, catalogKeys: new Set(["4066749735470"]) });
    expect(unknownPrimary.rows).toHaveLength(1);
    expect(unknownPrimary.rows[0]).toMatchObject({ gtinKey: "4066749735470", gtin: "4066749735470", qty: 1, inCatalog: true });

    const bothKnown = planWarehouseChannelStock({ units: [two], policy: POLICY, catalogKeys: new Set(["196149312345", "4066749735470"]) });
    expect(bothKnown.rows.map((r) => r.gtinKey)).toEqual(["196149312345"]);
    expect(bothKnown.rows[0].gtin).toBe("0196149312345");

    const neither = planWarehouseChannelStock({ units: [two], policy: POLICY, catalogKeys: new Set() });
    expect(neither.rows[0]).toMatchObject({ gtinKey: "196149312345", inCatalog: false });
    expect(neither.totals).toMatchObject({ rowsNotInCatalog: 1, unitsNotInCatalog: 1 });
  });

  it("holds back a pair for each open order not served yet, never more than there are", () => {
    const demand = demandByGtinKey([
      { gtin: "00196149312345", units: 2, reservedUnits: 1 },
      { gtin: "196149312345", units: 1, reservedUnits: 0 },
      { gtin: "4066749735470", units: 5, reservedUnits: 0 },
      { gtin: null, units: 3, reservedUnits: 0 },
    ]);
    expect([...demand]).toEqual([["196149312345", 2], ["4066749735470", 5]]);
    const plan = planWarehouseChannelStock({
      units: [unit(), unit(), unit(), unit({ itemId: "item-b", gtin: "4066749735470" })],
      policy: POLICY,
      demand,
    });
    expect(plan.rows.map((r) => [r.gtinKey, r.onHand, r.held, r.qty])).toEqual([
      ["196149312345", 3, 2, 1],
      ["4066749735470", 1, 1, 0],
    ]);
    expect(plan.totals).toMatchObject({ heldUnits: 3, publishedUnits: 1 });
  });

  it("an order placed under the second barcode of an article holds its pair too", () => {
    const plan = planWarehouseChannelStock({
      units: [unit({ aliasGtins: ["4066749735470"] })],
      policy: POLICY,
      demand: new Map([["4066749735470", 1]]),
    });
    expect(plan.rows[0]).toMatchObject({ gtinKey: "196149312345", onHand: 1, held: 1, qty: 0 });
  });

  it("gtinKey ignores padding and separators", () => {
    expect(gtinKey("0019614931234 5")).toBe("196149312345");
    expect(gtinKey(null)).toBe("");
  });
});

describe("what a pass must write", () => {
  const stored = (over: Partial<StoredRow> = {}): StoredRow => ({
    gtinKey: "196149312345", gtin: "196149312345", name: "Nike Dunk Low Panda", sizeLabel: "EU 42",
    onHand: 2, held: 0, qty: 2, ownQty: 2, partnerQty: 0, priceChf: null, priceSource: "CATALOG", nextOwner: "OWN", ...over,
  });
  const planned = (units: MirrorUnit[], demand?: Map<string, number>) => planWarehouseChannelStock({ units, policy: POLICY, demand }).rows;

  it("nothing when nothing moved", () => {
    expect(diffMirrorRows([stored()], planned([unit(), unit()]))).toEqual({ upserts: [], channelChanged: [], offerChanged: [] });
  });

  it("a pair sold: the quantity goes down, the price file is untouched", () => {
    const d = diffMirrorRows([stored()], planned([unit()]));
    expect(d.upserts).toHaveLength(1);
    expect(d.upserts[0]).toMatchObject({ qty: 1, onHand: 1 });
    expect(d.channelChanged).toEqual(["196149312345"]);
    expect(d.offerChanged).toEqual([]);
  });

  it("the last pair gone: the barcode stays, at zero, and both files change", () => {
    const d = diffMirrorRows([stored()], []);
    expect(d.upserts).toEqual([stored({ onHand: 0, held: 0, qty: 0, ownQty: 0, nextOwner: null })]);
    expect(d.channelChanged).toEqual(["196149312345"]);
    expect(d.offerChanged).toEqual(["196149312345"]);
    // …and the next pass has nothing more to say about it.
    expect(diffMirrorRows(d.upserts, [])).toEqual({ upserts: [], channelChanged: [], offerChanged: [] });
  });

  it("a new barcode, a price validated, a pair held for an order", () => {
    expect(diffMirrorRows([], planned([unit()]))).toMatchObject({ channelChanged: ["196149312345"], offerChanged: ["196149312345"] });
    const repriced = diffMirrorRows([stored()], planned([unit({ validatedPrice: 199 }), unit({ validatedPrice: 205 })]));
    expect(repriced).toMatchObject({ channelChanged: ["196149312345"], offerChanged: ["196149312345"] });
    const held = diffMirrorRows([stored()], planned([unit(), unit()], new Map([["196149312345", 1]])));
    expect(held.upserts[0]).toMatchObject({ onHand: 2, held: 1, qty: 1 });
    expect(held.offerChanged).toEqual([]);
  });

  it("the next pair to sell changes hands: Shopify must learn the new owner, the channels have nothing new", () => {
    // Own pair sold: the next one out is Tony's.
    const d = diffMirrorRows([stored({ onHand: 2, qty: 2, ownQty: 1, partnerQty: 1, priceChf: 180, priceSource: "PARTNER" })], planned([partner()]));
    expect(d.upserts[0]).toMatchObject({ nextOwner: "TONY", qty: 1 });
    // Every pair held for an order: nobody is next.
    const held = diffMirrorRows([stored()], planned([unit(), unit()], new Map([["196149312345", 2]])));
    expect(held.upserts[0]).toMatchObject({ qty: 0, nextOwner: null });
  });

  it("a barcode entered with every pair held changes nothing for the channel", () => {
    const d = diffMirrorRows([], planned([unit()], new Map([["196149312345", 1]])));
    expect(d.upserts).toHaveLength(1);
    expect(d.channelChanged).toEqual([]);
  });
});
