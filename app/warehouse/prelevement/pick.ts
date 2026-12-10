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
  /** The pair is taken for this line. `swap`: another pair of the same model than the one proposed, same shelf. */
  | { kind: "PICK"; line: PickLine; unitId: string; swap: boolean }
  | { kind: "LOCATION_FIRST"; label: string }
  | { kind: "ALREADY_PICKED"; line: PickLine }
  | { kind: "NOT_EXPECTED" };

/**
 * What a scan means. A pair is only taken at the location the operator has just scanned; a pair that has no
 * location has nothing to scan first. `active` is the code of that location.
 */
export function decidePick(rows: ShippingRow[], active: string | null, scan: ScannedLocation | ScannedUnit): PickDecision {
  const lines = linesToPick(rows);
  if (scan.kind === "LOCATION") {
    const count = lines.filter((l) => l.pair.locationCode === scan.code).length;
    return count ? { kind: "AT_LOCATION", code: scan.code, label: scan.label, count } : { kind: "NOTHING_HERE", label: scan.label };
  }
  const named = lines.find((l) => l.pair.unitId === scan.unitId);
  if (named) {
    if (!named.pair.locationCode || named.pair.locationCode === active) return { kind: "PICK", line: named, unitId: scan.unitId, swap: false };
    return { kind: "LOCATION_FIRST", label: locationLabel(named.pair) };
  }
  const done = linesPicked(rows).find((l) => l.pair.unitId === scan.unitId);
  if (done) return { kind: "ALREADY_PICKED", line: done };
  // Two boxes of the same model on the same shelf: the one in hand serves the line, when no pair is reserved yet.
  const key = digitsKey(scan.gtin);
  if (active && key) {
    const same = lines.find((l) => l.pair.locationCode === active && !l.pair.allocationId && digitsKey(l.gtin) === key);
    if (same) return { kind: "PICK", line: same, unitId: scan.unitId, swap: true };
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
