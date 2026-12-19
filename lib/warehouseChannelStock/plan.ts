import { gtinKey, ownerBlocker, pairPrice, physicalBlocker, rankSellablePairs } from "@/lib/warehouse/pairChoice";
import type { SellablePolicy } from "./config";

/**
 * From the pairs on the shelves to what a sales channel may show. PURE: no database, no network.
 *
 * One pair counts once, under ONE barcode. An article that answers to several barcodes (UPC and EAN of the same
 * variant) is published under the first one the catalogue knows, never under two: two offers for one pair is a
 * double sale.
 *
 * The price published for a barcode is the price of the pair that will sell: the one lib/warehouse/pairChoice ranks
 * first (cheapest sellable pair, own or depositor; tie: our own, then the earliest received). The shipping side
 * hands out its pairs with the same function, so the price shown and the pair shipped are always the same pair.
 */

/** 0196… and 196… designate the same article: compare on the digits without leading zeros. */
export { gtinKey };

export type MirrorUnit = {
  unitId: string;
  itemId: string;
  /** ACTIVE | PROVISIONAL | MERGED */
  itemStatus: string;
  gtin: string | null;
  aliasGtins: string[];
  name: string;
  brand: string | null;
  sizeLabel: string | null;
  /** OWN | PARTNER | UNKNOWN */
  ownerKind: string;
  partnerKey: string | null;
  presence: string;
  qcState: string;
  saleState: string;
  condition: string;
  boxCondition: string;
  siteCode: string | null;
  /** An ACTIVE reservation for an order line. */
  reserved: boolean;
  /** Validated public price of this pair (CHF), when someone set one. A depositor sets any price he wants. */
  validatedPrice: number | null;
  /** The depositor's Partner row is active (false for an own pair). */
  partnerActive: boolean;
  /** An ACTIVE deposit agreement exists for the depositor (false for an own pair). */
  agreementActive: boolean;
  /** When the pair was received (ISO): the tie-break between two pairs of the same price. */
  receivedAt: string | null;
};

export const SKIP_REASONS = {
  NOT_PRESENT: "pas sur place",
  RESERVED: "réservée pour une commande",
  QC_PENDING: "contrôle non validé",
  QUARANTINE: "en quarantaine",
  SALE_BLOCKED: "vente bloquée",
  OWN_NO_SALE_RIGHT: "stock propre sans « Vente autorisée » (mode strict)",
  PARTNER_INACTIVE: "déposant désactivé",
  PARTNER_NO_AGREEMENT: "déposant : pas d'accord de dépôt actif",
  PARTNER_NO_PRICE: "déposant : pas de prix saisi",
  OWNER_UNKNOWN: "propriétaire à confirmer",
  NOT_NEW: "état : pas neuve",
  BOX: "boîte abîmée ou absente",
  ITEM_PROVISIONAL: "variante provisoire à confirmer",
  NO_GTIN: "sans code-barres",
  SITE: "site hors livraison 2 jours",
} as const;
export type SkipReason = keyof typeof SKIP_REASONS;

/**
 * Why this pair is not offered, or null when it may be. The first reason that applies, most physical first.
 * « May be sold » is lib/warehouse/pairChoice (present, controlled, not blocked; a depositor pair also needs an
 * active partner, an ACTIVE agreement and a price: no per-pair sale right); the rest is what this channel asks of an offer.
 */
export function unitSkipReason(u: MirrorUnit, policy: SellablePolicy): SkipReason | null {
  if (u.presence !== "PRESENT") return "NOT_PRESENT";
  if (u.reserved) return "RESERVED";
  const physical = physicalBlocker(u);
  if (physical) return physical;
  if (u.itemStatus !== "ACTIVE") return "ITEM_PROVISIONAL";
  if (!gtinKey(u.gtin) && !u.aliasGtins.some((g) => gtinKey(g))) return "NO_GTIN";
  if (u.condition !== "NEW") return "NOT_NEW";
  if (u.boxCondition === "DAMAGED" || u.boxCondition === "MISSING") return "BOX";
  if (policy.sites.length && !policy.sites.includes(String(u.siteCode ?? "").toUpperCase())) return "SITE";
  return ownerBlocker(u, { strictOwnSaleRight: policy.strictSaleRight });
}

