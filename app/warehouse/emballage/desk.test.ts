import { describe, expect, it } from "vitest";
import type { ShippingPair, ShippingRow } from "@/lib/warehouse/shipping";
import { boxPieceFor, isGtinCode, rowForTarget, sameId, sameTracking, siblingAdvice, siblingForCode, siblingsOf, tickable, tickedAtOnce, type Sibling } from "./desk";
import { orderParcelKey } from "./pack";

const pair = (unitId: string, extra: Partial<ShippingPair> = {}): ShippingPair => ({ unitId, shortRef: unitId, locationCode: "CH01-A-R01-T01-N01", locationShortCode: "A-01-01", ownerName: null, allocationId: null, imageUrl: null, walkSequence: 1, ...extra });

const row = (line: string, unit: number, extra: Partial<ShippingRow> = {}): ShippingRow => ({
  channel: "SHOPIFY",
  channelLabel: "Shopify",
  orderRef: "#1001",
  orderKey: "gid://shopify/Order/1001",
  lineRef: `gid://shopify/LineItem/${line}`,
  productName: `Modèle ${line}`,
  sizeLabel: "EU 42",
  gtin: "0195866123458",
  sku: null,
  imageUrl: null,
  customerName: null,
  countryCode: "CH",
  express: false,
  orderDate: "2026-12-05T10:00:00Z",
  labelScreen: "/scan",
  key: `SHOPIFY:gid://shopify/LineItem/${line}:${unit}`,
  unitNo: unit + 1,
  unitCount: 1,
  step: "ON_THE_WAY",
  pair: null,
  tracking: null,
  supplierRef: null,
  eta: null,
  late: false,
  ageDays: 3,
  purchasedAt: null,
  bookState: null,
  blocked: null,
  note: null,
  ...extra,
});

const NONE = new Set<string>();

describe("the /scan answer → the unit of the order book", () => {
  it("ids and codes", () => {
    expect(sameId("gid://shopify/LineItem/123", "123")).toBe(true);
    expect(sameId("abc-1", "abc-1")).toBe(true);
    expect(sameId("gid://shopify/LineItem/123", "124")).toBe(false);
    expect(sameId("line-a-1", "line-b-1")).toBe(false);
    expect(isGtinCode("0195866123458")).toBe(true);
    expect(isGtinCode("1Z999AA10123456784")).toBe(false);
    expect(sameTracking("JJD000390012345678", "0390012345678")).toBe(true);
    expect(sameTracking("123", "123")).toBe(false);
  });

  it("takes the unit whose inbound parcel is the scanned code, else the pair surely here", () => {
    const rows = [row("1", 0, { tracking: "1ZAAA111111111" }), row("1", 1, { tracking: "1ZBBB222222222" }), row("1", 2, { step: "ARRIVED" })];
    const t = { channel: "SHOPIFY" as const, orderKey: "1001", lineRef: "1" };
    const a = rowForTarget(rows, t, NONE, "1ZBBB222222222");
    expect(a.ok && a.row.key).toBe(rows[1].key);
    const b = rowForTarget(rows, t, NONE, "4006381333931");
    expect(b.ok && b.row.key).toBe(rows[2].key);
  });

  it("never takes a shelf pair by a parcel number or a barcode (exact pair)", () => {
    const rows = [row("1", 0, { step: "PICK", pair: pair("u1", { allocationId: "a1" }) })];
    expect(rowForTarget(rows, { channel: "SHOPIFY", orderKey: null, lineRef: "1" }, NONE, "1ZAAA")).toMatchObject({ ok: false, reason: "SHELF" });
  });

  it("says when the line is unknown or already packed", () => {
    const rows = [row("1", 0)];
    expect(rowForTarget(rows, { channel: "SHOPIFY", orderKey: null, lineRef: "9" }, NONE, "x")).toMatchObject({ ok: false, reason: "NOT_ON_BOARD" });
    expect(rowForTarget(rows, { channel: "SHOPIFY", orderKey: null, lineRef: "1" }, new Set([rows[0].key]), "x")).toMatchObject({ ok: false, reason: "ALL_TAKEN" });
  });
});

