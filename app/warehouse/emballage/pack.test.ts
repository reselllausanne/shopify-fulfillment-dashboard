import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PACKING_SESSION_STORAGE_KEY } from "@/lib/packing/types";
import { buildShippingRows, type ShippingPair, type ShippingRow, type ShippingScan } from "@/lib/warehouse/shipping";
import {
  SCAN_SESSION_KEY,
  addToSession,
  boxEntriesOf,
  boxParcelKey,
  boxRejectWords,
  chooseRow,
  isHere,
  openParcelOf,
  orderParcelKey,
  ORDER_STORAGE_KEY,
  orderEntriesOf,
  orderLane,
  parcelsOf,
  readScanSession,
  routeLineTakesPair,
  selectionOf,
  sessionParcelKey,
  sessionPayload,
  sessionUnitKey,
  shelfPairNeedsLabel,
  withPackedPairs,
  wrongPairMessage,
  type OrderEntry,
  type PackEntry,
  type ScanSessionEntry,
} from "./pack";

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
const packedEntry = (r: ShippingRow): PackEntry => ({ key: r.key, parcel: orderParcelKey(r), parcelLabel: r.orderRef, at: "2026-12-30T12:00:00Z", row: r, unitId: null, box: null, station: null });

describe("packing — the unit a scan puts in a parcel", () => {
  it("a picked pair goes to the order it was picked for", () => {
    const c = chooseRow(scan("PAIR", [picked("1", "u1")], "u1"), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#1", "u1"]);
  });

  it("a pair already in an open parcel is not added twice", () => {
    const c = chooseRow(scan("PAIR", [picked("1", "u1")], "u1"), new Set(["SHOPIFY:L1:0"]), new Set(["u1"]));
    expect(c).toEqual({ ok: false, tone: "warn", message: "Cette paire est déjà dans un colis." });
  });

  it("exact pair: the pair the board proposes for a line takes that line, and nothing else does", () => {
    // The board chose u9 for #2 (cheapest pair wins): its label takes #2, whatever the other rows of the model.
    const proposed = row("2", { step: "PICK", bookState: "ORDERED", pair: pair("u9") });
    const coming = row("3", { step: "ON_THE_WAY", bookState: "IN_TRANSIT" });
    const c = chooseRow(scan("PAIR", [coming, proposed], "u9"), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#2", "u9"]);
    // An order whose own pair is coming keeps waiting for it.
    expect(chooseRow(scan("PAIR", [coming], "u9"), NONE)).toMatchObject({ ok: false, message: "Aucune commande n'attend cette paire." });
  });

  it("any identical pair: another pair of the same model takes the most urgent line (the server swaps or refuses)", () => {
    const expected = row("2", { step: "PICK", bookState: "ORDERED", pair: pair("u1", { locationCode: "CH01-B-R02-T03-N04", locationShortCode: "B-02-03" }) });
    expect(chooseRow(scan("PAIR", [expected], "u2"), NONE)).toMatchObject({ ok: true, row: { orderRef: "#2" }, unitId: "u2" });
    // Several lines wait: the most urgent one (the server lists it first).
    const second = row("4", { step: "PICK", pair: pair("u4", { locationCode: "CH01-C-R01-T01-N01" }) });
    expect(chooseRow(scan("PAIR", [expected, second], "u7"), NONE)).toMatchObject({ ok: true, row: { orderRef: "#2" }, unitId: "u7" });
    // Its own pair still takes its own line.
    expect(chooseRow(scan("PAIR", [expected, second], "u4"), NONE)).toMatchObject({ ok: true, unitId: "u4", row: { orderRef: "#4" } });
    // A line whose pair is already in a parcel is not taken again.
    expect(chooseRow(scan("PAIR", [expected], "u2"), NONE, new Set(["u1"]))).toMatchObject({ ok: false });
  });

  it("exact pair: a free pair never takes a line nothing was chosen for (to buy, purchase cancelled)", () => {
    const toBuy = row("2", { step: "TO_BUY", bookState: "ORDERED" });
    const cancelled = row("3", { step: "SUPPLIER_CANCELLED" });
    expect(chooseRow(scan("PAIR", [toBuy, cancelled], "u9"), NONE)).toEqual({ ok: false, tone: "warn", message: "Aucune commande n'attend cette paire." });
  });

  it("exact pair: a pair reserved or picked for a line is accepted for that line, and only that one", () => {
    const c = chooseRow(scan("PAIR", [picked("8", "u8"), picked("1", "u1")], "u8"), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#8", "u8"]);
    // …even if the model has a more urgent line waiting for another pair.
    const waiting = row("0", { step: "PICK", pair: pair("u0") });
    const d = chooseRow(scan("PAIR", [waiting, picked("8", "u8")], "u8"), NONE);
    expect(d.ok && [d.row.orderRef, d.unitId]).toEqual(["#8", "u8"]);
  });

  it("at the carton: the line the route picked takes the pair in hand when it is served by a shelf pair (identical pairs swap)", () => {
    const oldest = row("1", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l1:0", lineRef: "l1", step: "PICK", pair: pair("u1", { locationCode: "CH01-A-R01-T02-N01" }) });
    const ours = row("2", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l2:0", lineRef: "l2", step: "PICK", pair: pair("u2") });
    const arrived = row("3", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l3:0", lineRef: "l3" });
    expect(routeLineTakesPair(ours, "u2")).toEqual({ ok: true });
    expect(routeLineTakesPair(oldest, "u2")).toEqual({ ok: true });
    expect(routeLineTakesPair(arrived, "u2")).toEqual({ ok: false, message: "Pas la bonne paire : cette commande n'attend pas cette paire." });
    expect(routeLineTakesPair(undefined, "u2")).toMatchObject({ ok: false });
    // No label scanned: nothing to compare (the shelf-pair rule handles a product barcode).
    expect(routeLineTakesPair(oldest, null)).toEqual({ ok: true });
  });

  it("exact pair: the desk reserves a pair only after the pair was accepted for its own line, and never frees another line's reservation for it", () => {
    const desk = readFileSync(join(process.cwd(), "app", "warehouse", "emballage", "page.tsx"), "utf8");
    expect(desk).toContain("routeLineTakesPair(");
    expect(desk).toContain("packBox(row.gtin, unitId, labelCode, false, cartons, reserved)");
    expect(desk).not.toContain("allocations/");
    expect(desk).not.toContain("Paire mise dans le carton d'une commande plus ancienne");
    // The reservation comes after the claim of the pair in the shared session, never before.
    expect(desk.indexOf("orders.store.add(")).toBeLessThan(desk.indexOf('whGesture("shipping/reserve"'));
    expect(desk.indexOf("packing.store.add(")).toBeLessThan(desk.indexOf('whGesture("shipping/reserve"'));
  });

  it("a pair that cannot leave is refused with its reason", () => {
    expect(chooseRow(scan("PAIR", [row("2", { step: "TO_BUY" })], "u9", ["paire en quarantaine"]), NONE)).toEqual({ ok: false, tone: "error", message: "Cette paire ne peut pas partir : paire en quarantaine." });
  });

  it("a supplier parcel goes to the unit it was bought for", () => {
    const c = chooseRow(scan("PARCEL", [row("4", { tracking: "1Z999" })]), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#4", null]);
    expect(chooseRow(scan("PARCEL", [row("4")]), new Set(["SHOPIFY:L4:0"]))).toMatchObject({ ok: false });
  });

  it("a product barcode takes the unit whose pair is surely here first (a bought pair that arrived)", () => {
    const rows = [row("5", { step: "ON_THE_WAY", bookState: "IN_TRANSIT" }), row("6", { step: "TO_BUY", bookState: "ORDERED" }), row("7")];
    const order = (taken: string[]) => {
      const c = chooseRow(scan("PRODUCT", rows), new Set(taken));
      return c.ok ? c.row.orderRef : c.message;
    };
    expect(order([])).toBe("#7");
    expect(order(["SHOPIFY:L7:0"])).toBe("#5");
    expect(order(["SHOPIFY:L7:0", "SHOPIFY:L5:0"])).toBe("#6");
    expect(order(["SHOPIFY:L7:0", "SHOPIFY:L5:0", "SHOPIFY:L6:0"])).toBe("Toutes les paires de ce modèle sont déjà dans un colis.");
  });

  it("exact pair: a shelf pair never leaves on a product barcode alone, picked or not, even when it is the only unit of the model", () => {
    const onShelf = row("9", { step: "PICK", bookState: "ORDERED", pair: pair("u9") });
    expect(chooseRow(scan("PRODUCT", [onShelf]), NONE)).toEqual({ ok: false, tone: "warn", message: "Paire de rayon : scanner son étiquette." });
    // A picked pair is a specific pair of the shelves too: the EAN does not say which box is in hand.
    expect(chooseRow(scan("PRODUCT", [picked("8", "u8")]), NONE)).toEqual({ ok: false, tone: "warn", message: "Paire de rayon : scanner son étiquette." });
    // With a bought pair that arrived beside it, the EAN takes that one and never the shelf pair.
    const c = chooseRow(scan("PRODUCT", [picked("8", "u8"), row("7")]), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#7", null]);
    // Once the arrived one is taken, the EAN has nothing left to take: it asks for the label.
    expect(chooseRow(scan("PRODUCT", [picked("8", "u8"), row("7")]), new Set(["SHOPIFY:L7:0"]))).toMatchObject({ ok: false, message: "Paire de rayon : scanner son étiquette." });
  });

  it("exact pair: a supplier parcel number does not take a shelf pair either, and its own label does", () => {
    const heldWithParcel = picked("8", "u8");
    heldWithParcel.tracking = "1Z888";
    expect(chooseRow(scan("PARCEL", [heldWithParcel]), NONE)).toEqual({ ok: false, tone: "warn", message: "Paire de rayon : scanner son étiquette." });
    const c = chooseRow(scan("PAIR", [heldWithParcel], "u8"), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#8", "u8"]);
  });

  it("exact pair: the label of ANOTHER pair does not take the pair reserved for a line", () => {
    // The pair in hand (u2) is reserved for #8, not for #1: it goes to #8, never to #1 which waits for u1.
    const c = chooseRow(scan("PAIR", [picked("8", "u2"), picked("1", "u1")], "u2"), NONE);
    expect(c.ok && [c.row.orderRef, c.unitId]).toEqual(["#8", "u2"]);
    // A pair reserved for a line already in a parcel is not given to another line.
    expect(chooseRow(scan("PAIR", [picked("8", "u2")], "u2"), new Set(["SHOPIFY:L8:0"]))).toMatchObject({ ok: false, message: "Commande #8 : toutes ses paires sont déjà dans un colis." });
  });

  it("2026-12-30, 219459306: two identical boxes, the second one is never refused as « déjà dans un colis »", () => {
    // The order book's own dealing: the reserved pairs go first to the pieces already picked or packed.
    const line = (states: (string | null)[]) => ({ channel: "GALAXUS_DIRECT", channelLabel: "Galaxus direct", orderRef: "219459306", orderKey: "k", lineRef: "L", productName: "Booster Bundle", sizeLabel: null, gtin: "196214145245", sku: null, imageUrl: null, customerName: null, countryCode: "CH", express: true, orderDate: "2026-12-30T07:42:13Z", labelScreen: "", units: states.map((state, index) => ({ index, stage: "IN_STOCK", state, tracking: null, supplierRef: null, eta: null, purchasedAt: null })) });
    const held = (unitId: string) => ({ id: `al-${unitId}`, unitId, shortRef: unitId, channel: "GALAXUS_DIRECT", lineRef: "L", status: "ACTIVE", ownerKind: "OWN", locationCode: "C", locationShortCode: "C" });
    const boardOf = (states: (string | null)[]) => buildShippingRows([line(states)] as never, [], [held("7649"), held("5bc9")] as never, Date.parse("2026-12-30T13:00:00Z"));
    // Every state the two pieces went through that day, and either box in the parcel, as either piece.
    for (const states of [["ORDERED", "PACKED"], ["PACKED", "PICKED"], ["PICKED", "PACKED"], ["ORDERED", "ORDERED"], ["PACKED", "ORDERED"]]) {
      for (const inParcel of ["5bc9", "7649"]) {
        for (const at of [0, 1]) {
          const other = inParcel === "5bc9" ? "7649" : "5bc9";
          const key = (i: number) => `GALAXUS_DIRECT:L:${i}`;
          const packed = new Map([[key(at), inParcel]]);
          const board = withPackedPairs(boardOf(states), packed);
          expect(board.map((r) => [r.key, r.pair?.unitId])).toEqual([0, 1].map((i) => [key(i), i === at ? inParcel : other]));
          // The server's answer names the raw row of the box in hand.
          const c = chooseRow(scan("PAIR", boardOf(states).filter((r) => r.pair?.unitId === other), other), new Set([key(at)]), new Set([inParcel]), board);
          expect(c.ok && [c.row.key, c.row.pair?.unitId, c.unitId]).toEqual([key(1 - at), other, other]);
        }
      }
    }
  });

  it("the pair in the parcel is scanned again: its parcel is found, at this station only", () => {
    const inside = { ...packedEntry(picked("1", "u1")), unitId: "u1" };
    expect(openParcelOf([inside], { pairs: ["u1"] })).toBe("SHOPIFY:1");
    expect(openParcelOf([inside], { key: "SHOPIFY:L1:0" })).toBe("SHOPIFY:1");
    expect(openParcelOf([inside], { pairs: ["u2"] })).toBeNull();
    expect(openParcelOf([{ ...inside, station: { id: "s2", label: "Poste 2" } }], { pairs: ["u1"] })).toBeNull();
  });

  it("2026-12-30, #8369: pieces of a stock box go by the barcode, or by the label of any box of the article", () => {
    const hood = row("8369", { gtin: "887791072221", step: "PICK", bookState: "IN_STOCK", pair: pair("a1", { allocationId: "al", caseCode: "BOX-A" }) });
    // The barcode: the reserved piece leaves.
    const byCode = chooseRow(scan("PRODUCT", [hood]), NONE);
    expect(byCode.ok && [byCode.row.orderRef, byCode.unitId]).toEqual(["#8369", "a1"]);
    // Its own box, then the other box of the same article, whose pieces nobody waits for.
    const box = (named: string, ids: string[]) => ({ ...scan("PAIR", [hood], named), pair: { ...scan("PAIR", [hood], named).pair!, boxUnitIds: ids } });
    expect(chooseRow(box("a1", ["a1", "a2"]), NONE, NONE, [hood])).toMatchObject({ ok: true, unitId: "a1" });
    expect(chooseRow(box("b1", ["b1", "b2"]), NONE, NONE, [hood])).toMatchObject({ ok: true, unitId: "b1", row: { orderRef: "#8369" } });
    // Two orders: the first piece is in its parcel, the same box label takes the second order.
    const second = row("8400", { gtin: "887791072221", step: "PICK", pair: pair("a2", { allocationId: "al2", caseCode: "BOX-A" }) });
    expect(chooseRow(box("a1", ["a1", "a2", "a3"]), new Set([hood.key]), new Set(["a1"]), [hood, second])).toMatchObject({ ok: true, row: { orderRef: "#8400" } });
    // Nobody waits any more.
    expect(chooseRow(box("b1", ["b1"]), new Set([hood.key]), new Set(["a1"]), [hood])).toMatchObject({ ok: false });
    expect(shelfPairNeedsLabel(hood, null)).toBe(false);
  });

  it("the carton route's own choice of unit may not take a shelf pair without its label", () => {
    const shelf = row("9", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l9:0", lineRef: "l9", step: "PICK", bookState: "PICKED", pair: pair("u9", { allocationId: "al9" }) });
    const arrived = row("3", { channel: "GALAXUS_WAREHOUSE", key: "GALAXUS_WAREHOUSE:l3:0", lineRef: "l3" });
    expect(shelfPairNeedsLabel(shelf, null)).toBe(true);
    expect(shelfPairNeedsLabel(shelf, "u9")).toBe(false);
    expect(shelfPairNeedsLabel(arrived, null)).toBe(false);
    expect(shelfPairNeedsLabel(undefined, null)).toBe(false);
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

describe("packing — the cartons are the shared packing session", () => {
  // What app/scan/page.tsx writes under scan.packingSession.entries.v1 after one scan.
  const fromScan: ScanSessionEntry = {
    scannedAt: "2026-12-10T09:00:00.000Z",
    scanCode: "0195866123456",
    galaxusOrderId: "G-100",
    galaxusOrderDbId: "o-100",
    galaxusOrderNumber: "100",
    orderDate: "2026-12-01T00:00:00.000Z",
    lineId: "l100",
    lineNumber: 1,
    unitIndex: 0,
    supplierPid: "STX_195866123456",
    gtin: "0195866123456",
    productName: "Modèle 100",
    sizeEU: "42",
    physicalDeliveryNoteRequired: false,
    shipToSummary: "Wohlen",
    shipToKnown: true,
    boxKey: "wohlen",
    boxLabel: "Wohlen",
    resolvedVia: "gtin",
  };
  const fromDesk: ScanSessionEntry = { ...fromScan, scannedAt: "2026-12-10T09:05:00.000Z", galaxusOrderId: "G-200", galaxusOrderDbId: "o-200", lineId: "l200", boxKey: "buelach", boxLabel: "Bülach", warehouseUnitId: "u-desk" };
  const gw = (lineId: string, extra: Partial<ShippingRow> = {}) => row(lineId, { channel: "GALAXUS_WAREHOUSE", channelLabel: "Galaxus entrepôt", lineRef: lineId, key: `GALAXUS_WAREHOUSE:${lineId}:0`, ...extra });

  it("keeps the scan screen's storage key for the browser copy, and both screens use the shared store", () => {
    const scanScreen = readFileSync(join(process.cwd(), "app", "scan", "LegacyScanPage.tsx"), "utf8");
    const desk = readFileSync(join(process.cwd(), "app", "warehouse", "emballage", "page.tsx"), "utf8");
    expect(SCAN_SESSION_KEY).toBe("scan.packingSession.entries.v1");
    expect(PACKING_SESSION_STORAGE_KEY).toBe(SCAN_SESSION_KEY);
    for (const screen of [scanScreen, desk]) {
      expect(screen).toContain("usePackingSession");
      // Neither screen keeps its own copy of the cartons any more.
      expect(screen).not.toContain("localStorage.getItem(SCAN_SESSION_KEY)");
      expect(screen).not.toContain("localStorage.setItem(PACKING_SESSION_STORAGE_KEY");
    }
    expect(readScanSession(JSON.stringify([fromScan]))).toEqual([fromScan]);
    expect(readScanSession("not json")).toEqual([]);
    expect(readScanSession(null)).toEqual([]);
  });

  it("writes entries the scan screen reads back: its own shape, in the same list", () => {
    const added = addToSession(readScanSession(JSON.stringify([fromScan])), fromDesk);
    expect(added.ok && JSON.parse(JSON.stringify(added.session))).toEqual([fromScan, fromDesk]);
  });

  it("refuses at the second scan a pair already in an open carton, whichever screen put it there", () => {
    const session = readScanSession(JSON.stringify([fromScan, fromDesk]));
    const taken = new Set(session.map(sessionUnitKey));
    const pairs = new Set(session.map((e) => e.warehouseUnitId).filter((id): id is string => Boolean(id)));
    // Put in a carton on the scan screen: its supplier parcel scanned again at the packing desk.
    expect(chooseRow(scan("PARCEL", [gw("l100", { tracking: "1Z100" })]), taken, pairs)).toEqual({ ok: false, tone: "warn", message: "Ce colis est déjà emballé." });
    // Put in a carton at the packing desk by its own label: the same label scanned again, even if the stock calls it free.
    expect(chooseRow(scan("PAIR", [gw("l300", { step: "TO_BUY" })], "u-desk"), taken, pairs)).toEqual({ ok: false, tone: "warn", message: "Cette paire est déjà dans un colis." });
    // Whatever the route answers, the same unit of a line never enters the session twice.
    expect(addToSession(session, { ...fromScan, scannedAt: "2026-12-10T10:00:00.000Z" })).toEqual({ ok: false, message: "Cette paire est déjà dans un carton." });
    expect(addToSession(session, { ...fromScan, lineId: "l900", warehouseUnitId: "u-desk" })).toEqual({ ok: false, message: "Cette paire est déjà dans un carton." });
    // The same label barcode, whatever the unit or the shelf pair it is filed under.
    expect(addToSession([{ ...fromDesk, labelCode: "u-desk-CH01" }], { ...fromScan, lineId: "l901", labelCode: "u-desk-CH01" })).toEqual({ ok: false, message: "Cette paire est déjà dans un carton." });
    expect(addToSession(session, { ...fromScan, unitIndex: 1 })).toMatchObject({ ok: true });
  });

  it("shows another station's carton as its own parcel, named after the station, that this desk does not close", () => {
    const theirs: ScanSessionEntry = { ...fromScan, lineId: "l500", galaxusOrderDbId: "o-500", station: "st-b", stationLabel: "Poste B", serverId: "row-500" };
    const parcels = parcelsOf(boxEntriesOf([fromScan, theirs], []), []);
    expect(parcels.map((p) => [p.key, p.label, p.foreign, p.entries.map((e) => e.key)])).toEqual([
      ["box:wohlen", "Wohlen", null, ["GALAXUS_WAREHOUSE:l100:0"]],
      ["box:wohlen@st-b", "Wohlen · Poste B", { id: "st-b", label: "Poste B" }, ["GALAXUS_WAREHOUSE:l500:0"]],
    ]);
    expect(sessionParcelKey(fromScan)).toBe("box:wohlen");
    expect(sessionParcelKey(theirs)).toBe("box:wohlen@st-b");
  });

  it("refuses at the second scan a pair another station holds, like one of this station", () => {
    const theirs: ScanSessionEntry = { ...fromDesk, station: "st-b", stationLabel: "Poste B" };
    const taken = new Set([sessionUnitKey(theirs)]);
    const pairs = new Set(["u-desk"]);
    expect(chooseRow(scan("PAIR", [gw("l300", { step: "TO_BUY" })], "u-desk"), taken, pairs)).toEqual({ ok: false, tone: "warn", message: "Cette paire est déjà dans un colis." });
    expect(chooseRow(scan("PARCEL", [gw("l200", { tracking: "1Z200" })]), taken, pairs)).toEqual({ ok: false, tone: "warn", message: "Ce colis est déjà emballé." });
  });

  it("tells the carton route every pair of the shared session", () => {
    expect(sessionPayload([fromScan, fromDesk]).map((e) => [e.galaxusOrderLineId, e.unitIndex, e.scanCode])).toEqual([
      ["l100", 0, "0195866123456"],
      ["l200", 0, "0195866123456"],
    ]);
  });

  it("shows one set of cartons, with the photo when the board knows the unit", () => {
    const known = gw("l100", { imageUrl: "https://img.test/100.jpg" });
    const parcels = parcelsOf(boxEntriesOf([fromScan, fromDesk], [known]), [known]);
    expect(parcels.map((p) => [p.kind, p.key, p.label, p.entries.map((e) => [e.key, e.row.imageUrl, e.unitId, e.box?.orderDbId])])).toEqual([
      ["BOX", "box:wohlen", "Wohlen", [["GALAXUS_WAREHOUSE:l100:0", "https://img.test/100.jpg", null, "o-100"]]],
      ["BOX", "box:buelach", "Bülach", [["GALAXUS_WAREHOUSE:l200:0", null, "u-desk", "o-200"]]],
    ]);
  });
});

describe("packing — the customer parcels are open cartons of kind ORDER", () => {
  const mine = (r: ShippingRow, extra: Partial<OrderEntry> = {}): OrderEntry => ({ key: r.key, parcel: orderParcelKey(r), parcelLabel: r.orderRef, at: "2026-12-10T10:00:00Z", row: r, unitId: null, box: null, ...extra });

  it("keeps the desk's storage key and reads its old entries", () => {
    expect(ORDER_STORAGE_KEY).toBe("warehouse.emballage.v1");
    const r = row("1");
    expect(orderLane.parse(JSON.parse(JSON.stringify(mine(r))))).toMatchObject({ key: r.key, parcel: "SHOPIFY:1" });
    expect(orderLane.parse({ key: r.key })).toBeNull();
    // A carton entry (box set) was never a customer parcel.
    expect(orderLane.parse({ ...mine(r), box: { orderDbId: "o" } })).toBeNull();
  });

  it("gives the server the unit, the order's parcel and the shelf pair, whatever the channel", () => {
    const shopify = row("1", { key: "SHOPIFY:L1:2", unitNo: 3 });
    expect(orderLane.toItem(mine(shopify, { unitId: "u-1" }))).toMatchObject({ kind: "ORDER", channel: "SHOPIFY", boxKey: "SHOPIFY:1", boxLabel: "#1", orderKey: "1", lineRef: "L1", unitIndex: 2, unitId: "u-1", labelCode: null });
    const decathlon = row("D9", { channel: "DECATHLON", key: "DECATHLON:LD9:0", lineRef: "LD9" });
    expect(orderLane.toItem(mine(decathlon))).toMatchObject({ channel: "DECATHLON", boxKey: "DECATHLON:D9", unitIndex: 0 });
    const direct = row("G5", { channel: "GALAXUS_DIRECT", key: "GALAXUS_DIRECT:LG5:1", lineRef: "LG5", unitNo: 2 });
    expect(orderLane.toItem(mine(direct))).toMatchObject({ channel: "GALAXUS_DIRECT", boxKey: "GALAXUS_DIRECT:G5", unitIndex: 1 });
  });

  it("shows another station's parcel of an order as its own, read-only parcel, counted against the order's open units", () => {
    const a = row("1");
    const b = row("1b", { orderKey: "1", orderRef: "#1" });
    const theirs: OrderEntry = { ...mine(a), station: "st-b", stationLabel: "Poste B", serverId: "row-1" };
    const shown = orderEntriesOf([theirs]);
    expect(shown[0]).toMatchObject({ key: a.key, station: { id: "st-b", label: "Poste B" } });
    expect(shown[0]).not.toHaveProperty("serverId");
    const parcels = parcelsOf(shown, [a, b]);
    expect(parcels.map((p) => [p.kind, p.key, p.foreign, p.entries.length, p.expected, p.complete])).toEqual([["ORDER", "SHOPIFY:1@st-b", { id: "st-b", label: "Poste B" }, 1, 2, false]]);
    // This station's own entries of other orders stay its own.
    const own = orderEntriesOf([mine(row("2"))]);
    expect(parcelsOf([...shown, ...own], [a, b, row("2")]).map((p) => [p.key, p.foreign])).toEqual([
      ["SHOPIFY:1@st-b", { id: "st-b", label: "Poste B" }],
      ["SHOPIFY:2", null],
    ]);
  });
});
