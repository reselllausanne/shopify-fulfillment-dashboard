import { describe, expect, it } from "vitest";
import type { ShippingPair, ShippingRow } from "@/lib/warehouse/shipping";
import { decidePick, isPicked, linesPicked, linesToPick, nextStop, stopsOf } from "./pick";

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

  it("never accepts another box of the same model on the same shelf, whether or not a pair is reserved", () => {
    // #1 only has a proposed pair (u1, not reserved): another box of the same model does not stand in for it.
    const d = decidePick(rows, A, unit("other"));
    expect(d).toMatchObject({ kind: "WRONG_PAIR", expected: "A-R01-T01-N01" });
    expect(d.kind === "WRONG_PAIR" && d.line.orderRef).toBe("#1");
    // #2 has its reserved pair (al2): same refusal, naming the shelf of the reserved pair.
    const reserved = decidePick(rows, B, unit("other"));
    expect(reserved).toMatchObject({ kind: "WRONG_PAIR", expected: "A-R01-T02-N01" });
    expect(reserved.kind === "WRONG_PAIR" && reserved.line.pair.unitId).toBe("u2");
  });

  it("names the shelf of the expected pair, the one the operator stands at first, wherever the wrong box was found", () => {
    const two = [row("1", pair("u1", A, 100)), row("2", pair("u2", C, 300))];
    expect(decidePick(two, C, unit("other"))).toMatchObject({ kind: "WRONG_PAIR", expected: "B-R03-T01-N02" });
    expect(decidePick(two, A, unit("other"))).toMatchObject({ kind: "WRONG_PAIR", expected: "A-R01-T01-N01" });
    // Nothing scanned first: the first line of the walk.
    expect(decidePick(two, null, unit("other"))).toMatchObject({ kind: "WRONG_PAIR", expected: "A-R01-T01-N01" });
    // A pair without a location: the message says so rather than guessing a shelf.
    expect(decidePick([row("5", pair("u5", null, null))], null, unit("other"))).toMatchObject({ kind: "WRONG_PAIR", expected: "Sans emplacement" });
  });

  it("refuses a box that is no model the walk needs, with no substitution either", () => {
    expect(decidePick(rows, A, unit("other", "4066755748556")).kind).toBe("NOT_EXPECTED");
    expect(decidePick(rows, A, unit("other", null)).kind).toBe("NOT_EXPECTED");
    expect(decidePick([], A, unit("other")).kind).toBe("NOT_EXPECTED");
  });

  it("after Introuvable the next pair is the expected one and must be scanned exactly", () => {
    // The board now proposes u7 (free) for the line whose pair u1 was reported missing.
    const next = [row("1", pair("u7", A, 100))];
    expect(decidePick(next, A, unit("u1")).kind).toBe("WRONG_PAIR");
    const d = decidePick(next, A, unit("u7"));
    expect(d.kind === "PICK" && [d.unitId, d.line.pair.allocationId]).toEqual(["u7", null]);
  });

  it("says a pair scanned twice is already picked", () => {
    expect(decidePick(rows, B, unit("u6")).kind).toBe("ALREADY_PICKED");
  });
});
