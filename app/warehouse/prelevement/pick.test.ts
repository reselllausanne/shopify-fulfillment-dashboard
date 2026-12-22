import { describe, expect, it } from "vitest";
import type { ShippingPair, ShippingRow } from "@/lib/warehouse/shipping";
import { decideBoxPick, decideGtinPick, decidePick, isPicked, linesPicked, linesToPick, nextStop, stopsOf } from "./pick";

const pair = (unitId: string, loc: string | null, walk: number | null, extra: Partial<ShippingPair> = {}): ShippingPair => ({
  unitId,
  shortRef: unitId.slice(0, 8),
  locationCode: loc,
  locationShortCode: loc ? loc.replace("CH01-", "") : null,
  ownerName: null,
  allocationId: null,
  imageUrl: null,
  walkSequence: walk,
  ...extra,
});

const row = (ref: string, p: ShippingPair | null, extra: Partial<ShippingRow> = {}): ShippingRow => ({
  channel: "SHOPIFY",
  channelLabel: "Shopify",
  orderRef: `#${ref}`,
  orderKey: ref,
  lineRef: `L${ref}`,
  productName: `Modèle ${ref}`,
  sizeLabel: "EU 42",
  gtin: "0195866123456",
  sku: null,
  imageUrl: `https://img/${ref}.jpg`,
  customerName: null,
  countryCode: "CH",
  express: false,
  orderDate: "2026-12-05T10:00:00Z",
  labelScreen: "/scan",
  key: `SHOPIFY:L${ref}:0`,
  unitNo: 1,
  unitCount: 1,
  step: "PICK",
  pair: p,
  tracking: null,
  supplierRef: null,
  eta: null,
  late: false,
  ageDays: 3,
  purchasedAt: null,
  bookState: "ORDERED",
  blocked: null,
  note: null,
  ...extra,
});

const A = "CH01-A-R01-T01-N01";
const B = "CH01-A-R01-T02-N01";
const C = "CH01-B-R03-T01-N02";

describe("picking list — the walk", () => {
  const rows = [
    row("3", pair("u3", C, 300)),
    row("1", pair("u1", A, 100)),
    row("9", null, { step: "ARRIVED" }),
    row("2", pair("u2", B, 200)),
    row("4", pair("u4", A, 100)),
    row("5", pair("u5", null, null)),
    row("6", pair("u6", B, 200, { allocationId: "al6" }), { bookState: "PICKED" }),
  ];

  it("lists the shelf pairs in the order of the walk, pairs without a location last", () => {
    expect(linesToPick(rows).map((l) => l.orderRef)).toEqual(["#1", "#4", "#2", "#3", "#5"]);
  });

  it("groups them by location", () => {
    expect(stopsOf(linesToPick(rows)).map((s) => [s.label, s.lines.length])).toEqual([
      ["A-R01-T01-N01", 2],
      ["A-R01-T02-N01", 1],
      ["B-R03-T01-N02", 1],
      ["Sans emplacement", 1],
    ]);
  });

  it("keeps every line's photo", () => {
    expect(linesToPick(rows).every((l) => l.imageUrl)).toBe(true);
  });

  it("falls back on the location code when the walk is unknown", () => {
    const flat = [row("2", pair("u2", "CH01-A-R10-T01-N01", 0)), row("1", pair("u1", "CH01-A-R02-T01-N01", 0))];
    expect(linesToPick(flat).map((l) => l.orderRef)).toEqual(["#1", "#2"]);
  });

  it("counts a pair as picked only while the book says so and the pair is still reserved", () => {
    expect(linesPicked(rows).map((l) => l.orderRef)).toEqual(["#6"]);
    expect(isPicked(row("7", pair("u7", A, 1), { bookState: "PICKED" }))).toBe(false);
    expect(isPicked(row("8", pair("u8", A, 1, { allocationId: "al8" }), { bookState: "ORDERED" }))).toBe(false);
    expect(isPicked(row("8", pair("u8", A, 1, { allocationId: "al8" }), { bookState: "PACKED" }))).toBe(true);
  });

  it("names the next stop: the same shelf while pairs remain there, then the next one", () => {
    const todo = linesToPick(rows);
    expect(nextStop(rows, todo[0])).toBe("A-R01-T01-N01");
    expect(nextStop([rows[1], rows[3]], todo[0])).toBe("A-R01-T02-N01");
    expect(nextStop([rows[1]], todo[0])).toBeNull();
  });
});

