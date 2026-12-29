import { describe, expect, it } from "vitest";
import type { SaleAllocationView, SaleCandidate } from "../sales";
import { awayReason, buildShippingRows, matchRows, whyBlocked, type ShippingLineInput, type UnitSupply } from "../shipping";

const NOW = Date.parse("2026-12-08T10:00:00Z");

describe("why a pair in hand cannot leave", () => {
  it("names the order that has it", () => {
    const sold = { orderRef: "219344654", shippedAt: "2026-12-29T13:13:44.000Z" };
    expect(awayReason({ active: { orderRef: "219344654" }, lastSale: null }, "PRESENT")).toBe("réservée pour la commande 219344654, qui n'a plus rien à expédier");
    expect(awayReason({ active: null, lastSale: sold }, "OUT")).toMatch(/^notée partie avec la commande 219344654 le 29\.12.*14:13$/);
    expect(awayReason({ active: null, lastSale: null }, "OUT")).toBe("sortie du stock");
    // Sold once, back since: the old sale is not the reason.
    expect(awayReason({ active: null, lastSale: sold }, "PRESENT")).toBe("pas libre à la vente");
  });
});

const supply = (stage: UnitSupply["stage"], extra: Partial<UnitSupply> = {}): UnitSupply => ({ stage, tracking: null, supplierRef: null, eta: null, ...extra });

const line = (ref: string, units: UnitSupply[], extra: Partial<ShippingLineInput> = {}): ShippingLineInput => ({
  channel: "A",
  channelLabel: "Canal A",
  orderRef: `#${ref}`,
  orderKey: ref,
  lineRef: `L${ref}`,
  productName: "Modèle",
  sizeLabel: "EU 42",
  gtin: "0195866123456",
  sku: null,
  imageUrl: null,
  customerName: null,
  countryCode: "CH",
  express: false,
  orderDate: "2026-12-05T10:00:00Z",
  labelScreen: "/scan",
  units,
  ...extra,
});

const pair = (unitId: string, extra: Partial<SaleCandidate> = {}): SaleCandidate =>
  ({
    unitId,
    shortRef: unitId,
    labelCode: unitId,
    gtin: "195866123456",
    ownerKind: "OWN",
    ownerName: null,
    presence: "PRESENT",
    qcState: "PASSED",
    saleState: "STORAGE_ONLY",
    partnerActive: false,
    agreementActive: false,
    validatedPrice: null,
    priceChf: null,
    priceSource: "CATALOG",
    sellable: true,
    receivedAt: "2026-12-01T10:00:00.000Z",
    locationCode: `CH01-${unitId}`,
    locationShortCode: unitId,
    blockers: [],
    warnings: [],
    ...extra,
  }) as SaleCandidate;