describe("a barcode of an article kept in a stock box (2026-12-30, #8369)", () => {
  const boxed = (line: string, unit: string, extra: Partial<ShippingRow> = {}) => row(line, 0, { gtin: "887791072221", step: "PICK", pair: pair(unit, { caseCode: "BOX-CH01-DCB7ACD7" }), ...extra });

  it("names the most urgent order served from the box, by any way the barcode is written", () => {
    const rows = [boxed("1", "p1"), boxed("2", "p2")];
    expect(boxPieceFor("0887791072221", rows, NONE, NONE)?.key).toBe(rows[0].key);
    expect(boxPieceFor("887791072221", rows, new Set([rows[0].key]), new Set(["p1"]))?.key).toBe(rows[1].key);
    expect(boxPieceFor("887791072221", rows, new Set(rows.map((r) => r.key)), NONE)).toBeNull();
  });

  it("a labelled pair is never named this way, and a pair bought for an order that arrived goes first", () => {
    expect(boxPieceFor("887791072221", [boxed("1", "p1", { pair: pair("p1") })], NONE, NONE)).toBeNull();
    expect(boxPieceFor("887791072221", [boxed("1", "p1"), row("2", 0, { gtin: "887791072221", step: "ARRIVED" })], NONE, NONE)).toBeNull();
    expect(boxPieceFor("BOX-CH01-DCB7ACD7", [boxed("1", "p1")], NONE, NONE)).toBeNull();
  });

  it("the /scan answer takes it by its barcode, not by a parcel number", () => {
    const rows = [boxed("1", "p1")];
    const t = { channel: "SHOPIFY" as const, orderKey: null, lineRef: "1" };
    expect(rowForTarget(rows, t, NONE, "887791072221")).toMatchObject({ ok: true });
    expect(rowForTarget(rows, t, NONE, "1ZAAA111111111")).toMatchObject({ ok: false, reason: "SHELF" });
  });
});

describe("the other pairs of the order", () => {
  it("a piece of a stock box has no label: it may be ticked, never by itself; a labelled shelf pair may not", () => {
    const key = orderParcelKey(row("1", 0));
    const stock = (extra: Partial<ShippingPair>, bookState: ShippingRow["bookState"] = null) => siblingsOf(key, [row("2", 0, { step: "PICK", bookState, pair: pair("p", extra) })], NONE)[0];
    expect([tickable(stock({ caseCode: "BOX-A" })), tickedAtOnce(stock({ caseCode: "BOX-A" }))]).toEqual([true, false]);
    expect([tickable(stock({ caseCode: "BOX-A" }, "PICKED")), tickable(stock({})), tickable(stock({}, "PICKED"))]).toEqual([true, false, false]);
    const arrived = siblingsOf(key, [row("3", 0, { step: "ARRIVED" })], NONE)[0];
    expect([tickable(arrived), tickedAtOnce(arrived)]).toEqual([true, true]);
  });

  const scanned = row("1", 0, { step: "ARRIVED", tracking: "1ZAAA111111111" });
  const shelf = row("2", 0, { step: "PICK", pair: pair("u2", { allocationId: "a2", locationShortCode: "B-02-03" }) });
  const sameBox = row("3", 0, { tracking: "1ZAAA111111111" });
  const coming = row("4", 0, { tracking: "1ZCCC333333333", eta: "2026-12-14T10:00:00Z", late: true });
  const toBuy = row("5", 0, { step: "TO_BUY" });
  const rows = [scanned, shelf, sameBox, coming, toBuy];
  const key = orderParcelKey(scanned);

  it("shelf pair with its location, same inbound lot, on the way with its date, not bought", () => {
    const s = siblingsOf(key, rows, new Set([scanned.key]), NONE, ["1ZAAA111111111"]);
    expect(s.map((x) => x.state)).toEqual(["SHELF", "SAME_PARCEL", "ON_THE_WAY", "TO_BUY"]);
    expect(s[0].words).toContain("B-02-03");
    expect(s[0].words).toContain("à prendre avec");
    expect(s[2].words).toContain("14.12");
    // The expected delivery comes before the parcel number: a screen that cuts the line still shows the date.
    expect(s[2].words).toBe("En route · livraison prévue 14.12 · suivi 1ZCCC333333333.");
    // No buyer words at the table: no late alert, no purchase action.
    expect(s.map((x) => x.words).join(" ")).not.toMatch(/retard|acheter|Compléter|client/i);
  });

  it("advises to wait for the pairs already here, or allows a partial parcel", () => {
    expect(siblingAdvice(siblingsOf(key, rows, new Set([scanned.key]), NONE, ["1ZAAA111111111"]))).toMatchObject({ tone: "warn" });
    expect(siblingAdvice(siblingsOf(key, [scanned, coming], new Set([scanned.key])))).toMatchObject({ tone: "ok" });
    expect(siblingAdvice(siblingsOf(key, [scanned], new Set([scanned.key])))).toBeNull();
  });

  it("a sibling in another open parcel is shown as such", () => {
    const s = siblingsOf(key, [scanned, toBuy], new Set([scanned.key]), new Set([toBuy.key]));
    expect(s[0].state).toBe("IN_PARCEL");
  });
});