/** An open order line of any channel, and how many of its pairs already have a reserved pair of ours. */
export type DemandLine = { gtin: string | null; units: number; reservedUnits: number };

/** Pairs to hold back per barcode: ordered, not bought elsewhere, no pair reserved yet. */
export function demandByGtinKey(lines: DemandLine[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) {
    const k = gtinKey(l.gtin);
    const open = Math.max(0, Math.trunc(l.units) - Math.max(0, Math.trunc(l.reservedUnits)));
    if (k && open > 0) out.set(k, (out.get(k) ?? 0) + open);
  }
  return out;
}

export type MirrorRow = {
  gtinKey: string;
  /** The barcode as the article stores it. */
  gtin: string;
  name: string;
  sizeLabel: string | null;
  /** Pairs that may be sold, on the shelf. */
  onHand: number;
  /** Of those, held back for an order already placed. */
  held: number;
  /** What the channel may show: onHand − held. */
  qty: number;
  ownQty: number;
  partnerQty: number;
  /** Price of the pair that sells next (the cheapest sellable one, see pairChoice); null = the catalogue price applies. */
  priceChf: number | null;
  priceSource: "WAREHOUSE_PRICE" | "CATALOG";
  /** The pair that sells next, whose price this is. Null when nothing is left to sell. */
  nextUnitId: string | null;
  /** Who owns that pair: "OWN" or the depositor key (NER, TONY…). Null when nothing is left to sell. */
  nextOwner: string | null;
  /** False when no catalogue entry is known for any barcode of the article (when the catalogue was asked). */
  inCatalog: boolean | null;
  unitIds: string[];
};

export type SkippedUnit = {
  unitId: string;
  gtin: string | null;
  name: string;
  sizeLabel: string | null;
  owner: string;
  reason: SkipReason;
};

export type MirrorPlan = {
  rows: MirrorRow[];
  skipped: SkippedUnit[];
  totals: {
    units: number;
    sellableUnits: number;
    publishedUnits: number;
    heldUnits: number;
    skippedUnits: number;
    skippedByReason: Partial<Record<SkipReason, number>>;
    rows: number;
    rowsNotInCatalog: number;
    unitsNotInCatalog: number;
  };
};

