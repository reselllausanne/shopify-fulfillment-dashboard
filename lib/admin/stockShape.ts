/**
 * The shape of the owner's stock overview and its pure helpers, without any database import: the home page runs
 * in the browser and reads these; lib/admin/stockOverview.ts fills them on the server.
 */

export type GalaxusStateCount = { state: string; barcodes: number; pairs: number };

export type StockOverview = {
  at: string;
  present: { own: number; partner: number };
  /** null: the catalogue table is absent or never filled (the pass did not run yet). */
  galaxus: { states: GalaxusStateCount[]; checkedAt: string | null; topReason: string | null } | null;
  sold: { own7: number; own30: number; partner7: number; partner30: number; ownRevenue30Chf: number };
};

/** Pairs Galaxus sells, and pairs it does not, from the state counts. */
export function galaxusSplit(states: GalaxusStateCount[] | null | undefined): { live: number; notLive: number } {
  let live = 0;
  let notLive = 0;
  for (const s of states ?? []) {
    if (s.state === "LIVE") live += s.pairs;
    else notLive += s.pairs;
  }
  return { live, notLive };
}
