import { comparePairs } from "@/lib/warehouse/pairChoice";
import type { BookUnit } from "./book";
import { gtinCodeKey } from "./rules";
import type { UnitState } from "./types";

/**
 * Which sold unit a pair on the shelves really serves. Pure: no database, no network.
 *
 * A sold unit always counts against the stock: one pair serves one unit, never two. Pairs go to the oldest
 * order first, whatever the channel. A unit that finds no pair is short: it has to be bought.
 *
 * Two kinds of pairs are counted before anything is given:
 *   - a pair reserved for a line serves that line and nobody else;
 *   - a sale that left from our stock without its pair being taken out of it (the parcel went, the warehouse
 *     still counts the pair) uses up one pair that was already here when it was ordered. Without this, the
 *     shelf keeps offering pairs that are gone.
 */

/** A pair counted present by the warehouse and allowed to serve an order. */
export type ShelfPair = {
  unitId: string;
  gtin: string;
  receivedAt: Date | null;
  /** `${channel}:${lineRef}` of the line it is reserved for; null when free. */
  heldBy: string | null;
  /** OWN | PARTNER, and the validated CHF price: with them the free pairs are handed out cheapest first, as the shipping side does. */
  ownerKind?: string;
  priceChf?: number | null;
};

/** A unit sold from our stock that left without its pair being recorded out. */
export type GoneSale = { gtin: string; orderedAt: Date };

export type Shelf = {
  pairs: ShelfPair[];
  gone: GoneSale[];
  /** Barcodes (see gtinCodeKey) the warehouse has labelled at least once, present or not. */
  known: Set<string>;
};

export type SoldUnit = Pick<BookUnit, "id" | "channel" | "lineRef" | "unitIndex" | "gtin" | "orderedAt" | "state">;

export type ProductStock = { present: number; gone: number; served: number; short: number };

export type Allocation = {
  /** Sold unit → the pair that serves it. */
  served: Map<string, string>;
  /** Sold units that need a pair from the shelves and found none. */
  short: Set<string>;
  /** Per barcode: pairs counted present, pairs used up by unrecorded sales, units served, units short. */
  products: Map<string, ProductStock>;
};

/** Nothing bought for them: the shelf is their only source. */
const NEEDS_SHELF: readonly UnitState[] = ["ORDERED", "IN_STOCK"];
/** The pair is in someone's hands: never short, and it only takes the pair reserved for its line. */
const IN_HAND: readonly UnitState[] = ["PICKED", "PACKED"];

const DAY = 86_400_000;
const oldestFirst = (a: SoldUnit, b: SoldUnit) => a.orderedAt.getTime() - b.orderedAt.getTime() || a.channel.localeCompare(b.channel) || a.lineRef.localeCompare(b.lineRef) || a.unitIndex - b.unitIndex;
const time = (d: Date | null) => (d ? d.getTime() : 0);

export function allocateShelf(sold: SoldUnit[], shelf: Pick<Shelf, "pairs" | "gone">): Allocation {
  const out: Allocation = { served: new Map(), short: new Set(), products: new Map() };
  const product = (key: string) => {
    let p = out.products.get(key);
    if (!p) out.products.set(key, (p = { present: 0, gone: 0, served: 0, short: 0 }));
    return p;
  };

  const free = new Map<string, ShelfPair[]>();
  const held = new Map<string, ShelfPair[]>();
  for (const pair of shelf.pairs) {
    const key = gtinCodeKey(pair.gtin);
    if (!key) continue;
    product(key).present += 1;
    if (pair.heldBy) held.set(pair.heldBy, [...(held.get(pair.heldBy) ?? []), pair]);
    else free.set(key, [...(free.get(key) ?? []), pair]);
  }
  // The order the shipping side hands pairs out in (lib/warehouse/pairChoice): cheapest first, our own pair on a tie,
  // then the earliest received. Pairs that carry no price or owner (old callers) keep the first in, first out order.
  const rankable = (p: ShelfPair) => ({ unitId: p.unitId, ownerKind: p.ownerKind ?? "OWN", validatedPrice: p.priceChf ?? null, receivedAt: p.receivedAt });
  for (const list of free.values()) list.sort((a, b) => comparePairs(rankable(a), rankable(b)));

  // Sales that left without their pair: each uses up one pair that was here when it was ordered (the order
  // date has no hour on some channels, hence the day of grace).
  for (const sale of [...shelf.gone].sort((a, b) => a.orderedAt.getTime() - b.orderedAt.getTime())) {
    const key = gtinCodeKey(sale.gtin);
    const list = key ? free.get(key) : undefined;
    if (!key || !list?.length) continue;
    const at = list.findIndex((p) => time(p.receivedAt) <= sale.orderedAt.getTime() + DAY);
    if (at < 0) continue;
    list.splice(at, 1);
    product(key).gone += 1;
  }

  const waiting = sold.filter((u) => NEEDS_SHELF.includes(u.state as UnitState) || IN_HAND.includes(u.state as UnitState)).sort(oldestFirst);

  // Reserved pairs first: they are promised.
  for (const [line, pairs] of held) {
    const units = waiting.filter((u) => `${u.channel}:${u.lineRef}` === line).sort((a, b) => a.unitIndex - b.unitIndex);
    for (const u of units) {
      const pair = pairs.shift();
      if (!pair) break;
      out.served.set(u.id, pair.unitId);
      const key = gtinCodeKey(pair.gtin);
      if (key) product(key).served += 1;
    }
  }

  // Then the free pairs, oldest order first.
  for (const u of waiting) {
    if (out.served.has(u.id) || !NEEDS_SHELF.includes(u.state as UnitState)) continue;
    const key = gtinCodeKey(u.gtin);
    const pair = key ? free.get(key)?.shift() : undefined;
    if (pair) {
      out.served.set(u.id, pair.unitId);
      product(key!).served += 1;
    } else {
      out.short.add(u.id);
      if (key) product(key).short += 1;
    }
  }
  return out;
}

/** Same article and size: the barcode when there is one, the words otherwise. */
export function productKey(u: Pick<BookUnit, "gtin" | "productName" | "sizeLabel">): string {
  const key = gtinCodeKey(u.gtin);
  if (key) return `g:${key}`;
  return `n:${String(u.productName ?? "").trim().toLowerCase()}|${String(u.sizeLabel ?? "").trim().toLowerCase()}`;
}
