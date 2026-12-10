import { describe, expect, it } from "vitest";
import type { ShippingPair, ShippingRow, ShippingScan } from "@/lib/warehouse/shipping";
import { boxParcelKey, boxRejectWords, chooseRow, isHere, orderParcelKey, parcelsOf, selectionOf, type PackEntry } from "./pack";

const pair = (unitId: string, extra: Partial<ShippingPair> = {}): ShippingPair => ({ unitId, shortRef: unitId, locationCode: "CH01-A-R01-T01-N01", locationShortCode: "A-01-01", ownerName: null, allocationId: null, imageUrl: null, walkSequence: 1, ...extra });

const row = (ref: string, extra: Partial<ShippingRow> = {}): ShippingRow => ({
  channel: "SHOPIFY",
  channelLabel: "Shopify",
  orderRef: `#${ref}`,
  orderKey: ref,
  lineRef: `L${ref}`,
  productName: `Modèle ${ref}`,
  sizeLabel: "EU 42",
  gtin: "0195866123456",
  sku: null,
  imageUrl: null,
  customerName: null,
  countryCode: "CH",
  express: false,
  orderDate: "2026-12-05T10:00:00Z",
  labelScreen: "/scan",
  key: `SHOPIFY:L${ref}:0`,
  unitNo: 1,
  unitCount: 1,
  step: "ARRIVED",
  pair: null,
  tracking: null,
  supplierRef: null,
  eta: null,
  late: false,
  ageDays: 3,
  purchasedAt: null,
  bookState: "ARRIVED",
  blocked: null,
  note: null,
  ...extra,
});

const scan = (kind: ShippingScan["kind"], rows: ShippingRow[], pairId: string | null = null, blockers: string[] = []): ShippingScan => ({
  kind,
  message: "message du serveur",
  rows,
  pair: pairId ? { unitId: pairId, shortRef: pairId, name: "Modèle", sizeLabel: "EU 42", locationCode: null, blockers } : null,
});

const picked = (ref: string, unitId: string) => row(ref, { step: "PICK", bookState: "PICKED", pair: pair(unitId, { allocationId: `al-${unitId}` }) });
const NONE = new Set<string>();

