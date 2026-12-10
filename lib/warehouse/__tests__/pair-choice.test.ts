import { describe, expect, it } from "vitest";
import { planWarehouseChannelStock, type MirrorUnit } from "@/lib/warehouseChannelStock/plan";
import { mirrorSellablePolicy } from "@/lib/warehouseChannelStock/config";
import { bestSellablePair, comparePairs, frozenSaleTerms, pairSaleBlocker, rankSellablePairs, type PairFacts } from "../pairChoice";
import { bestSaleCandidate, orderSaleCandidates, saleReadiness, type SaleAllocationView, type SaleCandidate } from "../sales";
import { buildShippingRows, type ShippingLineInput } from "../shipping";

/**
 * « The cheapest sellable pair sells » (owner's rules, 2026-12-10). One function ranks the pairs of a barcode; the
 * channel mirror publishes the price of its first pair and the shipping side hands out the same first pair.
 */

const GTIN = "196149312345";

type Spec = Partial<PairFacts> & { unitId: string };

/** A pair as the shared choice sees it. Own by default; a depositor pair is accepted (partner active, agreement ACTIVE). */
function facts(spec: Spec): PairFacts {
  const depositor = spec.ownerKind === "PARTNER";
  return {
    gtin: GTIN,
    aliasGtins: [],
    ownerKind: "OWN",
    presence: "PRESENT",
    qcState: "PASSED",
    saleState: "STORAGE_ONLY",
    partnerActive: depositor,
    agreementActive: depositor,
    validatedPrice: null,
    receivedAt: "2026-12-01T10:00:00.000Z",
    ...spec,
  };
}
const own = (unitId: string, extra: Partial<PairFacts> = {}) => facts({ unitId, ...extra });
const depositor = (unitId: string, price: number | null, extra: Partial<PairFacts> = {}) => facts({ unitId, ownerKind: "PARTNER", validatedPrice: price, ...extra });

const ids = (pairs: PairFacts[]) => pairs.map((p) => p.unitId);

