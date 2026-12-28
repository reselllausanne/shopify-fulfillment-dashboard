import type { PrismaClient } from "@prisma/client";
import { isScrapedStockStale, supplierStockMaxAgeDaysFor } from "@/inventory/availableStock";
import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { SCRAPER_SUPPLIER_KEYS } from "@/inventory/supplierStock/types";
import {
  CHANNEL_ECONOMICS,
  MARGIN_RULE_TEXT,
  PURCHASE_RULE_TEXT,
  describeChannelEconomics,
  netMargin,
  netSale,
  purchaseCost,
  readLandedNote,
  saleChannelOf,
  supplierKeyOf,
  type MarginBreakdown,
  type NetSale,
  type PurchaseCost,
  type SaleChannel,
} from "@/lib/profitability";
import { goatUrl } from "@/lib/stockxBuyer/goatWatch";
import { goatUsesFor, rowWithoutGoat } from "@/pckt/goatPrices";
import { gtinKey, parseSize, sizeMatch } from "./buyElsewhere";
import { CHANNEL_LABEL, CHANNELS, type Channel } from "./types";

/**
 * « Meilleure source »: for one sold unit (or one barcode), every supplier we know that has the pair in stock,
 * cheapest first, with what it saves against StockX and the net margin the sale keeps (lib/profitability.ts).
 * Read-only: nothing is bought, written or sent. A person opens the offer, checks and buys.
 *
 * Every read is bounded and goes through an index: the order book unit (primary key, or channel + line + unit),
 * its sale line (primary key, or OrderMatch.shopifyLineItemId which is unique), the buyer's last verdict on the
 * unit (BuyerLineVerdict lineKey + decidedAt), VariantMapping and SupplierVariant by barcode (gtin index, every
 * 8/12/13/14-digit spelling) or by supplierVariantId (unique), the partners' names (unique key). Never a text
 * search: SupplierVariant holds millions of rows.
 */

export type StockxLane = "standard" | "express" | "expedited";

export const LANE_LABEL: Record<StockxLane, string> = {
  standard: "standard",
  express: "express vendeur",
  expedited: "express",
};

/** A price older than this is shown as old (StockX asks move every day). */
export const STALE_AFTER_MS = 48 * 3_600_000;
/** The buyer's live StockX checkout total leads the reference while it is younger than this. */
export const LIVE_MAX_AGE_MS = 72 * 3_600_000;
export const MAX_MAPPINGS = 50;
export const MAX_ROWS = 100;

const SUPPLIER_LABELS: Record<string, string> = {
  stx: "StockX",
  goat: "GOAT",
  ner: "NER",
  gld: "Golden",
  golden: "Golden",
  trm: "Turum",
  wel: "WellPlayed",
  bwz: "Baby-Walz",
  fan: "FantasyWelt",
  haw: "Hawk",
  exl: "Ex Libris",
  tus: "The Uncommon Shop",
  alt: "Alternate",
  ven: "Venova",
  wrk: "Warenkontor",
  rei: "Reichelt",
};

export type SupplierRow = {
  id: string;
  supplierVariantId: string;
  providerKey: string | null;
  gtin: string | null;
  price: unknown;
  stock: number;
  sizeRaw: string | null;
  sizeNormalized: string | null;
  supplierBrand: string | null;
  supplierProductName: string | null;
  manualLock: boolean | null;
  manualStock: number | null;
  manualNote: string | null;
  deliveryType: string | null;
  standardBuyPrice: unknown;
  expressBuyPrice: unknown;
  lastSyncAt: Date | string | null;
  updatedAt: Date | string | null;
  /** Found under another barcode of the same model and size (KickDB), not under the line's own. */
  otherBarcode?: boolean;
  /** The page of the offer, when the row knows it (GOAT). */
  offerUrl?: string | null;
};