describe("shipping rows — one unit, one next step", () => {
  it("promises one shelf pair to one unit only, express and oldest first", () => {
    const rows = buildShippingRows(
      [line("2", [supply("NOT_BOUGHT")], { orderDate: "2026-12-01T10:00:00Z" }), line("1", [supply("NOT_BOUGHT")], { express: true })],
      [pair("P1")],
      [],
      NOW
    );
    expect(rows.map((r) => [r.orderRef, r.step, r.pair?.unitId ?? null])).toEqual([
      ["#1", "PICK", "P1"],
      ["#2", "TO_BUY", null],
    ]);
    expect(rows[0].note).toContain("rien à acheter");
  });

  it("matches barcodes written with or without leading zeros", () => {
    expect(buildShippingRows([line("1", [supply("IN_STOCK")])], [pair("P1")], [], NOW)[0].step).toBe("PICK");
  });

  it("carries the book's state and the pair's place on the walk, for the picking list", () => {
    const [row] = buildShippingRows([line("1", [supply("IN_STOCK", { state: "PICKED" })])], [pair("P1", { locationWalkSequence: 1_020_300 })], [], NOW);
    expect([row.step, row.bookState, row.pair?.walkSequence]).toEqual(["PICK", "PICKED", 1_020_300]);
    const [plain] = buildShippingRows([line("2", [supply("NOT_BOUGHT")])], [pair("P2")], [], NOW);
    expect([plain.bookState, plain.pair?.walkSequence]).toEqual([null, null]);
  });

  it("gives the reserved pair to the unit already picked, not to the first unit of the line", () => {
    const reserved = { id: "AL1", unitId: "P2", shortRef: "P2", channel: "A", lineRef: "L1", status: "ACTIVE", locationCode: "CH01-P2", locationShortCode: "P2", ownerKind: "OWN", ownerName: null } as SaleAllocationView;
    const rows = buildShippingRows([line("1", [supply("NOT_BOUGHT", { state: "ORDERED" }), supply("IN_STOCK", { state: "PICKED" })])], [pair("P1")], [reserved], NOW);
    expect(rows.map((r) => [r.unitNo, r.bookState, r.pair?.unitId ?? null, r.pair?.allocationId ?? null])).toEqual([
      [1, "ORDERED", "P1", null],
      [2, "PICKED", "P2", "AL1"],
    ]);
  });

  it("never swaps the pair bought for an order for a shelf pair, only mentions it", () => {
    const [arrived, travelling] = buildShippingRows(
      [line("1", [supply("ARRIVED", { tracking: "1Z999" })], { express: true }), line("2", [supply("BOUGHT", { eta: "2026-12-04T00:00:00Z" })])],
      [pair("P1")],
      [],
      NOW
    );
    expect([arrived.step, arrived.pair]).toEqual(["ARRIVED", null]);
    expect([travelling.step, travelling.pair]).toEqual(["ON_THE_WAY", null]);
    expect(travelling.late).toBe(true);
    expect(travelling.note).toContain("en rayon");
  });

  it("keeps a depositor's pair that is not sellable out (no price, no agreement, partner off), and says so", () => {
    const [row] = buildShippingRows([line("1", [supply("NOT_BOUGHT")])], [pair("P1", { ownerKind: "PARTNER", ownerName: "Dépôt", sellable: false })], [], NOW);
    expect([row.step, row.pair]).toEqual(["TO_BUY", null]);
    expect(row.note).toContain("accord");
  });

  it("serves an order with the pair of an accepted depositor, stored « stockage seul » or not: no per-pair authorisation", () => {
    for (const saleState of ["STORAGE_ONLY", "SALE_AUTHORIZED"]) {
      const [sold] = buildShippingRows([line("1", [supply("NOT_BOUGHT")])], [pair("P1", { ownerKind: "PARTNER", saleState, sellable: true, validatedPrice: 180, priceChf: 180, priceSource: "VALIDATED" })], [], NOW);
      expect([sold.step, sold.pair?.unitId]).toEqual(["PICK", "P1"]);
    }
  });

  it("hands the pairs out in the order the candidates come: the first unit gets the first pair", () => {
    const rows = buildShippingRows(
      [line("1", [supply("NOT_BOUGHT")], { express: true }), line("2", [supply("NOT_BOUGHT")])],
      [pair("CHEAP", { ownerKind: "PARTNER", priceChf: 150, validatedPrice: 150 }), pair("DEAR", { priceChf: 200, validatedPrice: 200 })],
      [],
      NOW
    );
    expect(rows.map((r) => [r.orderRef, r.pair?.unitId])).toEqual([["#1", "CHEAP"], ["#2", "DEAR"]]);
  });

  it("never swaps a reserved pair for a cheaper one that shows up later", () => {
    const reserved = { id: "AL1", unitId: "DEAR", shortRef: "DEAR", channel: "A", lineRef: "L1", status: "ACTIVE", locationCode: "CH01-DEAR", locationShortCode: "DEAR", ownerKind: "OWN", ownerName: null } as SaleAllocationView;
    const [row] = buildShippingRows([line("1", [supply("IN_STOCK", { state: "PICKED" })])], [pair("CHEAP", { ownerKind: "PARTNER", priceChf: 90, validatedPrice: 90 })], [reserved], NOW);
    expect([row.pair?.unitId, row.pair?.allocationId]).toEqual(["DEAR", "AL1"]);
    // Still true when the line has not been picked yet: the reservation is the pair of that line.
    const [waiting] = buildShippingRows([line("1", [supply("NOT_BOUGHT")])], [pair("CHEAP", { ownerKind: "PARTNER", priceChf: 90, validatedPrice: 90 })], [reserved], NOW);
    expect([waiting.pair?.unitId, waiting.pair?.allocationId]).toEqual(["DEAR", "AL1"]);
  });

  it("never offers a shelf pair to a line another supplier serves", () => {
    const [row] = buildShippingRows([line("1", [supply("OTHER_SUPPLIER", { supplierName: "ABC" })])], [pair("P1")], [], NOW);
    expect([row.step, row.pair]).toEqual(["OTHER_STOCK", null]);
    expect(row.note).toBe("Fournisseur ABC. Une paire identique est en rayon.");
  });

  it("a depositor's own sale (NER_… line) takes the pair it left on our shelf, even without a sale right", () => {
    const ner = pair("N1", { ownerKind: "PARTNER", ownerPartnerKey: "NER", ownerName: "New Era", sellable: false });
    const [row] = buildShippingRows([line("1", [supply("OTHER_SUPPLIER", { supplierName: "NER" })], { sku: "NER_195866123456" })], [ner, pair("OWN1")], [], NOW);
    expect([row.step, row.pair?.unitId]).toEqual(["PICK", "N1"]);
    expect(row.note).toContain("à expédier d'ici");
    // Our own pair never serves a NER line; another depositor's pair neither.
    const [own] = buildShippingRows([line("2", [supply("OTHER_SUPPLIER", { supplierName: "NER" })], { sku: "NER_195866123456" })], [pair("OWN1"), pair("M1", { ownerKind: "PARTNER", ownerPartnerKey: "MLO" })], [], NOW);
    expect([own.step, own.pair]).toEqual(["ARRIVED", null]);
  });

  it("a NER line without a NER pair on our shelf is packed here like an arrived pair, with no supplier note", () => {
    const [row] = buildShippingRows([line("1", [supply("OTHER_SUPPLIER", { supplierName: "NER" })], { sku: "NER_5056578421445" })], [pair("OWN1")], [], NOW);
    expect([row.step, row.pair, row.note]).toEqual(["ARRIVED", null, null]);
    expect(whyBlocked({ ...row, ageDays: 40 })).toBeNull();
  });

  it("ignores a pair that cannot leave", () => {
    const [row] = buildShippingRows([line("1", [supply("SUPPLIER_CANCELLED")])], [pair("P1", { blockers: ["paire en quarantaine"] })], [], NOW);
    expect(row.step).toBe("SUPPLIER_CANCELLED");
  });

  it("puts a reserved pair on its own line, whatever the purchase says", () => {
    const allocation = { id: "AL1", unitId: "P9", shortRef: "P9", channel: "A", lineRef: "L2", status: "ACTIVE", ownerKind: "OWN", locationCode: "CH01-X", locationShortCode: "X" } as SaleAllocationView;
    const rows = buildShippingRows([line("2", [supply("BOUGHT"), supply("NOT_BOUGHT")])], [], [allocation], NOW);
    expect(rows.map((r) => [r.step, r.pair?.allocationId ?? null, r.unitNo, r.unitCount])).toEqual([
      ["PICK", "AL1", 1, 2],
      ["TO_BUY", null, 2, 2],
    ]);
  });

  it("finds a parcel, a barcode, an order and a supplier reference", () => {
    const keys = (c: string) => [c.replace(/\s/g, "").toUpperCase(), c.replace(/\D/g, "").slice(-10)].filter((k) => k.length >= 6);
    const rows = buildShippingRows(
      [
        line("1001", [supply("ARRIVED", { tracking: "5551234567", supplierRef: "03-ABC" })]),
        line("1002", [supply("NOT_BOUGHT")], { gtin: "4066749999999" }),
      ],
      [],
      [],
      NOW
    );
    expect(matchRows(rows, "JJD005551234567", keys)).toMatchObject({ kind: "PARCEL", rows: [{ orderRef: "#1001" }] });
    expect(matchRows(rows, "4066749999999", keys)).toMatchObject({ kind: "PRODUCT", rows: [{ orderRef: "#1002" }] });
    expect(matchRows(rows, "1002", keys)).toMatchObject({ kind: "ORDER", rows: [{ orderRef: "#1002" }] });
    expect(matchRows(rows, "03-abc", keys)).toMatchObject({ kind: "ORDER", rows: [{ orderRef: "#1001" }] });
    expect(matchRows(rows, "zz", keys)).toEqual({ kind: "NOTHING", rows: [] });
  });

  it("keeps the unit's own position in its line", () => {
    const rows = buildShippingRows([line("1", [supply("NOT_BOUGHT", { index: 2 })], { lineQuantity: 3 })], [], [], NOW);
    expect(rows.map((r) => [r.key, r.unitNo, r.unitCount, r.blocked])).toEqual([["A:L1:2", 3, 3, null]]);
  });
});

describe("units that need a person today", () => {
  const blocked = (patch: Partial<Parameters<typeof whyBlocked>[0]>) => whyBlocked({ step: "TO_BUY", ageDays: 3, late: false, purchasedAt: null, tracking: null, ...patch }, NOW);
  it("names why, and only for units that are not simply waiting their turn", () => {
    expect(blocked({})).toBeNull();
    expect(blocked({ ageDays: 22 })).toContain("22 jours");
    expect(blocked({ step: "PICK", ageDays: 40 })).toBeNull();
    expect(blocked({ step: "ARRIVED", ageDays: 40 })).toBeNull();
    expect(blocked({ step: "ON_THE_WAY", late: true, tracking: "1Z" })).toContain("promise");
    expect(blocked({ step: "ON_THE_WAY", ageDays: 18, purchasedAt: "2026-11-20T00:00:00Z" })).toContain("sans numéro de suivi");
    expect(blocked({ step: "ON_THE_WAY", ageDays: 5, purchasedAt: "2026-12-05T00:00:00Z" })).toBeNull();
    expect(blocked({ step: "ON_THE_WAY", ageDays: 18, purchasedAt: "2026-11-20T00:00:00Z", tracking: "1Z" })).toBeNull();
  });
});