describe("which pair sells: the cheapest sellable one", () => {
  it("cheapest wins across own and depositor pairs", () => {
    const pairs = [own("own-210", { validatedPrice: 210 }), depositor("dep-180", 180), depositor("dep-195", 195), own("own-250", { validatedPrice: 250 })];
    expect(ids(rankSellablePairs(GTIN, pairs))).toEqual(["dep-180", "dep-195", "own-210", "own-250"]);
    expect(bestSellablePair(GTIN, pairs)?.unitId).toBe("dep-180");
    // …and the other way round when ours is the cheaper one.
    expect(bestSellablePair(GTIN, [own("own-150", { validatedPrice: 150 }), depositor("dep-180", 180)])?.unitId).toBe("own-150");
  });

  it("a tie goes to our own pair, then to the earliest received", () => {
    const tie = [depositor("dep-old", 180, { receivedAt: "2026-11-01T08:00:00.000Z" }), own("own-new", { validatedPrice: 180, receivedAt: "2026-12-05T08:00:00.000Z" })];
    expect(bestSellablePair(GTIN, tie)?.unitId).toBe("own-new");
  });

  it("a tie between two depositors goes to the one received first, whatever the order of the input", () => {
    const a = depositor("dep-b", 180, { receivedAt: "2026-12-02T08:00:00.000Z" });
    const b = depositor("dep-a", 180, { receivedAt: "2026-12-01T08:00:00.000Z" });
    expect(bestSellablePair(GTIN, [a, b])?.unitId).toBe("dep-a");
    expect(bestSellablePair(GTIN, [b, a])?.unitId).toBe("dep-a");
    // Same second: the id settles it, so the answer never depends on the input order.
    const x = depositor("dep-x", 180);
    const y = depositor("dep-y", 180);
    expect(bestSellablePair(GTIN, [y, x])?.unitId).toBe("dep-x");
  });

  it("two own pairs of the same price: the earliest received", () => {
    expect(bestSellablePair(GTIN, [own("late", { validatedPrice: 200, receivedAt: "2026-12-09T08:00:00.000Z" }), own("early", { validatedPrice: 200 })])?.unitId).toBe("early");
  });

  it("an own pair without a validated price takes the catalogue price when it is known", () => {
    const pairs = [depositor("dep-180", 180), own("own-catalog")];
    // Known and cheaper than the depositor: ours. Known and dearer: the depositor's. Tie: ours.
    expect(bestSellablePair(GTIN, pairs, { catalogPriceChf: 150 })?.unitId).toBe("own-catalog");
    expect(bestSellablePair(GTIN, pairs, { catalogPriceChf: 220 })?.unitId).toBe("dep-180");
    expect(bestSellablePair(GTIN, pairs, { catalogPriceChf: 180 })?.unitId).toBe("own-catalog");
    // The same, carried by the pair itself (what the sale side hands over, one barcode per pair).
    expect(bestSellablePair(GTIN, [depositor("dep-180", 180), own("own-catalog", { catalogPriceChf: 150 })])?.unitId).toBe("own-catalog");
    expect(bestSellablePair(GTIN, [depositor("dep-180", 180), own("own-catalog", { catalogPriceChf: 220 })])?.unitId).toBe("dep-180");
    // A validated price of ours always counts as its own price, whatever the catalogue says.
    expect(bestSellablePair(GTIN, [depositor("dep-180", 180), own("own-190", { validatedPrice: 190 })], { catalogPriceChf: 100 })?.unitId).toBe("dep-180");
    expect(bestSellablePair(GTIN, [depositor("dep-180", 180), own("own-190", { validatedPrice: 190, catalogPriceChf: 100 })])?.unitId).toBe("dep-180");
  });

  it("an own pair with NO known price sells after every priced pair: we do not sell blind", () => {
    const pairs = [own("own-blind", { receivedAt: "2026-11-01T08:00:00.000Z" }), depositor("dep-300", 300), own("own-210", { validatedPrice: 210 })];
    expect(ids(rankSellablePairs(GTIN, pairs))).toEqual(["own-210", "dep-300", "own-blind"]);
    // Even the dearest priced pair goes first.
    expect(bestSellablePair(GTIN, [own("own-blind"), depositor("dep-9999", 9999)])?.unitId).toBe("dep-9999");
    // A catalogue price that is not a usable number is no price.
    for (const bad of [0, -5, Number.NaN, null, undefined]) {
      expect(bestSellablePair(GTIN, [own("own-blind"), depositor("dep-300", 300)], { catalogPriceChf: bad })?.unitId).toBe("dep-300");
    }
    // Several unknown pairs among themselves: the earliest received.
    expect(ids(rankSellablePairs(GTIN, [own("late", { receivedAt: "2026-12-09T08:00:00.000Z" }), own("early")]))).toEqual(["early", "late"]);
    // It is still sellable when it is the only pair (the price file then publishes its catalogue price).
    expect(bestSellablePair(GTIN, [own("own-blind")])?.unitId).toBe("own-blind");
    expect(comparePairs(own("a"), depositor("b", 100))).toBeGreaterThan(0);
  });

  it("only looks at the pairs of this barcode, whatever its spelling or its alias", () => {
    const other = depositor("other", 100, { gtin: "4066749735470" });
    const aliased = depositor("aliased", 120, { gtin: "4066749735470", aliasGtins: ["0196149312345"] });
    expect(ids(rankSellablePairs("0196149312345", [other, aliased, depositor("plain", 180)]))).toEqual(["aliased", "plain"]);
    expect(bestSellablePair("", [depositor("plain", 180)])).toBeNull();
    expect(bestSellablePair(null, [depositor("plain", 180)])).toBeNull();
  });

  it("comparePairs is a total order: swapping the arguments flips the answer", () => {
    const a = depositor("a", 180);
    const b = own("b", { validatedPrice: 180 });
    expect(Math.sign(comparePairs(a, b))).toBe(-Math.sign(comparePairs(b, a)));
    expect(comparePairs(a, a)).toBe(0);
  });
});