export type BestSourceOffer = {
  /** SupplierVariant id + StockX lane: unique in one answer. */
  key: string;
  supplierKey: string;
  supplier: string;
  lane: StockxLane | null;
  laneLabel: string | null;
  stock: number;
  cost: PurchaseCost;
  /** Purchase + shipping to us + customs: what is compared. */
  costChf: number;
  /** StockX reference − this offer. Positive: cheaper than StockX. Null without a StockX price. */
  savingsChf: number | null;
  margin: MarginBreakdown | null;
  sizeSeen: string | null;
  /** true: the supplier's size names ours; false: clearly another size; null: cannot tell. */
  sizeMatches: boolean | null;
  /** StockX lanes: does it arrive in time for an express order? Null for other suppliers (unknown). */
  fitsExpress: boolean | null;
  productName: string | null;
  url: string | null;
  seenAt: string | null;
  stale: boolean;
  /** Found under another barcode of the same model and size (KickDB): check the pair before buying. */
  otherBarcode?: boolean;
};

export type StockxReference = { chf: number; source: "LIVE" | "CATALOG"; lane: StockxLane | null; checkedAt: string | null };

export type BookLine = {
  unitId: string;
  channel: Channel;
  orderRef: string;
  lineRef: string;
  unitIndex: number;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  express: boolean;
  state: string;
};

export type SaleFacts = { channel: SaleChannel; saleChf: number | null; source: string | null; express: boolean };

export type StockxLive = { lanes: Partial<Record<StockxLane, number>>; cheapestChf: number | null; chosenLane: StockxLane | null; checkedAt: string | null };

export type BestSourceResult = {
  ok: true;
  at: string;
  gtin: string | null;
  size: string | null;
  line: { unitId: string; channel: Channel; channelLabel: string; orderRef: string; productName: string; sizeLabel: string | null; express: boolean } | null;
  sale: { channel: SaleChannel; channelLabel: string; basis: "TTC" | "HT"; saleChf: number | null; source: string | null; net: NetSale | null } | null;
  stockx: StockxReference | null;
  best: BestSourceOffer | null;
  /** Cheapest first. */
  offers: BestSourceOffer[];
  notes: string[];
  /** The rules behind the numbers, in the shop owner's words. */
  assumptions: string[];
};

export type BestSourceAnswer = BestSourceResult | { ok: false; status: number; error: string };