describe("picking — what a scan means", () => {
  const rows = [
    row("1", pair("u1", A, 100)),
    row("2", pair("u2", B, 200, { allocationId: "al2" })),
    row("5", pair("u5", null, null)),
    row("6", pair("u6", B, 200, { allocationId: "al6" }), { bookState: "PICKED" }),
  ];
  const loc = (code: string) => ({ kind: "LOCATION" as const, code, label: code.replace("CH01-", "") });
  const unit = (unitId: string, gtin: string | null = "195866123456") => ({ kind: "UNIT" as const, unitId, gtin });

  it("a location with pairs to take becomes the place", () => {
    expect(decidePick(rows, null, loc(A))).toEqual({ kind: "AT_LOCATION", code: A, label: "A-R01-T01-N01", count: 1 });
  });

  it("a location with nothing to take says so (a picked pair no longer counts)", () => {
    expect(decidePick(rows, null, loc(C)).kind).toBe("NOTHING_HERE");
    expect(decidePick([rows[3]], null, loc(B)).kind).toBe("NOTHING_HERE");
  });

  it("never takes a pair before its location was scanned", () => {
    expect(decidePick(rows, null, unit("u1"))).toEqual({ kind: "LOCATION_FIRST", label: "A-R01-T01-N01" });
    expect(decidePick(rows, B, unit("u1"))).toEqual({ kind: "LOCATION_FIRST", label: "A-R01-T01-N01" });
  });

  it("takes the pair once its location and its label are scanned", () => {
    const d = decidePick(rows, A, unit("u1"));
    expect(d.kind === "PICK" && [d.line.orderRef, d.unitId]).toEqual(["#1", "u1"]);
  });

  it("a pair without a location has nothing to scan first", () => {
    const d = decidePick(rows, null, unit("u5"));
    expect(d.kind === "PICK" && d.line.orderRef).toBe("#5");
  });

  it("takes any identical pair in place of the expected one, reserved or not, with no location scanned first", () => {
    // #1 only has a proposed pair (u1): another pair of the same model takes the line.
    const d = decidePick(rows, A, unit("other"));
    expect(d.kind === "PICK_TWIN" && [d.line.orderRef, d.unitId]).toEqual(["#1", "other"]);
    // #2 has its reserved pair (al2): the identical pair takes its place too (the server swaps the reservation).
    const reserved = decidePick(rows, B, unit("other"));
    expect(reserved.kind === "PICK_TWIN" && [reserved.line.pair.unitId, reserved.unitId]).toEqual(["u2", "other"]);
  });

  it("gives the identical pair to the line at the shelf the operator stands at, else the first of the walk", () => {
    const two = [row("1", pair("u1", A, 100)), row("2", pair("u2", C, 300))];
    expect(decidePick(two, C, unit("other"))).toMatchObject({ kind: "PICK_TWIN", line: { orderRef: "#2" } });
    expect(decidePick(two, A, unit("other"))).toMatchObject({ kind: "PICK_TWIN", line: { orderRef: "#1" } });
    expect(decidePick(two, null, unit("other"))).toMatchObject({ kind: "PICK_TWIN", line: { orderRef: "#1" } });
    expect(decidePick([row("5", pair("u5", null, null))], null, unit("other"))).toMatchObject({ kind: "PICK_TWIN", line: { orderRef: "#5" } });
  });

  it("refuses a box that is no model the walk needs, with no substitution either", () => {
    expect(decidePick(rows, A, unit("other", "4066755748556")).kind).toBe("NOT_EXPECTED");
    expect(decidePick(rows, A, unit("other", null)).kind).toBe("NOT_EXPECTED");
    expect(decidePick([], A, unit("other")).kind).toBe("NOT_EXPECTED");
  });

  it("after Introuvable the board proposes the next pair; the missing one is left to the server to refuse", () => {
    // The board now proposes u7 (free) for the line whose pair u1 was reported missing.
    const next = [row("1", pair("u7", A, 100))];
    expect(decidePick(next, A, unit("u1")).kind).toBe("PICK_TWIN");
    const d = decidePick(next, A, unit("u7"));
    expect(d.kind === "PICK" && [d.unitId, d.line.pair.allocationId]).toEqual(["u7", null]);
  });

  it("says a pair scanned twice is already picked", () => {
    expect(decidePick(rows, B, unit("u6")).kind).toBe("ALREADY_PICKED");
  });
});