describe("which pairs are sellable", () => {
  it("a depositor pair of an accepted partner sells with no per-pair authorisation, at any price", () => {
    expect(pairSaleBlocker(depositor("d", 180, { saleState: "STORAGE_ONLY" }))).toBeNull();
    expect(pairSaleBlocker(depositor("d", 180, { saleState: "SALE_AUTHORIZED" }))).toBeNull();
    expect(pairSaleBlocker(depositor("d", 1))).toBeNull();
    expect(pairSaleBlocker(depositor("d", 9999))).toBeNull();
  });

  it("an inactive partner, no active agreement or no price: not sellable", () => {
    expect(pairSaleBlocker(depositor("d", 180, { partnerActive: false }))).toBe("PARTNER_INACTIVE");
    expect(pairSaleBlocker(depositor("d", 180, { agreementActive: false }))).toBe("PARTNER_NO_AGREEMENT");
    expect(pairSaleBlocker(depositor("d", null))).toBe("PARTNER_NO_PRICE");
    expect(pairSaleBlocker(depositor("d", 0))).toBe("PARTNER_NO_PRICE");
    expect(bestSellablePair(GTIN, [depositor("a", 100, { partnerActive: false }), depositor("b", 110, { agreementActive: false }), depositor("c", null)])).toBeNull();
    // They never take the place of a sellable pair, however cheap.
    expect(bestSellablePair(GTIN, [depositor("cheap-no-agreement", 50, { agreementActive: false }), depositor("ok", 180)])?.unitId).toBe("ok");
  });

  it("a failed control (quarantine, or still pending) or a blocked pair is never sellable", () => {
    expect(pairSaleBlocker(depositor("d", 180, { qcState: "QUARANTINE", saleState: "BLOCKED" }))).toBe("QUARANTINE");
    expect(pairSaleBlocker(depositor("d", 180, { qcState: "PENDING" }))).toBe("QC_PENDING");
    expect(pairSaleBlocker(depositor("d", 180, { saleState: "BLOCKED" }))).toBe("SALE_BLOCKED");
    expect(pairSaleBlocker(own("o", { qcState: "QUARANTINE" }))).toBe("QUARANTINE");
    expect(pairSaleBlocker(own("o", { saleState: "BLOCKED" }))).toBe("SALE_BLOCKED");
    expect(pairSaleBlocker(own("o", { presence: "OUT" }))).toBe("NOT_PRESENT");
    expect(bestSellablePair(GTIN, [depositor("cheap-failed", 50, { qcState: "QUARANTINE", saleState: "BLOCKED" }), depositor("ok", 180)])?.unitId).toBe("ok");
  });

  it("an own pair stays as it was: present, controlled, not blocked; « stockage seul » does not keep it out", () => {
    expect(pairSaleBlocker(own("o"))).toBeNull();
    expect(pairSaleBlocker(own("o", { saleState: "SALE_AUTHORIZED" }))).toBeNull();
    expect(pairSaleBlocker(own("o"), { strictOwnSaleRight: true })).toBe("OWN_NO_SALE_RIGHT");
    expect(pairSaleBlocker(facts({ unitId: "u", ownerKind: "UNKNOWN" }))).toBe("OWNER_UNKNOWN");
  });

  it("the words the operator reads: a depositor pair that is not sellable is a blocker, or a warning when the sale is only recorded", () => {
    const base = { presence: "PRESENT", qcState: "PASSED", saleState: "STORAGE_ONLY", ownerKind: "PARTNER" } as const;
    const gaps = { partnerActive: true, agreementActive: false, validatedPrice: null };
    expect(saleReadiness(base, {}, gaps).blockers).toEqual(["pas d'accord de dépôt actif", "pas de prix saisi par le déposant"]);
    const recorded = saleReadiness(base, { allowStorageOnly: true }, gaps);
    expect(recorded.blockers).toEqual([]);
    expect(recorded.warnings.join(" ")).toMatch(/non vendable/);
    // An accepted depositor with a price: stored « stockage seul » is no blocker, no warning.
    expect(saleReadiness(base, {}, { partnerActive: true, agreementActive: true, validatedPrice: 180 })).toEqual({ blockers: [], warnings: [] });
    // Own pair: unchanged.
    expect(saleReadiness({ ...base, ownerKind: "OWN" }, {}).blockers).toEqual(["stockage seul"]);
    expect(saleReadiness({ ...base, ownerKind: "OWN" }, { allowStorageOnly: true })).toEqual({ blockers: [], warnings: [] });
    expect(saleReadiness({ ...base, qcState: "QUARANTINE" }, {}, { partnerActive: true, agreementActive: true, validatedPrice: 180 }).blockers).toEqual(["paire en quarantaine"]);
  });
});