// ───────────────────────────── Pure helpers ─────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100;
const text = (v: unknown): string | null => String(v ?? "").trim() || null;
const positive = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const iso = (d: Date | string | null | undefined): string | null => {
  if (!d) return null;
  const t = new Date(d).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const ageMs = (at: string | null, now: Date) => (at ? now.getTime() - Date.parse(at) : Number.POSITIVE_INFINITY);

/** Every 8/12/13/14-digit spelling of a barcode, as SupplierVariant and VariantMapping may store it. */
export function gtinSpellings(gtin: string | null | undefined): string[] {
  const core = gtinKey(gtin);
  if (!core) return [];
  return [8, 12, 13, 14].filter((len) => len >= core.length).map((len) => core.padStart(len, "0"));
}

export function laneOfDeliveryType(deliveryType: string | null | undefined): StockxLane | null {
  const t = String(deliveryType ?? "").trim().toLowerCase();
  if (t === "standard") return "standard";
  if (t === "express_standard" || t === "express_shipped") return "express";
  if (t === "express_expedited") return "expedited";
  return null;
}

function laneOfLiveKey(key: string | null | undefined): StockxLane | null {
  const k = String(key ?? "").trim().toUpperCase();
  if (k === "STANDARD") return "standard";
  if (k === "EXPRESS") return "express";
  if (k === "EXPEDITED") return "expedited";
  return null;
}

/**
 * The StockX lanes one row can be bought on: standard (standardBuyPrice), expedited express, already at StockX
 * (expressBuyPrice), and the row's active lane when it is another one (express_standard: a seller may ship).
 */
export function stockxLanes(row: Pick<SupplierRow, "price" | "deliveryType" | "standardBuyPrice" | "expressBuyPrice">): Array<{ lane: StockxLane | null; priceChf: number }> {
  const lanes = new Map<StockxLane, number>();
  const standard = positive(row.standardBuyPrice);
  const express = positive(row.expressBuyPrice);
  if (standard != null) lanes.set("standard", standard);
  if (express != null) lanes.set("expedited", express);
  const active = positive(row.price);
  const activeLane = laneOfDeliveryType(row.deliveryType);
  if (active != null && activeLane && !lanes.has(activeLane)) lanes.set(activeLane, active);
  const out: Array<{ lane: StockxLane | null; priceChf: number }> = [...lanes].map(([lane, priceChf]) => ({ lane, priceChf }));
  if (!out.length && active != null) out.push({ lane: null, priceChf: active });
  return out;
}

/** Does this StockX lane arrive in time for an express order? Galaxus also counts the seller-ships lane as direct delivery. */
export function laneFitsExpress(lane: StockxLane | null, channel: SaleChannel | null): boolean | null {
  if (lane === "expedited") return true;
  if (lane === "express") return channel === "GALAXUS";
  if (lane === "standard") return false;
  return null;
}

/**
 * Does the supplier's size name ours? The barcode is the proof; this only catches a barcode mapped to another
 * size. False only when both are clearly shoe sizes of the same scale more than half a size apart, or two
 * different letter sizes; a bare small number may be a US size, so it never says false.
 */
export function sizeVerdict(ours: string | null | undefined, theirs: string | null | undefined): boolean | null {
  if (!text(ours) || !text(theirs)) return null;
  if (sizeMatch(ours, theirs)) return true;
  const a = parseSize(ours);
  const b = parseSize(theirs);
  if (!a || !b) return null;
  if (a.kind === "alpha" && b.kind === "alpha") return a.value === b.value;
  if (a.kind !== "num" || b.kind !== "num") return null;
  if ((a.scale ?? "EU") !== (b.scale ?? "EU") || a.value < 30 || b.value < 30) return null;
  return Math.abs(a.value - b.value) > 0.4 ? false : null;
}

export function supplierLabel(key: string, partnerNames?: Map<string, string>): string {
  return partnerNames?.get(key) ?? SUPPLIER_LABELS[key] ?? key.toUpperCase();
}

/** Cheapest first; at equal cost the deeper stock, then the fresher price. */
export function compareOffers(a: BestSourceOffer, b: BestSourceOffer): number {
  return a.costChf - b.costChf || b.stock - a.stock || (Date.parse(b.seenAt ?? "") || 0) - (Date.parse(a.seenAt ?? "") || 0);
}

/**
 * What StockX would cost for this unit: the buyer's live checkout total while it is fresh, else the catalogue
 * lanes, else an old live total. For an express order the lanes that arrive in time lead.
 */
export function stockxReference(offers: BestSourceOffer[], live: StockxLive | null, express: boolean, channel: SaleChannel | null, now: Date = new Date()): StockxReference | null {
  type Cand = { lane: StockxLane | null; chf: number; at: string | null };
  const pick = (cands: Cand[]): Cand | null => {
    if (!cands.length) return null;
    const fitting = express ? cands.filter((c) => laneFitsExpress(c.lane, channel) === true) : cands;
    const pool = fitting.length ? fitting : cands;
    return pool.reduce((a, b) => (b.chf < a.chf ? b : a));
  };
  const fromLive = (): StockxReference | null => {
    if (!live) return null;
    const lanes = Object.entries(live.lanes).map(([lane, chf]) => ({ lane: lane as StockxLane, chf: Number(chf), at: live.checkedAt }));
    const c = pick(lanes);
    if (c) return { chf: round2(c.chf), source: "LIVE", lane: c.lane, checkedAt: live.checkedAt };
    return live.cheapestChf != null ? { chf: round2(live.cheapestChf), source: "LIVE", lane: live.chosenLane, checkedAt: live.checkedAt } : null;
  };
  const liveRef = fromLive();
  if (liveRef && ageMs(liveRef.checkedAt, now) <= LIVE_MAX_AGE_MS) return liveRef;
  const catalog = pick(offers.filter((o) => o.supplierKey === "stx").map((o) => ({ lane: o.lane, chf: o.costChf, at: o.seenAt })));
  if (catalog) return { chf: round2(catalog.chf), source: "CATALOG", lane: catalog.lane, checkedAt: catalog.at };
  return liveRef;
}

/** The first offer that names our size and, for an express order, arrives in time; else the cheapest. */
export function pickBest(offers: BestSourceOffer[], express: boolean): BestSourceOffer | null {
  return offers.find((o) => o.sizeMatches !== false && (!express || o.fitsExpress !== false)) ?? offers[0] ?? null;
}

export function stockxLiveOf(v: { liveLanes: unknown; cheapestChf: unknown; chosenLane: string | null; decidedAt: Date | string } | null): StockxLive | null {
  if (!v) return null;
  const lanes: Partial<Record<StockxLane, number>> = {};
  if (v.liveLanes && typeof v.liveLanes === "object" && !Array.isArray(v.liveLanes)) {
    for (const [key, value] of Object.entries(v.liveLanes as Record<string, unknown>)) {
      const lane = laneOfLiveKey(key);
      const chf = positive(value);
      if (lane && chf != null && (lanes[lane] == null || chf < (lanes[lane] as number))) lanes[lane] = chf;
    }
  }
  const cheapest = positive(v.cheapestChf);
  if (!Object.keys(lanes).length && cheapest == null) return null;
  return { lanes, cheapestChf: cheapest, chosenLane: laneOfLiveKey(v.chosenLane), checkedAt: iso(v.decidedAt) };
}

export type BestSourceInput = {
  rows: SupplierRow[];
  gtin: string | null;
  sizeLabel: string | null;
  line: BookLine | null;
  sale: SaleFacts | null;
  live: StockxLive | null;
  /** Express order, when no line or sale says it. */
  express?: boolean;
  partnerNames?: Map<string, string>;
  now?: Date;
};

/** Pure: the supplier rows of one barcode → the ranked offers, the StockX reference, the margins. */
export function buildBestSource(input: BestSourceInput): BestSourceResult {
  const now = input.now ?? new Date();
  const channel = input.sale?.channel ?? (input.line ? saleChannelOf(input.line.channel) : null);
  const express = Boolean(input.sale?.express ?? input.line?.express ?? input.express);
  const saleChf = input.sale?.saleChf ?? null;
  const offers: BestSourceOffer[] = [];
  let lockedStockx = 0;
  let staleShops = 0;

  for (const row of input.rows) {
    const key = supplierKeyOf(row.supplierVariantId, row.providerKey) ?? "?";
    // Our own warehouse row (whs:<gtin>) is our shelf at our sale price, not a supplier to buy from.
    if (key === "whs") continue;
    const isStockx = key === "stx";
    // A StockX row locked by hand has a frozen ask count and price (inventory/manualLockStock.ts): no live offer.
    if (isStockx && row.manualLock) {
      lockedStockx += 1;
      continue;
    }
    // A scraped shop not read for longer than the stock rule allows (2 days, REI 8) has no stock anywhere in the
    // app (inventory/availableStock.ts, same rule as every feed): no offer here either. Killed scrapers fall out too.
    if (!row.manualLock && SCRAPER_SUPPLIER_KEYS.has(key) && isScrapedStockStale(row.lastSyncAt ? new Date(row.lastSyncAt) : null, now, supplierStockMaxAgeDaysFor(key))) {
      if (Number(row.stock) > 0) staleShops += 1;
      continue;
    }
    const raw = Math.max(0, Math.floor(Number(row.stock) || 0));
    const stock = isStockx ? raw : (resolveManualLockStock({ manualLock: row.manualLock, manualStock: row.manualStock, supplierVariantId: row.supplierVariantId, providerKey: row.providerKey }) ?? raw);
    if (!(stock > 0)) continue;
    const seenAt = iso(row.lastSyncAt ?? row.updatedAt);
    const sizeSeen = text(row.sizeNormalized) ?? text(row.sizeRaw);
    const url = isStockx ? null : (row.offerUrl ?? readLandedNote(row.manualNote)?.url ?? null);
    const lanes = isStockx ? stockxLanes(row) : [{ lane: null, priceChf: positive(row.price) }];
    for (const { lane, priceChf } of lanes) {
      if (priceChf == null) continue;
      const cost = purchaseCost({ supplierKey: key, priceChf, manualNote: isStockx ? null : row.manualNote });
      if (!cost) continue;
      offers.push({
        key: `${row.id}:${lane ?? "-"}`,
        supplierKey: key,
        supplier: supplierLabel(key, input.partnerNames),
        lane,
        laneLabel: lane ? LANE_LABEL[lane] : null,
        stock,
        cost,
        costChf: cost.totalChf,
        savingsChf: null,
        margin: channel && saleChf != null ? netMargin({ channel, saleChf, purchase: cost }) : null,
        sizeSeen,
        sizeMatches: sizeVerdict(input.sizeLabel, sizeSeen),
        fitsExpress: isStockx ? laneFitsExpress(lane, channel) : null,
        productName: text(row.supplierProductName),
        url,
        seenAt,
        stale: ageMs(seenAt, now) > STALE_AFTER_MS,
        ...(row.otherBarcode ? { otherBarcode: true } : {}),
      });
    }
  }

  offers.sort(compareOffers);
  const stockx = stockxReference(offers, input.live, express, channel, now);
  if (stockx) for (const o of offers) o.savingsChf = round2(stockx.chf - o.costChf);
  const best = pickBest(offers, express);

  const notes: string[] = [];
  if (!input.gtin) notes.push("Pas de code-barres sur cette ligne : aucun fournisseur ne peut être cherché. Chercher sur Google.");
  else if (!offers.length) notes.push("Aucun fournisseur connu n'a cette paire en stock. Chercher sur Google.");
  if (lockedStockx) notes.push(`${lockedStockx === 1 ? "Une ligne StockX bloquée à la main est laissée de côté" : `${lockedStockx} lignes StockX bloquées à la main sont laissées de côté`} : son prix et son stock sont figés.`);
  if (staleShops) {
    notes.push(
      staleShops === 1
        ? "Une boutique suivie est laissée de côté : pas relue depuis trop longtemps, son stock ne compte plus."
        : `${staleShops} boutiques suivies sont laissées de côté : pas relues depuis trop longtemps, leur stock ne compte plus.`
    );
  }
  if (channel && saleChf == null) notes.push("Prix de vente inconnu : la marge ne peut pas être calculée.");
  if (best && best.sizeMatches !== false && offers.some((o) => o.sizeMatches === false)) notes.push("Une offre au même code-barres annonce une autre taille : elle est signalée, pas proposée.");
  if (offers.some((o) => o.otherBarcode)) notes.push("Offre trouvée sous un autre code-barres du même modèle et de la même taille (KickDB) : vérifier la paire avant d'acheter.");
  if (best?.stale) notes.push("Le prix de la meilleure offre a plus de deux jours : le vérifier chez le fournisseur.");

  const economics = channel ? CHANNEL_ECONOMICS[channel] : null;
  return {
    ok: true,
    at: now.toISOString(),
    gtin: input.gtin,
    size: input.sizeLabel,
    line: input.line
      ? {
          unitId: input.line.unitId,
          channel: input.line.channel,
          channelLabel: CHANNEL_LABEL[input.line.channel] ?? input.line.channel,
          orderRef: input.line.orderRef,
          productName: input.line.productName,
          sizeLabel: input.line.sizeLabel,
          express: input.line.express,
        }
      : null,
    sale:
      channel && economics
        ? { channel, channelLabel: economics.label, basis: economics.priceBasis, saleChf: saleChf != null ? round2(saleChf) : null, source: input.sale?.source ?? null, net: saleChf != null ? netSale(channel, saleChf) : null }
        : null,
    stockx,
    best,
    offers,
    notes,
    assumptions: [MARGIN_RULE_TEXT, channel ? describeChannelEconomics(channel) : null, PURCHASE_RULE_TEXT].filter((s): s is string => Boolean(s)),
  };
}

// ───────────────────────────── Reads ─────────────────────────────

export type BestSourceDb = Pick<PrismaClient, "orderBookUnit" | "buyerLineVerdict" | "orderMatch" | "galaxusOrderLine" | "decathlonOrderLine" | "variantMapping" | "supplierVariant" | "partner"> &
  Partial<Pick<PrismaClient, "kickDBVariant" | "$queryRawUnsafe">>;

/** At most this many other barcodes of the same model and size are searched. */
export const MAX_SIBLING_GTINS = 12;

const ROW_SELECT = {
  id: true,
  supplierVariantId: true,
  providerKey: true,
  gtin: true,
  price: true,
  stock: true,
  sizeRaw: true,
  sizeNormalized: true,
  supplierBrand: true,
  supplierProductName: true,
  manualLock: true,
  manualStock: true,
  manualNote: true,
  deliveryType: true,
  standardBuyPrice: true,
  expressBuyPrice: true,
  lastSyncAt: true,
  updatedAt: true,
} as const;

/**
 * The other barcodes of the same model and size (KickDB: same product, same EU or US size). A shop may list the
 * pair under its American barcode while the order carries the European one: without this it stays « introuvable ».
 * Indexed reads only (KickDBVariant.gtin / .ean, then .productId). Never fails: no KickDB, no sibling.
 */
export async function siblingGtins(db: BestSourceDb, gtin: string): Promise<string[]> {
  const spellings = gtinSpellings(gtin);
  if (!spellings.length || !db.kickDBVariant) return [];
  try {
    const own = await db.kickDBVariant.findMany({
      where: { OR: [{ gtin: { in: spellings } }, { ean: { in: spellings } }] },
      select: { productId: true, sizeEu: true, sizeUs: true },
      take: 5,
    });
    const sizes = own.flatMap((v) => [v.sizeEu ? { productId: v.productId, sizeEu: v.sizeEu } : null, v.sizeUs ? { productId: v.productId, sizeUs: v.sizeUs } : null]).filter((w): w is NonNullable<typeof w> => Boolean(w));
    if (!sizes.length) return [];
    const same = await db.kickDBVariant.findMany({ where: { OR: sizes }, select: { gtin: true, ean: true }, take: 40 });
    const mine = new Set(spellings.map((g) => gtinKey(g)));
    const out = new Set<string>();
    for (const v of same) for (const g of [v.gtin, v.ean]) if (gtinKey(g) && !mine.has(gtinKey(g))) out.add(String(g).replace(/\D/g, ""));
    return [...out].slice(0, MAX_SIBLING_GTINS);
  } catch {
    return [];
  }
}

/**
 * Supplier rows of one barcode: SupplierVariant.gtin, plus the rows a VariantMapping ties to it, plus the rows of the
 * other barcodes of the same model and size (marked `otherBarcode`). A StockX row under another barcode is left out
 * when the line's own barcode has one: it is the same ask.
 */
export async function loadSupplierRows(db: BestSourceDb, gtin: string): Promise<SupplierRow[]> {
  const [own, siblings] = await Promise.all([loadBarcodeRows(db, gtin), siblingGtins(db, gtin)]);
  if (!siblings.length) return own;
  const seen = new Set(own.map((r) => r.id));
  const ownStockx = own.some((r) => supplierKeyOf(r.supplierVariantId, r.providerKey) === "stx");
  const more = (await Promise.all(siblings.map((g) => loadBarcodeRows(db, g).catch(() => [] as SupplierRow[])))).flat();
  const extra: SupplierRow[] = [];
  for (const r of more) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    if (ownStockx && supplierKeyOf(r.supplierVariantId, r.providerKey) === "stx") continue;
    extra.push({ ...r, otherBarcode: true });
  }
  return [...own, ...extra].slice(0, MAX_ROWS);
}

