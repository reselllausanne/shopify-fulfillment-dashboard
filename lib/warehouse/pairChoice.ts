/**
 * Which pair sells for a barcode, and at what price. PURE: no database, no network, no import.
 *
 * ONE function decides, and both sides use it, so a channel never shows the price of one pair while another
 * leaves the shelf:
 *   - the channel mirror (lib/warehouseChannelStock/plan.ts) publishes the price of the pair this function ranks first;
 *   - the sale side (lib/warehouse/sales.ts listSaleCandidates, the shipping board, the reservation gesture) hands out
 *     the pair this function ranks first.
 *
 * Rules (decided by the owner, 2026-12-10):
 *   1. A depositor sets any price he wants. Every accepted depositor (partner active + deposit agreement ACTIVE) may
 *      sell all his pairs: no per-pair sale authorisation. A depositor pair is sellable when it is present, its
 *      control is passed (not failed, not pending), it is not blocked (the explicit exclusion: failed control, pair
 *      withdrawn), the partner is active, an agreement is ACTIVE and the partner entered a price above zero.
 *      "Stockage seul" no longer keeps a depositor pair out. An own pair is unchanged: present, controlled, not blocked.
 *   2. For one barcode, the pair that sells is the CHEAPEST sellable one, own or depositor. Tie: our own pair first,
 *      then the earliest received (then the pair id, so the answer never depends on the order of the input).
 *   3. A pair already reserved for an order is never ranked again: the reservation freezes its price
 *      (frozenSaleTerms) and the pair stays with its order.
 *   4. The price of an own pair: the one a person validated, else the catalogue price the channel feed uses (the
 *      final price of the elected offer, see galaxus/exports/offerRowPrice.ts). Callers read it once per barcode batch
 *      and hand it in as `catalogPriceChf`. An own pair with NO known price (no validated price, no catalogue price)
 *      ranks AFTER every pair that has one: we never sell blind, a depositor's priced pair goes first. It is still
 *      sellable when it is the only pair (priceChf null, « the catalogue price » applies).
 */