export function planWarehouseChannelStock(input: {
  units: MirrorUnit[];
  policy: SellablePolicy;
  /** Open demand per barcode key (demandByGtinKey). */
  demand?: Map<string, number>;
  /** Barcode keys the channel catalogue knows; null/undefined = not asked. */
  catalogKeys?: Set<string> | null;
  /**
   * Catalogue price (CHF) per barcode key, for our own pairs that have no validated price: the final price the feed
   * publishes for the elected offer (catalogPrice.ts loadCatalogPrices, one read per batch). A barcode absent from
   * the map has no known price: an own pair without a validated price then ranks AFTER every priced pair (we do not
   * sell blind) and, if it is the only one, goes out at « the catalogue price » (priceChf null).
   */
  catalogPrices?: Map<string, number> | null;
}): MirrorPlan {
  const demand = input.demand ?? new Map<string, number>();
  const catalog = input.catalogKeys ?? null;
  const skipped: SkippedUnit[] = [];
  const skippedByReason: Partial<Record<SkipReason, number>> = {};

  type Group = { item: MirrorUnit; keys: string[]; units: MirrorUnit[] };
  type Row = MirrorRow & { allKeys: Set<string>; units: MirrorUnit[] };
  const byItem = new Map<string, Group>();
  for (const u of input.units) {
    const reason = unitSkipReason(u, input.policy);
    if (reason) {
      skipped.push({
        unitId: u.unitId,
        gtin: u.gtin,
        name: u.name,
        sizeLabel: u.sizeLabel,
        owner: u.ownerKind === "OWN" ? "Stock propre" : (u.partnerKey ?? "Déposant"),
        reason,
      });
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
      continue;
    }
    let g = byItem.get(u.itemId);
    if (!g) {
      const keys = [...new Set([u.gtin, ...u.aliasGtins].map(gtinKey).filter(Boolean))];
      byItem.set(u.itemId, (g = { item: u, keys, units: [] }));
    }
    g.units.push(u);
  }

  const rows = new Map<string, Row>();
  for (const g of byItem.values()) {
    // The primary barcode first; another one only when the catalogue knows it and not the primary.
    const chosen = (catalog && g.keys.find((k) => catalog.has(k))) || g.keys[0];
    const display = [g.item.gtin, ...g.item.aliasGtins].find((x) => gtinKey(x) === chosen) ?? chosen;
    let row = rows.get(chosen);
    if (!row) {
      row = {
        gtinKey: chosen,
        gtin: String(display),
        name: g.item.name,
        sizeLabel: g.item.sizeLabel,
        onHand: 0,
        held: 0,
        qty: 0,
        ownQty: 0,
        partnerQty: 0,
        priceChf: null,
        priceSource: "CATALOG",
        nextUnitId: null,
        nextOwner: null,
        inCatalog: catalog ? catalog.has(chosen) : null,
        unitIds: [],
        allKeys: new Set(),
        units: [],
      };
      rows.set(chosen, row);
    }
    for (const k of g.keys) row.allKeys.add(k);
    for (const u of g.units) {
      row.onHand += 1;
      if (u.ownerKind === "OWN") row.ownQty += 1;
      else row.partnerQty += 1;
      row.unitIds.push(u.unitId);
      row.units.push(u);
    }
  }

  // An order for any barcode of the article holds one of its pairs. A barcode's demand is spent once.
  const left = new Map(demand);
  const out: MirrorRow[] = [];
  for (const row of [...rows.values()].sort((a, b) => a.gtinKey.localeCompare(b.gtinKey))) {
    let held = 0;
    for (const k of row.allKeys) {
      const want = left.get(k) ?? 0;
      const take = Math.min(want, row.onHand - held);
      if (take > 0) {
        held += take;
        left.set(k, want - take);
      }
    }
    // The pairs held back go to the orders already placed, cheapest first (the shipping side hands them out in the
    // same order): the next pair to sell is the one after them.
    // Nothing left to sell (every pair held): the price stays that of the cheapest pair, so a new order changes nothing.
    let catalogPriceChf: number | undefined;
    for (const k of [row.gtinKey, ...row.allKeys]) {
      catalogPriceChf = input.catalogPrices?.get(k);
      if (catalogPriceChf != null) break;
    }
    const ranked = rankSellablePairs(row.gtin, row.units, { catalogPriceChf });
    const next = ranked.length ? ranked[held < ranked.length ? held : 0] : null;
    const price = next ? pairPrice(next, catalogPriceChf) : null;
    const { allKeys: _allKeys, units: _units, ...plain } = row;
    out.push({
      ...plain,
      held,
      qty: row.onHand - held,
      priceChf: next && price?.source === "VALIDATED" ? price.priceChf : null,
      priceSource: next && price?.source === "VALIDATED" ? "WAREHOUSE_PRICE" : "CATALOG",
      nextUnitId: held < row.onHand ? (next?.unitId ?? null) : null,
      nextOwner: held < row.onHand && next ? ownerLabel(next) : null,
      unitIds: [...row.unitIds].sort(),
    });
  }

  const sellableUnits = out.reduce((n, r) => n + r.onHand, 0);
  const notInCatalog = out.filter((r) => r.inCatalog === false);
  return {
    rows: out,
    skipped,
    totals: {
      units: input.units.length,
      sellableUnits,
      publishedUnits: out.reduce((n, r) => n + r.qty, 0),
      heldUnits: out.reduce((n, r) => n + r.held, 0),
      skippedUnits: skipped.length,
      skippedByReason,
      rows: out.length,
      rowsNotInCatalog: notInCatalog.length,
      unitsNotInCatalog: notInCatalog.reduce((n, r) => n + r.onHand, 0),
    },
  };
}