async function loadBarcodeRows(db: BestSourceDb, gtin: string): Promise<SupplierRow[]> {
  const spellings = gtinSpellings(gtin);
  if (!spellings.length) return [];
  const mapped = await db.variantMapping.findMany({
    where: { gtin: { in: spellings }, supplierVariantId: { not: null } },
    select: { supplierVariantId: true },
    take: MAX_MAPPINGS,
  });
  const ids = [...new Set(mapped.map((m) => m.supplierVariantId).filter((v): v is string => Boolean(v)))];
  const rows = await db.supplierVariant.findMany({
    where: ids.length ? { OR: [{ gtin: { in: spellings } }, { supplierVariantId: { in: ids } }] } : { gtin: { in: spellings } },
    select: ROW_SELECT,
    take: MAX_ROWS,
  });
  return splitGoat(db, rows as unknown as SupplierRow[]);
}

/**
 * A StockX row whose price is GOAT's (pckt/goatLane.ts) becomes two: StockX at its own price, and GOAT with its page.
 * GOAT's price is all in (shipping, VAT, import).
 */
async function splitGoat(db: BestSourceDb, rows: SupplierRow[]): Promise<SupplierRow[]> {
  const uses = await goatUsesFor(rows.map((r) => r.supplierVariantId), db);
  if (!uses.size) return rows;
  return rows.flatMap((r) => {
    const use = uses.get(r.supplierVariantId);
    if (!use) return [r];
    const id = r.supplierVariantId.replace(/^stx_/, "goat_");
    const goat: SupplierRow = { ...r, id: `${r.id}:goat`, supplierVariantId: id, providerKey: null, price: use.chf, stock: 1, supplierProductName: use.name ?? r.supplierProductName, manualLock: false, manualStock: null, manualNote: null, deliveryType: null, standardBuyPrice: null, expressBuyPrice: null, offerUrl: goatUrl(use.slug, use.name ?? "") };
    return [rowWithoutGoat(r, use), goat];
  });
}

