import type { ShippingPair, ShippingRow } from "@/lib/warehouse/shipping";

/**
 * Picking: which pairs to take from the shelves, in the order of the walk, and what one scan means.
 * Pure: the page asks the server what a code is, this file says what to do with the answer.
 *
 * A pair is "picked" once the order book says so (PICKED, or PACKED further on) and the pair is still
 * reserved for the line. A reservation alone is a pair still on its shelf.
 */

export type PickLine = ShippingRow & { pair: ShippingPair };

/** One stop of the walk: a location and the pairs to take there. */
export type PickStop = { code: string | null; label: string; lines: PickLine[] };

export const NO_LOCATION = "Sans emplacement";

const digitsKey = (v: string | null | undefined) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
const hasPair = (r: ShippingRow): r is PickLine => r.step === "PICK" && r.pair !== null;

/** The pair has left its shelf for this line: the packing desk's business now. */
export const isPicked = (r: ShippingRow): boolean => hasPair(r) && Boolean(r.pair.allocationId) && (r.bookState === "PICKED" || r.bookState === "PACKED");

export const locationLabel = (pair: Pick<ShippingPair, "locationCode" | "locationShortCode">): string => pair.locationShortCode ?? pair.locationCode ?? NO_LOCATION;

const byWalk = (a: PickLine, b: PickLine) => {
  const wa = a.pair.locationCode ? (a.pair.walkSequence ?? Number.MAX_SAFE_INTEGER) : Number.POSITIVE_INFINITY;
  const wb = b.pair.locationCode ? (b.pair.walkSequence ?? Number.MAX_SAFE_INTEGER) : Number.POSITIVE_INFINITY;
  if (wa !== wb) return wa < wb ? -1 : 1;
  return (
    String(a.pair.locationCode ?? "").localeCompare(String(b.pair.locationCode ?? ""), "fr", { numeric: true }) ||
    a.productName.localeCompare(b.productName, "fr") ||
    a.key.localeCompare(b.key)
  );
};

/** Pairs still on their shelf, in the order of the walk; pairs without a location last. */
export function linesToPick(rows: ShippingRow[]): PickLine[] {
  return rows.filter(hasPair).filter((r) => !isPicked(r)).sort(byWalk);
}

/** Pairs already taken, waiting for the packing desk. */
export function linesPicked(rows: ShippingRow[]): PickLine[] {
  return rows.filter(hasPair).filter(isPicked).sort(byWalk);
}

export function stopsOf(lines: PickLine[]): PickStop[] {
  const stops: PickStop[] = [];
  for (const line of lines) {
    const code = line.pair.locationCode;
    const last = stops[stops.length - 1];
    if (last && last.code === code) last.lines.push(line);
    else stops.push({ code, label: locationLabel(line.pair), lines: [line] });
  }
  return stops;
}

export type ScannedLocation = { kind: "LOCATION"; code: string; label: string };
export type ScannedUnit = { kind: "UNIT"; unitId: string; gtin: string | null };

export type PickDecision =
  /** A location with pairs to take: it becomes the place the operator stands at. */
  | { kind: "AT_LOCATION"; code: string; label: string; count: number }
  | { kind: "NOTHING_HERE"; label: string }
  /** The pair is taken for this line: the very pair the order book expects, named by its own label. */
  | { kind: "PICK"; line: PickLine; unitId: string }
  | { kind: "LOCATION_FIRST"; label: string }
  | { kind: "ALREADY_PICKED"; line: PickLine }
  /** Another pair than the expected one (same model or not): refused, with where the expected pair is. */
  | { kind: "WRONG_PAIR"; line: PickLine; expected: string }
  | { kind: "NOT_EXPECTED" };

/**
 * What a scan means. A pair is only taken at the location the operator has just scanned; a pair that has no
 * location has nothing to scan first. `active` is the code of that location.
 *
 * Exact pair, always: every pair has its own label, and the line expects one pair (the reserved one, or the one
 * the board proposes). Only that pair's label takes it. Another box of the same model or size, even on the same
 * shelf, is refused and told where the expected pair is: there is no substitution by model.
 */
export function decidePick(rows: ShippingRow[], active: string | null, scan: ScannedLocation | ScannedUnit): PickDecision {
  const lines = linesToPick(rows);
  if (scan.kind === "LOCATION") {
    const count = lines.filter((l) => l.pair.locationCode === scan.code).length;
    return count ? { kind: "AT_LOCATION", code: scan.code, label: scan.label, count } : { kind: "NOTHING_HERE", label: scan.label };
  }
  const named = lines.find((l) => l.pair.unitId === scan.unitId);
  if (named) {
    if (!named.pair.locationCode || named.pair.locationCode === active) return { kind: "PICK", line: named, unitId: scan.unitId };
    return { kind: "LOCATION_FIRST", label: locationLabel(named.pair) };
  }
  const done = linesPicked(rows).find((l) => l.pair.unitId === scan.unitId);
  if (done) return { kind: "ALREADY_PICKED", line: done };
  // Not the pair of any line: if it is a box of a model the walk still needs, say where the expected pair is
  // (the line at the shelf the operator stands at first), never take this one instead.
  const key = digitsKey(scan.gtin);
  if (key) {
    const sameModel = lines.filter((l) => digitsKey(l.gtin) === key);
    const line = sameModel.find((l) => active && l.pair.locationCode === active) ?? sameModel[0];
    if (line) return { kind: "WRONG_PAIR", line, expected: locationLabel(line.pair) };
  }
  return { kind: "NOT_EXPECTED" };
}

/** The next stop of the walk after this pair is taken, in words; null when the walk is over. */
export function nextStop(rows: ShippingRow[], taken: PickLine): string | null {
  const rest = linesToPick(rows).filter((l) => l.key !== taken.key);
  if (!rest.length) return null;
  const here = rest.find((l) => l.pair.locationCode === taken.pair.locationCode);
  return locationLabel((here ?? rest[0]).pair);
}

export type BoxPickDecision =
  /** Every piece of the box this order still needs here: taken with one scan of the box label. */
  | { kind: "PICK_BOX"; lines: PickLine[] }
  | { kind: "LOCATION_FIRST"; label: string }
  /** No line to pick wants a piece of this box. */
  | { kind: "NONE" };

/**
 * A box label names several identical pieces. One scan takes, for the most urgent order that waits for pieces of this
 * box, every piece that order needs (its quantity), at the location the operator stands at.
 */
export function decideBoxPick(rows: ShippingRow[], active: string | null, boxUnitIds: string[]): BoxPickDecision {
  const inBox = new Set(boxUnitIds);
  const lines = linesToPick(rows).filter((l) => inBox.has(l.pair.unitId));
  if (!lines.length) return { kind: "NONE" };
  const first = lines.find((l) => !l.pair.locationCode || l.pair.locationCode === active) ?? lines[0];
  if (first.pair.locationCode && first.pair.locationCode !== active) return { kind: "LOCATION_FIRST", label: locationLabel(first.pair) };
  const order = lines.filter((l) => l.channel === first.channel && l.orderRef === first.orderRef && l.pair.locationCode === first.pair.locationCode);
  return { kind: "PICK_BOX", lines: order };
}