// ───────────── The price published and the pair shipped are the same pair ─────────────

const POLICY = mirrorSellablePolicy({});

/** The same pair, seen by the channel mirror. */
const asMirrorUnit = (p: PairFacts): MirrorUnit => ({
  unitId: p.unitId,
  itemId: "item-a",
  itemStatus: "ACTIVE",
  gtin: p.gtin,
  aliasGtins: p.aliasGtins ?? [],
  name: "Nike Dunk Low Panda",
  brand: "Nike",
  sizeLabel: "EU 42",
  ownerKind: p.ownerKind,
  partnerKey: p.ownerKind === "PARTNER" ? "TONY" : null,
  presence: p.presence,
  qcState: p.qcState,
  saleState: p.saleState,
  condition: "NEW",
  boxCondition: "GOOD",
  siteCode: "CH01",
  reserved: false,
  validatedPrice: p.validatedPrice,
  partnerActive: p.partnerActive,
  agreementActive: p.agreementActive,
  receivedAt: typeof p.receivedAt === "string" ? p.receivedAt : null,
});

/** The catalogue prices the mirror would be given for these pairs (one barcode). */
const catalogOf = (pairs: PairFacts[]): Map<string, number> => {
  const known = pairs.map((p) => p.catalogPriceChf).find((c) => c != null);
  return known != null ? new Map([[GTIN, known]]) : new Map();
};

/** The same pair, seen by the shipping side (what listSaleCandidates hands over). */
const asCandidate = (p: PairFacts): SaleCandidate => {
  const sellable = pairSaleBlocker(p) === null;
  return {
    unitId: p.unitId,
    shortRef: p.unitId,
    labelCode: p.unitId,
    gtin: GTIN,
    itemId: "item-a",
    itemName: "Nike Dunk Low Panda",
    itemBrand: "Nike",
    itemSizeLabel: "EU 42",
    itemImageUrl: null,
    ownerKind: p.ownerKind,
    ownerName: p.ownerKind === "PARTNER" ? "Tony" : null,
    presence: p.presence,
    qcState: p.qcState,
    saleState: p.saleState,
    siteCode: "CH01",
    locationId: null,
    locationCode: `CH01-${p.unitId}`,
    locationShortCode: p.unitId,
    locationKind: "RACK",
    receivedAt: String(p.receivedAt),
    partnerActive: p.partnerActive,
    agreementActive: p.agreementActive,
    validatedPrice: p.validatedPrice,
    catalogPriceChf: p.ownerKind === "OWN" && p.validatedPrice == null ? (p.catalogPriceChf ?? null) : null,
    priceChf: p.validatedPrice ?? (p.ownerKind === "OWN" ? (p.catalogPriceChf ?? null) : null),
    priceSource: p.validatedPrice == null ? "CATALOG" : "VALIDATED",
    sellable,
    blockers: [],
    warnings: [],
  };
};