export async function loadPartnerNames(db: BestSourceDb, keys: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(keys.filter(Boolean))];
  if (!wanted.length) return new Map();
  const rows = await db.partner.findMany({ where: { key: { in: [...new Set([...wanted, ...wanted.map((k) => k.toUpperCase())])] } }, select: { key: true, name: true }, take: 50 });
  return new Map(rows.filter((r) => text(r.name)).map((r) => [r.key.toLowerCase(), String(r.name).trim()]));
}

/** An order book unit id, or a warehouse sale line id (`SHOPIFY:<lineRef>`, see saleLineId): its first unit. */
export function parseLineId(lineId: string | null | undefined): { unitId: string } | { channel: Channel; lineRef: string } | null {
  const raw = String(lineId ?? "").trim();
  if (!raw) return null;
  const m = /^([A-Z_]+):(.+)$/.exec(raw);
  if (m && (CHANNELS as readonly string[]).includes(m[1])) return { channel: m[1] as Channel, lineRef: m[2] };
  return { unitId: raw };
}

const LINE_SELECT = { id: true, channel: true, orderRef: true, lineRef: true, unitIndex: true, productName: true, sizeLabel: true, gtin: true, express: true, state: true } as const;

export async function resolveLine(db: BestSourceDb, lineId: string): Promise<BookLine | null> {
  const parsed = parseLineId(lineId);
  if (!parsed) return null;
  const row =
    "unitId" in parsed
      ? await db.orderBookUnit.findUnique({ where: { id: parsed.unitId }, select: LINE_SELECT })
      : await db.orderBookUnit.findUnique({ where: { channel_lineRef_unitIndex: { channel: parsed.channel, lineRef: parsed.lineRef, unitIndex: 0 } }, select: LINE_SELECT });
  if (!row) return null;
  return {
    unitId: row.id,
    channel: row.channel as Channel,
    orderRef: row.orderRef,
    lineRef: row.lineRef,
    unitIndex: row.unitIndex,
    productName: row.productName,
    sizeLabel: row.sizeLabel,
    gtin: row.gtin,
    express: row.express,
    state: row.state,
  };
}