/** 0196… and 196… designate the same article: compare on the digits without leading zeros. */
export function gtinKey(value: string | null | undefined): string {
  return String(value ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

/** What the choice needs to know about one pair. A MirrorUnit and a SaleCandidate both carry it. */
export type PairFacts = {
  unitId: string;
  /** The barcode (any spelling) and the other barcodes the article answers to. */
  gtin: string | null;
  aliasGtins?: string[];
  /** OWN | PARTNER | UNKNOWN */
  ownerKind: string;
  /** PRESENT | IN_TRANSIT | THIRD_PARTY | MISSING | OUT */
  presence: string;
  /** PENDING | PASSED | QUARANTINE */
  qcState: string;
  /** STORAGE_ONLY | SALE_AUTHORIZED | BLOCKED. Only BLOCKED keeps a pair out. */
  saleState: string;
  /** The depositor's Partner row is active (meaningless for an own pair). */
  partnerActive: boolean;
  /** An ACTIVE deposit agreement exists for the depositor. */
  agreementActive: boolean;
  /** The validated price in CHF (> 0), or null when nobody entered one. */
  validatedPrice: number | null;
  receivedAt: string | number | Date | null;
  /**
   * The catalogue price (CHF) of this pair's barcode, as the feed publishes it. Only an own pair without a validated
   * price falls back on it. Absent / null = unknown. Callers that rank one barcode may pass it as a parameter instead.
   */
  catalogPriceChf?: number | null;
};

export type PairBlocker =
  | "NOT_PRESENT"
  | "QUARANTINE"
  | "QC_PENDING"
  | "SALE_BLOCKED"
  | "OWN_NO_SALE_RIGHT"
  | "OWNER_UNKNOWN"
  | "PARTNER_INACTIVE"
  | "PARTNER_NO_AGREEMENT"
  | "PARTNER_NO_PRICE";

const usable = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** Present, controlled, not blocked: what any pair needs, whoever owns it. */
export function physicalBlocker(f: Pick<PairFacts, "presence" | "qcState" | "saleState">): PairBlocker | null {
  if (f.presence !== "PRESENT") return "NOT_PRESENT";
  if (f.qcState === "QUARANTINE") return "QUARANTINE";
  if (f.qcState !== "PASSED") return "QC_PENDING";
  if (f.saleState === "BLOCKED") return "SALE_BLOCKED";
  return null;
}

/** Everything that keeps an accepted-depositor pair out besides the physical checks, all of it (not only the first). */
export function depositorGaps(f: Pick<PairFacts, "ownerKind" | "partnerActive" | "agreementActive" | "validatedPrice">): PairBlocker[] {
  if (f.ownerKind !== "PARTNER") return [];
  const gaps: PairBlocker[] = [];
  if (!f.partnerActive) gaps.push("PARTNER_INACTIVE");
  if (!f.agreementActive) gaps.push("PARTNER_NO_AGREEMENT");
  if (!usable(f.validatedPrice)) gaps.push("PARTNER_NO_PRICE");
  return gaps;
}

/**
 * Who owns the pair and what that allows. `strictOwnSaleRight` (a channel policy, default off) also asks an own pair
 * for « Vente autorisée »; a depositor's pair never does.
 */
export function ownerBlocker(
  f: Pick<PairFacts, "ownerKind" | "saleState" | "partnerActive" | "agreementActive" | "validatedPrice">,
  opts: { strictOwnSaleRight?: boolean } = {}
): PairBlocker | null {
  if (f.ownerKind === "OWN") return opts.strictOwnSaleRight && f.saleState !== "SALE_AUTHORIZED" ? "OWN_NO_SALE_RIGHT" : null;
  if (f.ownerKind !== "PARTNER") return "OWNER_UNKNOWN";
  return depositorGaps(f)[0] ?? null;
}

/** Why this pair cannot be sold, or null when it can. The first reason that applies, most physical first. */
export function pairSaleBlocker(f: PairFacts, opts: { strictOwnSaleRight?: boolean } = {}): PairBlocker | null {
  return physicalBlocker(f) ?? ownerBlocker(f, opts);
}

export const isSellablePair = (f: PairFacts, opts: { strictOwnSaleRight?: boolean } = {}): boolean => pairSaleBlocker(f, opts) === null;

/** What a pair sells for: the validated price, else the catalogue price when it is known, else « the catalogue » (unknown). */
export type PairPrice = { priceChf: number | null; source: "VALIDATED" | "CATALOG" };

export function pairPrice(f: Pick<PairFacts, "validatedPrice" | "catalogPriceChf">, catalogPriceChf?: number | null): PairPrice {
  if (usable(f.validatedPrice)) return { priceChf: f.validatedPrice, source: "VALIDATED" };
  const catalog = catalogPriceChf ?? f.catalogPriceChf;
  return { priceChf: usable(catalog) ? catalog : null, source: "CATALOG" };
}

const centimes = (chf: number) => Math.round(chf * 100);
const timeOf = (d: PairFacts["receivedAt"]): number => {
  if (d == null) return 0;
  const t = d instanceof Date ? d.getTime() : typeof d === "number" ? d : Date.parse(d);
  return Number.isFinite(t) ? t : 0;
};

/**
 * The number a pair is ranked on, in centimes. A pair with no known price at all (an own pair with no validated price
 * and no catalogue price) ranks after every priced pair: we do not sell blind (see rule 4).
 */
function rankPrice(f: Pick<PairFacts, "validatedPrice" | "catalogPriceChf" | "ownerKind">, catalogPriceChf?: number | null): number {
  // The catalogue price is the fallback of OUR pairs only: a depositor's price is the one he entered.
  const own = f.ownerKind === "OWN";
  const { priceChf } = pairPrice({ validatedPrice: f.validatedPrice, catalogPriceChf: own ? f.catalogPriceChf : null }, own ? catalogPriceChf : null);
  return priceChf == null ? Number.POSITIVE_INFINITY : centimes(priceChf);
}

type Rankable = Pick<PairFacts, "unitId" | "ownerKind" | "validatedPrice" | "receivedAt" | "catalogPriceChf">;

/** Cheapest first; tie: our own pair, then the earliest received, then the id. A pair with no known price goes last. */
export function comparePairs(a: Rankable, b: Rankable, catalogPriceChf?: number | null): number {
  const pa = rankPrice(a, catalogPriceChf);
  const pb = rankPrice(b, catalogPriceChf);
  if (pa !== pb) return pa < pb ? -1 : 1;
  const own = Number(b.ownerKind === "OWN") - Number(a.ownerKind === "OWN");
  if (own !== 0) return own;
  const t = timeOf(a.receivedAt) - timeOf(b.receivedAt);
  if (t !== 0) return t;
  return a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0;
}

/** Does this pair answer to this barcode (any of its spellings)? */
export function pairHasGtin(f: Pick<PairFacts, "gtin" | "aliasGtins">, gtin: string | null | undefined): boolean {
  const key = gtinKey(gtin);
  if (!key) return false;
  return [f.gtin, ...(f.aliasGtins ?? [])].some((g) => gtinKey(g) === key);
}

/** The sellable pairs of this barcode, in the order they sell: cheapest first. */
export function rankSellablePairs<T extends PairFacts>(
  gtin: string | null | undefined,
  pairs: T[],
  opts: { strictOwnSaleRight?: boolean; catalogPriceChf?: number | null } = {}
): T[] {
  return pairs
    .filter((p) => pairHasGtin(p, gtin) && isSellablePair(p, opts))
    .sort((a, b) => comparePairs(a, b, opts.catalogPriceChf));
}

/** THE pair that sells for this barcode: the published price and the reservation both come from here. */
export function bestSellablePair<T extends PairFacts>(
  gtin: string | null | undefined,
  pairs: T[],
  opts: { strictOwnSaleRight?: boolean; catalogPriceChf?: number | null } = {}
): T | null {
  return rankSellablePairs(gtin, pairs, opts)[0] ?? null;
}

/**
 * Sale terms frozen on the reservation, for the payouts. Written once when the pair is reserved and never
 * recomputed: a cheaper pair that shows up later does not replace this one (the pair stays with its order).
 *   priceChf / priceSource  what the reserved pair sells for (the depositor's price; an own pair's validated price)
 *   priceAtAllocation       the validated price row itself (public price, seller net, fees)
 *   linePriceChf            what the channel charged for the order line, when the caller knows it
 * What the caller put in `terms` is kept, except for the keys frozen here.
 */
export function frozenSaleTerms(input: {
  pair: Pick<PairFacts, "ownerKind" | "saleState" | "validatedPrice" | "catalogPriceChf"> & { ownerPartnerId?: string | null };
  priceRow: unknown;
  catalogPriceChf?: number | null;
  linePriceChf?: number | null;
  terms?: Record<string, unknown> | null;
}): Record<string, unknown> {
  const { priceChf, source } = pairPrice(input.pair, input.catalogPriceChf);
  return {
    ...(input.terms ?? {}),
    priceAtAllocation: input.priceRow ?? null,
    priceChf,
    priceSource: source,
    linePriceChf: usable(input.linePriceChf) ? input.linePriceChf : null,
    ownerKind: input.pair.ownerKind,
    ownerPartnerId: input.pair.ownerPartnerId ?? null,
    saleStateAtAllocation: input.pair.saleState,
  };
}