describe("the published price is the price of the pair that ships", () => {
  const scenarios: Record<string, PairFacts[]> = {
    "depositor cheaper than ours": [own("own-210", { validatedPrice: 210 }), depositor("dep-180", 180)],
    "ours cheaper": [own("own-150", { validatedPrice: 150 }), depositor("dep-180", 180), depositor("dep-170", 170)],
    "tie: ours first": [depositor("dep-180", 180, { receivedAt: "2026-11-01T08:00:00.000Z" }), own("own-180", { validatedPrice: 180 })],
    "tie between depositors": [depositor("dep-late", 180, { receivedAt: "2026-12-04T08:00:00.000Z" }), depositor("dep-early", 180, { receivedAt: "2026-12-02T08:00:00.000Z" })],
    "cheapest one is not sellable": [depositor("dep-50-no-agreement", 50, { agreementActive: false }), depositor("dep-failed", 60, { qcState: "QUARANTINE", saleState: "BLOCKED" }), depositor("dep-190", 190)],
    "own pair without any known price: the depositor's priced pair goes first": [own("own-blind"), depositor("dep-180", 180)],
    "own pair at a known catalogue price, cheaper than the depositor": [own("own-catalog", { catalogPriceChf: 150 }), depositor("dep-180", 180)],
    "own pair at a known catalogue price, dearer than the depositor": [own("own-catalog", { catalogPriceChf: 220 }), depositor("dep-180", 180)],
    "own pair at a known catalogue price, tie with the depositor": [depositor("dep-180", 180, { receivedAt: "2026-11-01T08:00:00.000Z" }), own("own-catalog", { catalogPriceChf: 180 })],
    "one own pair only": [own("own-only")],
    "one own pair only, catalogue price known": [own("own-only", { catalogPriceChf: 199 })],
  };

  for (const [name, pairs] of Object.entries(scenarios)) {
    it(name, () => {
      const plan = planWarehouseChannelStock({ units: pairs.map(asMirrorUnit), policy: POLICY, catalogPrices: catalogOf(pairs) });
      const row = plan.rows[0];
      const shipped = bestSaleCandidate(GTIN, pairs.map(asCandidate));
      expect(row).toBeDefined();
      expect(shipped).not.toBeNull();
      // The pair the mirror prices is the pair the shipping side hands out, and the price shown is its price.
      expect(row.nextUnitId).toBe(shipped!.unitId);
      // A validated price is published as it is; a catalogue price is published by the price file itself (priceChf null).
      expect(row.priceChf).toBe(shipped!.priceSource === "VALIDATED" ? shipped!.priceChf : null);
      expect(row.priceSource).toBe(shipped!.priceSource === "VALIDATED" ? "WAREHOUSE_PRICE" : "CATALOG");
      // And the shelf order of the list the board walks starts with it.
      expect(orderSaleCandidates(pairs.map(asCandidate))[0].unitId).toBe(shipped!.unitId);
    });
  }

  it("with the orders already placed taking the cheapest pairs first, the next pair to sell sets the price and is the one handed out", () => {
    const pairs = [depositor("dep-150", 150), depositor("dep-200", 200), depositor("dep-170", 170)];
    const plan = planWarehouseChannelStock({ units: pairs.map(asMirrorUnit), policy: POLICY, demand: new Map([[GTIN, 2]]) });
    const line = (ref: string, express: boolean): ShippingLineInput => ({
      channel: "A", channelLabel: "Canal A", orderRef: `#${ref}`, orderKey: ref, lineRef: `L${ref}`, productName: "Modèle", sizeLabel: "EU 42", gtin: GTIN, sku: null,
      imageUrl: null, customerName: null, countryCode: "CH", express, orderDate: "2026-12-05T10:00:00Z", labelScreen: "/scan",
      units: [{ stage: "NOT_BOUGHT", tracking: null, supplierRef: null, eta: null }],
    });
    // listSaleCandidates hands the pairs over already ordered (orderSaleCandidates); the board takes them in that order.
    const rows = buildShippingRows([line("1", true), line("2", false), line("3", false)], orderSaleCandidates(pairs.map(asCandidate)), [], Date.parse("2026-12-08T10:00:00Z"));
    // Two orders took the two cheapest pairs; the third gets the one the mirror priced.
    expect(rows.map((r) => r.pair?.unitId)).toEqual(["dep-150", "dep-170", "dep-200"]);
    expect(plan.rows[0]).toMatchObject({ held: 2, qty: 1, priceChf: 200, nextUnitId: "dep-200" });
  });
});

// ───────────── Freezing the price at reservation ─────────────