/** The buyer's ledger key of a unit (jobKey in lib/stockxBuyer/policy.ts; extra Shopify units carry `:u<n>`). */
export function buyerLineKey(line: Pick<BookLine, "channel" | "lineRef" | "unitIndex">): string | null {
  if (line.channel === "SHOPIFY") {
    const id = String(line.lineRef ?? "").replace(/\D/g, "");
    if (!id) return null;
    return line.unitIndex > 0 ? `shopify:${id}:u${line.unitIndex}` : `shopify:${id}`;
  }
  if (line.channel === "GALAXUS_DIRECT" || line.channel === "GALAXUS_WAREHOUSE") return `galaxus:${line.lineRef}:${line.unitIndex}`;
  return null;
}

type VerdictRow = { sellChf: unknown; liveLanes: unknown; cheapestChf: unknown; chosenLane: string | null; decidedAt: Date };

export async function loadVerdict(db: BestSourceDb, line: BookLine): Promise<VerdictRow | null> {
  const lineKey = buyerLineKey(line);
  if (!lineKey) return null;
  return db.buyerLineVerdict.findFirst({
    where: { lineKey },
    orderBy: { decidedAt: "desc" },
    select: { sellChf: true, liveLanes: true, cheapestChf: true, chosenLane: true, decidedAt: true },
  });
}