describe("packing — the unit a scan puts in a parcel", () => {
  it("a picked pair goes to the order it was picked for", () => {
    const c = chooseRow(scan("PAIR", [picked("1", "u1")], "u1"), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#1", "u1"]);
  });

  it("a pair already in an open parcel is not added twice", () => {
    const c = chooseRow(scan("PAIR", [picked("1", "u1")], "u1"), new Set(["SHOPIFY:L1:0"]));
    expect(c).toEqual({ ok: false, tone: "warn", message: "Cette paire est déjà dans un colis." });
  });

  it("a free shelf pair serves a unit nothing was bought for, never an order whose own pair is coming", () => {
    const waiting = row("2", { step: "TO_BUY", bookState: "ORDERED" });
    const coming = row("3", { step: "ON_THE_WAY", bookState: "IN_TRANSIT" });
    const c = chooseRow(scan("PAIR", [coming, waiting], "u9"), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#2", "u9"]);
    expect(chooseRow(scan("PAIR", [coming], "u9"), NONE)).toMatchObject({ ok: false, message: "Aucune commande n'attend cette paire." });
  });

  it("a pair that cannot leave is refused with its reason", () => {
    expect(chooseRow(scan("PAIR", [row("2", { step: "TO_BUY" })], "u9", ["paire en quarantaine"]), NONE)).toEqual({ ok: false, tone: "error", message: "Cette paire ne peut pas partir : paire en quarantaine." });
  });

  it("a supplier parcel goes to the unit it was bought for", () => {
    const c = chooseRow(scan("PARCEL", [row("4", { tracking: "1Z999" })]), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#4", null]);
    expect(chooseRow(scan("PARCEL", [row("4")]), new Set(["SHOPIFY:L4:0"]))).toMatchObject({ ok: false });
  });

  it("a product barcode takes the unit whose pair is surely here first", () => {
    const rows = [row("5", { step: "ON_THE_WAY", bookState: "IN_TRANSIT" }), row("6", { step: "TO_BUY", bookState: "ORDERED" }), row("7"), picked("8", "u8")];
    const order = (taken: string[]) => {
      const c = chooseRow(scan("PRODUCT", rows), new Set(taken));
      return c.ok ? c.row.orderRef : c.message;
    };
    expect(order([])).toBe("#8");
    expect(order(["SHOPIFY:L8:0"])).toBe("#7");
    expect(order(["SHOPIFY:L8:0", "SHOPIFY:L7:0"])).toBe("#5");
    expect(order(["SHOPIFY:L8:0", "SHOPIFY:L7:0", "SHOPIFY:L5:0"])).toBe("#6");
    expect(order(["SHOPIFY:L8:0", "SHOPIFY:L7:0", "SHOPIFY:L5:0", "SHOPIFY:L6:0"])).toBe("Toutes les paires de ce modèle sont déjà dans un colis.");
  });

  it("a shelf pair never leaves on a product barcode alone", () => {
    const onShelf = row("9", { step: "PICK", bookState: "ORDERED", pair: pair("u9") });
    expect(chooseRow(scan("PRODUCT", [onShelf]), NONE)).toEqual({ ok: false, tone: "warn", message: "Paire de rayon : scanner son étiquette." });
  });

  it("an order number is not a pair, and nothing found says what the server said", () => {
    expect(chooseRow(scan("ORDER", [row("1")]), NONE)).toMatchObject({ ok: false, message: "Scanner la paire." });
    expect(chooseRow(scan("NOTHING", []), NONE)).toMatchObject({ ok: false, message: "message du serveur" });
  });
});

describe("packing — parcels", () => {
  const entry = (r: ShippingRow, box: PackEntry["box"] = null, boxKey = "wohlen"): PackEntry => ({
    key: r.key,
    parcel: box ? boxParcelKey(boxKey) : orderParcelKey(r),
    parcelLabel: box ? "Wohlen" : r.orderRef,
    at: "2026-12-10T10:00:00Z",
    row: r,
    unitId: null,
    box,
  });
  const boxUnit = (lineId: string) => ({ orderDbId: `o-${lineId}`, orderId: `G-${lineId}`, lineId, unitIndex: 0, supplierPid: "STX_1", gtin: "0195866123456", deliveryNote: false, scanCode: "0195866123456" });

  it("a single pair order is whole at its first scan", () => {
    const r = row("1");
    const [p] = parcelsOf([entry(r)], [r, row("2")]);
    expect([p.kind, p.label, p.entries.length, p.expected, p.complete]).toEqual(["ORDER", "#1", 1, 1, true]);
  });

  it("an order with two pairs waits for the second, whatever its line", () => {
    const a = row("1");
    const b = row("1b", { orderKey: "1", orderRef: "#1", step: "ON_THE_WAY" });
    const [p] = parcelsOf([entry(a)], [a, b]);
    expect([p.expected, p.complete]).toEqual([2, false]);
    const [whole] = parcelsOf([entry(a), entry(b)], [a, b]);
    expect([whole.entries.length, whole.expected, whole.complete]).toEqual([2, 2, true]);
  });

  it("a carton takes pairs of many orders and never closes by itself", () => {
    const a = row("1", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l1:0", lineRef: "l1" });
    const b = row("2", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l2:0", lineRef: "l2" });
    const c = row("3", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l3:0", lineRef: "l3" });
    const parcels = parcelsOf([entry(a, boxUnit("l1")), entry(b, boxUnit("l2")), entry(c, boxUnit("l3"), "buelach")], [a, b, c]);
    expect(parcels.map((p) => [p.kind, p.key, p.entries.length, p.complete])).toEqual([
      ["BOX", "box:wohlen", 2, false],
      ["BOX", "box:buelach", 1, false],
    ]);
  });

  it("counts units per order line for the channel routes", () => {
    expect(selectionOf([{ lineRef: "L1" }, { lineRef: "L2" }, { lineRef: "L1" }])).toEqual([
      { lineId: "L1", quantity: 2 },
      { lineId: "L2", quantity: 1 },
    ]);
  });

  it("tells what is in the building", () => {
    expect(isHere(row("1"))).toBe(true);
    expect(isHere(picked("2", "u2"))).toBe(true);
    expect(isHere(row("3", { step: "ON_THE_WAY" }))).toBe(false);
    expect(isHere(row("4", { step: "PICK", bookState: "ORDERED", pair: pair("u4") }))).toBe(false);
  });

  it("puts the carton route's refusals in the operator's words", () => {
    expect(boxRejectWords("No pending warehouse pair matches this scan")).toBe("Aucune paire Galaxus entrepôt n'attend ce code.");
    expect(boxRejectWords("All matching warehouse pairs already packed / assigned in this session")).toBe("Toutes les paires de ce modèle sont déjà dans un carton.");
    expect(boxRejectWords("This AWB is already in the packing box")).toBe("Ce colis est déjà dans le carton.");
    expect(boxRejectWords("Quelque chose d'autre")).toBe("Quelque chose d'autre");
  });
});