describe("the reservation freezes the price", () => {
  const row = { id: "price-1", currency: "CHF", publicPrice: "180.00", sellerNet: "150.00", fees: "30.00", agreementId: "ag-1" };

  it("writes the reserved pair's price, the validated price row and the channel's line price on the allocation", () => {
    const terms = frozenSaleTerms({
      pair: { ownerKind: "PARTNER", saleState: "STORAGE_ONLY", validatedPrice: 180, ownerPartnerId: "partner-1" },
      priceRow: row,
      linePriceChf: 199.9,
      terms: { orderDate: "2026-12-05T10:00:00Z" },
    });
    expect(terms).toMatchObject({
      orderDate: "2026-12-05T10:00:00Z",
      priceChf: 180,
      priceSource: "VALIDATED",
      priceAtAllocation: row,
      linePriceChf: 199.9,
      ownerKind: "PARTNER",
      ownerPartnerId: "partner-1",
      saleStateAtAllocation: "STORAGE_ONLY",
    });
  });

  it("an own pair without a validated price freezes « catalogue », and no line price when the caller has none", () => {
    const terms = frozenSaleTerms({ pair: { ownerKind: "OWN", saleState: "STORAGE_ONLY", validatedPrice: null }, priceRow: null });
    expect(terms).toMatchObject({ priceChf: null, priceSource: "CATALOG", priceAtAllocation: null, linePriceChf: null, ownerKind: "OWN", ownerPartnerId: null });
    // The catalogue price is frozen too once the caller knows it.
    expect(frozenSaleTerms({ pair: { ownerKind: "OWN", saleState: "STORAGE_ONLY", validatedPrice: null }, priceRow: null, catalogPriceChf: 149 })).toMatchObject({ priceChf: 149, priceSource: "CATALOG" });
  });

  it("what the caller put in the terms cannot overwrite what is frozen", () => {
    const terms = frozenSaleTerms({ pair: { ownerKind: "OWN", saleState: "STORAGE_ONLY", validatedPrice: 200 }, priceRow: null, terms: { priceChf: 1, ownerKind: "PARTNER", orderDate: "d" } });
    expect(terms).toMatchObject({ priceChf: 200, ownerKind: "OWN", orderDate: "d" });
  });

  it("a cheaper pair that appears after the reservation changes nothing: the terms depend on the reserved pair only", () => {
    const reservedPair = depositor("dep-200", 200);
    const before = frozenSaleTerms({ pair: { ownerKind: "PARTNER", saleState: "STORAGE_ONLY", validatedPrice: 200 }, priceRow: row });
    // A cheaper pair is received: it is now the best of the free pairs…
    const free = [depositor("dep-90", 90)];
    expect(bestSellablePair(GTIN, free)?.unitId).toBe("dep-90");
    // …but the pair that is reserved keeps its own price, and the board keeps it on its line (see shipping.test).
    expect(frozenSaleTerms({ pair: { ownerKind: "PARTNER", saleState: "STORAGE_ONLY", validatedPrice: reservedPair.validatedPrice }, priceRow: row })).toEqual(before);
  });

  it("the reserved pair stays with its order: a cheaper pair appearing later is offered to the next order, not swapped", () => {
    const line: ShippingLineInput = {
      channel: "A", channelLabel: "Canal A", orderRef: "#1", orderKey: "1", lineRef: "L1", productName: "Modèle", sizeLabel: "EU 42", gtin: GTIN, sku: null,
      imageUrl: null, customerName: null, countryCode: "CH", express: false, orderDate: "2026-12-05T10:00:00Z", labelScreen: "/scan",
      units: [{ stage: "IN_STOCK", tracking: null, supplierRef: null, eta: null, state: "PICKED" }],
    };
    const reserved = { id: "AL1", unitId: "dep-200", shortRef: "dep-200", channel: "A", lineRef: "L1", status: "ACTIVE", locationCode: "CH01-dep-200", locationShortCode: "dep-200", ownerKind: "PARTNER", ownerName: "Tony" } as SaleAllocationView;
    const [r] = buildShippingRows([line], [asCandidate(depositor("dep-90", 90))], [reserved], Date.parse("2026-12-08T10:00:00Z"));
    expect([r.pair?.unitId, r.pair?.allocationId]).toEqual(["dep-200", "AL1"]);
  });
});