/** What the customer (or Galaxus) pays for this unit, read from the channel's own line. */
export async function loadSale(db: BestSourceDb, line: BookLine, verdict: Pick<VerdictRow, "sellChf"> | null): Promise<SaleFacts | null> {
  const channel = saleChannelOf(line.channel);
  if (!channel) return null;
  const facts: SaleFacts = { channel, saleChf: null, source: null, express: line.express };
  if (line.channel === "SHOPIFY") {
    const fromBuyer = positive(verdict?.sellChf);
    if (fromBuyer != null) return { ...facts, saleChf: fromBuyer, source: "prix relevé par l'acheteur automatique" };
    const id = String(line.lineRef).replace(/\D/g, "");
    const keys = [...new Set([line.lineRef, ...(id ? [id, `gid://shopify/LineItem/${id}`] : [])])];
    const match = await db.orderMatch.findFirst({ where: { shopifyLineItemId: { in: keys } }, select: { shopifyTotalPrice: true } });
    const total = positive(match?.shopifyTotalPrice);
    if (total == null) return facts;
    // The linked purchase keeps the line total after discounts: one unit's share of it.
    const units = await db.orderBookUnit.count({ where: { channel: line.channel, lineRef: line.lineRef } });
    return { ...facts, saleChf: round2(total / Math.max(1, units)), source: "ligne Shopify liée à l'achat" };
  }
  if (channel === "GALAXUS") {
    const l = await db.galaxusOrderLine.findUnique({ where: { id: line.lineRef }, select: { unitNetPrice: true } });
    const price = positive(l?.unitNetPrice);
    return price != null ? { ...facts, saleChf: price, source: "ligne Galaxus (prix HT)" } : facts;
  }
  const l = await db.decathlonOrderLine.findUnique({ where: { id: line.lineRef }, select: { unitPrice: true, lineTotal: true, quantity: true } });
  const unit = positive(l?.unitPrice);
  const total = positive(l?.lineTotal);
  const price = unit ?? (total != null && l && l.quantity > 0 ? round2(total / l.quantity) : null);
  return price != null ? { ...facts, saleChf: price, source: "ligne Decathlon (prix TTC)" } : facts;
}