describe("siblingForCode (scan inside the « quelles paires » window)", () => {
  const sib = (state: Sibling["state"], r: ShippingRow): Sibling => ({ row: r, state, here: true, words: "" });
  const arrived = sib("ARRIVED", row("2", 0, { gtin: "195866123458", tracking: "1ZAAA111111111" }));
  const shelf = sib("PICKED", row("3", 0, { gtin: "0198729269256", pair: pair("u3") }));
  const away = sib("ON_THE_WAY", row("4", 0, { gtin: "0190000000017" }));

  it("takes an arrived pair by its barcode (leading zeros aside) or by its parcel number", () => {
    expect(siblingForCode("0195866123458", [shelf, arrived])).toMatchObject({ ok: true, sibling: arrived });
    expect(siblingForCode("1ZAAA111111111", [arrived])).toMatchObject({ ok: true, sibling: arrived });
  });

  it("never takes a shelf pair by a barcode: its own label only", () => {
    expect(siblingForCode("198729269256", [shelf])).toEqual({ ok: false, message: "Paire de rayon : scanner son étiquette." });
  });

  it("the pair in hand goes in, even when the list still says « en route »; the arrived one first", () => {
    expect(siblingForCode("0190000000017", [away])).toMatchObject({ ok: true, sibling: away });
    const sameModel = sib("ARRIVED", row("5", 0, { gtin: "0190000000017", step: "ARRIVED" }));
    expect(siblingForCode("0190000000017", [away, sameModel])).toMatchObject({ ok: true, sibling: sameModel });
  });

  it("a piece of a stock box has no label: its barcode takes it, its box number does not", () => {
    const piece = sib("SHELF", row("6", 0, { gtin: "887791072221", step: "PICK", pair: pair("p1", { caseCode: "BOX-CH01-DCB7ACD7", allocationId: "a1" }) }));
    expect(siblingForCode("887791072221", [piece])).toMatchObject({ ok: true, sibling: piece });
  });

  it("says when the pair is in another parcel, or not of this order", () => {
    expect(siblingForCode("0190000000017", [sib("IN_PARCEL", away.row)])).toMatchObject({ ok: false, message: "Cette paire est déjà dans un autre colis ouvert." });
    expect(siblingForCode("4006381333931", [arrived, shelf])).toMatchObject({ ok: false, message: "Ce code n'est pas une autre paire de cette commande." });
  });
});