describe("picking — a box of identical pieces (22.12: 21 cagoules in one box, one label)", () => {
  const BOX = "BOX-CH01-A309E52F";
  const HOOD = "887791072221";
  const piece = (unitId: string, extra: Partial<ShippingPair> = {}) => pair(unitId, A, 1, { caseCode: BOX, ...extra });
  // Order #900 wants 3 hoods, order #901 one; a pair with its own label waits elsewhere with the same barcode.
  const rows = [
    row("900", piece("p1"), { gtin: HOOD, key: "SHOPIFY:L900:0", unitNo: 1, unitCount: 3 }),
    row("900", piece("p2"), { gtin: HOOD, key: "SHOPIFY:L900:1", unitNo: 2, unitCount: 3 }),
    row("900", piece("p3"), { gtin: HOOD, key: "SHOPIFY:L900:2", unitNo: 3, unitCount: 3 }),
    row("901", piece("p4"), { gtin: HOOD, key: "SHOPIFY:L901:0", orderDate: "2026-12-06T10:00:00Z" }),
  ];
  const inBox = ["p1", "p2", "p3", "p4", "p5"];

  it("one scan of the box label takes ONE piece and says how many the order still needs", () => {
    const d = decideBoxPick(rows, inBox);
    expect(d).toMatchObject({ kind: "PICK_BOX", left: 2, total: 3 });
    expect(d.kind === "PICK_BOX" && d.line.pair.unitId).toBe("p1");
  });

  it("the next scan takes the next piece once the first is picked, then the next order", () => {
    const afterOne = rows.map((r) => (r.pair?.unitId === "p1" ? { ...r, bookState: "PICKED", pair: { ...r.pair!, allocationId: "a1" } } : r));
    expect(decideBoxPick(afterOne, inBox)).toMatchObject({ kind: "PICK_BOX", left: 1, total: 2 });
    const orderDone = rows.map((r) => (r.orderRef === "#900" ? { ...r, bookState: "PICKED", pair: { ...r.pair!, allocationId: `a-${r.key}` } } : r));
    const d = decideBoxPick(orderDone, inBox);
    expect(d).toMatchObject({ kind: "PICK_BOX", left: 0, total: 1 });
    expect(d.kind === "PICK_BOX" && d.line.orderRef).toBe("#901");
  });

  it("the box label needs no location scan first: the box has one place", () => {
    expect(decideBoxPick(rows, inBox).kind).toBe("PICK_BOX");
  });

  it("nothing to take from this box → NONE", () => {
    expect(decideBoxPick(rows, ["p9"])).toEqual({ kind: "NONE" });
  });

  it("the article barcode takes a piece of the box like its label (any spelling of the code)", () => {
    expect(decideGtinPick(rows, null, ["0887791072221"])).toMatchObject({ kind: "PICK_BOX", left: 2, total: 3 });
  });

  it("the article barcode of a pair with its own label asks for that label (the barcode does not say which pair)", () => {
    const shoe = [row("950", pair("s1", B, 2), { gtin: "0195866123456" })];
    expect(decideGtinPick(shoe, B, ["195866123456"])).toEqual({ kind: "SCAN_PAIR_LABEL", label: "A-R01-T02-N01" });
  });

  it("a barcode nobody waits for → NONE", () => {
    expect(decideGtinPick(rows, null, ["4006381333931"])).toEqual({ kind: "NONE" });
    expect(decideGtinPick(rows, null, [null])).toEqual({ kind: "NONE" });
  });
});