export type BestSourceQuery = { lineId?: string | null; gtin?: string | null; size?: string | null; channel?: string | null; saleChf?: number | null; express?: boolean };

/** The whole answer for one unit (lineId) or one barcode (gtin + size, optional channel and sale price). */
export async function findBestSource(db: BestSourceDb, q: BestSourceQuery, now: Date = new Date()): Promise<BestSourceAnswer> {
  let line: BookLine | null = null;
  let gtin = gtinKey(q.gtin) ? String(q.gtin).replace(/\D/g, "") : null;
  let size = text(q.size);
  if (text(q.lineId)) {
    line = await resolveLine(db, String(q.lineId));
    if (!line) return { ok: false, status: 404, error: "Ligne inconnue dans le carnet de commandes." };
    if (gtinKey(line.gtin)) gtin = line.gtin;
    size = line.sizeLabel ?? size;
  }
  const unit = line;
  // The buyer's verdict only adds the live StockX total (and the Shopify price): its absence is no failure.
  const [verdict, rows] = await Promise.all([unit ? loadVerdict(db, unit).catch(() => null) : null, gtin ? loadSupplierRows(db, gtin) : ([] as SupplierRow[])]);
  const keys = rows.map((r) => supplierKeyOf(r.supplierVariantId, r.providerKey)).filter((k): k is string => Boolean(k));
  const typedChannel = saleChannelOf(q.channel);
  const typedPrice = positive(q.saleChf);
  const [sale, partnerNames] = await Promise.all([
    unit ? loadSale(db, unit, verdict) : typedChannel ? ({ channel: typedChannel, saleChf: typedPrice, source: typedPrice != null ? "prix saisi" : null, express: Boolean(q.express) } satisfies SaleFacts) : null,
    loadPartnerNames(db, keys).catch(() => new Map<string, string>()),
  ]);
  return buildBestSource({ rows, gtin, sizeLabel: size, line, sale, live: stockxLiveOf(verdict), express: Boolean(q.express), partnerNames, now });
}