/** What is stored per barcode, and what the last pass must change. */
export type StoredRow = {
  gtinKey: string;
  gtin: string;
  name: string;
  sizeLabel: string | null;
  onHand: number;
  held: number;
  qty: number;
  ownQty: number;
  partnerQty: number;
  priceChf: number | null;
  priceSource: string;
  /** "OWN" or the depositor key of the pair that sells next; null when nothing is left. */
  nextOwner?: string | null;
};

/** The owner as the channel may name it: our own stock, or the depositor's key. */
export const ownerLabel = (u: { ownerKind: string; partnerKey: string | null }): string =>
  u.ownerKind === "OWN" ? "OWN" : String(u.partnerKey ?? "PARTNER").toUpperCase();

const sameMoney = (a: number | null, b: number | null) => (a == null || b == null ? a == b : Math.abs(a - b) < 0.005);

/**
 * Rows to write and barcodes whose channel offer changes. A barcode that no longer has a pair is kept at zero
 * (never deleted): the warehouse saying "none left" must win over an older count elsewhere.
 */
export function diffMirrorRows(
  current: StoredRow[],
  next: MirrorRow[]
): {
  upserts: StoredRow[];
  /** Barcodes whose quantity or price the channel must learn. */
  channelChanged: string[];
  /** Of those, the ones whose price file row changes too: listed or delisted (the delivery route), or repriced. */
  offerChanged: string[];
} {
  const before = new Map(current.map((r) => [r.gtinKey, r]));
  const upserts: StoredRow[] = [];
  const channelChanged: string[] = [];
  const offerChanged: string[] = [];
  const seen = new Set<string>();
  const consider = (n: StoredRow) => {
    const b = before.get(n.gtinKey);
    const priceSame = b != null && sameMoney(b.priceChf, n.priceChf);
    const offerSame = b != null && b.qty === n.qty && priceSame;
    const same =
      offerSame && b.onHand === n.onHand && b.held === n.held && b.ownQty === n.ownQty && b.partnerQty === n.partnerQty &&
      b.priceSource === n.priceSource && b.gtin === n.gtin && b.name === n.name && (b.sizeLabel ?? null) === (n.sizeLabel ?? null) &&
      (b.nextOwner ?? null) === (n.nextOwner ?? null);
    if (!same) upserts.push(n);
    // A row born at zero changes nothing for the channel.
    if (offerSame || (b == null && n.qty === 0)) return;
    channelChanged.push(n.gtinKey);
    if ((b?.qty ?? 0) > 0 !== n.qty > 0 || (n.qty > 0 && !priceSame)) offerChanged.push(n.gtinKey);
  };
  for (const r of next) {
    seen.add(r.gtinKey);
    consider({
      gtinKey: r.gtinKey, gtin: r.gtin, name: r.name, sizeLabel: r.sizeLabel, onHand: r.onHand, held: r.held, qty: r.qty,
      ownQty: r.ownQty, partnerQty: r.partnerQty, priceChf: r.priceChf, priceSource: r.priceSource, nextOwner: r.nextOwner,
    });
  }
  for (const b of current) {
    if (seen.has(b.gtinKey)) continue;
    if (b.onHand === 0 && b.qty === 0 && b.held === 0) continue;
    consider({ ...b, onHand: 0, held: 0, qty: 0, ownQty: 0, partnerQty: 0, priceChf: null, priceSource: "CATALOG", nextOwner: null });
  }
  return { upserts, channelChanged, offerChanged };
}
