import { Prisma } from "@prisma/client";
import type { WarehouseConn } from "./db";

/**
 * Warehouse stock against what the shop shows as physical stock. READ ONLY: nothing here changes a pair,
 * a listing or a quantity. It answers one question per article: how many pairs are on the shelves, and how
 * many does the shop say it holds?
 *
 * The warehouse does not read the shop. A *source* (given by the application, see setShopStockSource)
 * hands over the shop's physical stock lines; the warehouse compares them with its own pairs.
 *
 * Which pairs are compared is the reader's choice (StockScope):
 *   ALL         every pair on site, checked, not blocked, not reserved for an order
 *   OWN         the same, the shop's own pairs only
 *   AUTHORIZED  the same, only pairs that were given the sale right
 * A reserved pair is left out in every scope: the shop took it off its own count when the order was placed.
 */

export type ShopStockLine = {
  /** Barcode as the shop stores it; null when the shop variant has none. */
  gtin: string | null;
  sku: string | null;
  name: string | null;
  sizeLabel: string | null;
  locationName: string;
  available: number;
};

export type ShopStockSnapshot = {
  lines: ShopStockLine[];
  /** When the shop's stock was last read. Null: this database holds no copy of the shop's stock. */
  seenAt: string | null;
};

export type ShopStockSource = () => Promise<ShopStockSnapshot>;

let source: ShopStockSource | null = null;
/** Wired once by the application (the route file), like the sale lines and the catalogue lookups. */
export function setShopStockSource(next: ShopStockSource | null): void {
  source = next;
}

/** Pairs of one article that are on site, by what can be done with them. */
export type PairCounts = {
  /** Checked, sale right given. */
  authorizedOwn: number;
  authorizedPartner: number;
  /** Checked, never given the sale right ("stockage seul"). */
  storageOnlyOwn: number;
  storageOnlyPartner: number;
  /** Held back: check not passed, quarantine, sale blocked. */
  held: number;
  /** Reserved for an order that has not left yet. */
  reserved: number;
};

export type WarehouseStockItem = PairCounts & {
  itemId: string;
  name: string;
  brand: string | null;
  sizeLabel: string | null;
  imageUrl: string | null;
  /** Every barcode the article answers to. */
  gtins: string[];
};

export type StockScope = "ALL" | "OWN" | "AUTHORIZED";
export const STOCK_SCOPES: readonly StockScope[] = ["ALL", "OWN", "AUTHORIZED"];
export function toStockScope(value: unknown): StockScope {
  const v = String(value ?? "").toUpperCase();
  return (STOCK_SCOPES as readonly string[]).includes(v) ? (v as StockScope) : "ALL";
}

/** The pairs of an article that count in a scope. */
export function countedPairs(c: PairCounts, scope: StockScope): number {
  if (scope === "AUTHORIZED") return c.authorizedOwn + c.authorizedPartner;
  if (scope === "OWN") return c.authorizedOwn + c.storageOnlyOwn;
  return c.authorizedOwn + c.authorizedPartner + c.storageOnlyOwn + c.storageOnlyPartner;
}
const onSite = (c: PairCounts) => c.authorizedOwn + c.authorizedPartner + c.storageOnlyOwn + c.storageOnlyPartner + c.held + c.reserved;

/** 0196… and 196… designate the same article: compare on the digits without leading zeros. */
export function gtinKey(value: string | null | undefined): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.replace(/^0+/, "");
}

export async function listWarehouseStockItems(conn: WarehouseConn): Promise<WarehouseStockItem[]> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    WITH u AS (
      SELECT u."itemId", (u."ownerKind" = 'OWN') AS "own",
             EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" AND x."status" = 'ACTIVE') AS "reserved",
             (u."qcState" = 'PASSED' AND u."saleState" = 'SALE_AUTHORIZED') AS "authorized",
             (u."qcState" = 'PASSED' AND u."saleState" = 'STORAGE_ONLY') AS "storageOnly"
      FROM "WarehouseUnit" u
      WHERE u."presence" = 'PRESENT'
    )
    SELECT i."id" AS "itemId", i."name", i."brand", i."sizeLabel", i."imageUrl", i."gtin" AS "primaryGtin",
           ARRAY(SELECT a."value" FROM "WarehouseItemAlias" a WHERE a."itemId" = i."id" AND a."namespace" = 'GTIN' ORDER BY a."value") AS "aliases",
           count(*) FILTER (WHERE u."reserved")::int AS "reserved",
           count(*) FILTER (WHERE NOT u."reserved" AND u."authorized" AND u."own")::int AS "authorizedOwn",
           count(*) FILTER (WHERE NOT u."reserved" AND u."authorized" AND NOT u."own")::int AS "authorizedPartner",
           count(*) FILTER (WHERE NOT u."reserved" AND u."storageOnly" AND u."own")::int AS "storageOnlyOwn",
           count(*) FILTER (WHERE NOT u."reserved" AND u."storageOnly" AND NOT u."own")::int AS "storageOnlyPartner",
           count(*) FILTER (WHERE NOT u."reserved" AND NOT u."authorized" AND NOT u."storageOnly")::int AS "held"
    FROM u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    GROUP BY i."id"
    ORDER BY i."name", i."sizeLabel", i."id"`);
  return rows.map((r) => ({
    itemId: r.itemId,
    name: r.name,
    brand: r.brand ?? null,
    sizeLabel: r.sizeLabel ?? null,
    imageUrl: r.imageUrl ?? null,
    gtins: [...new Set([r.primaryGtin, ...(r.aliases ?? [])].map((g) => String(g ?? "").trim()).filter(Boolean))],
    authorizedOwn: r.authorizedOwn,
    authorizedPartner: r.authorizedPartner,
    storageOnlyOwn: r.storageOnlyOwn,
    storageOnlyPartner: r.storageOnlyPartner,
    held: r.held,
    reserved: r.reserved,
  }));
}

/**
 *   NOT_IN_SHOP        pairs counted on the shelves, the shop shows none
 *   SHOP_SHOWS_LESS    the shop shows some, fewer than the shelves hold
 *   SHOP_SHOWS_MORE    the shop shows more than the counted pairs (the article is known to the warehouse)
 *   NOT_IN_WAREHOUSE   the shop shows stock, no pair of that article is in the warehouse
 *   NO_BARCODE         counted pairs whose article has no barcode: cannot be tied to the shop
 *   SHOP_NO_BARCODE    a shop stock line without barcode: cannot be tied to the warehouse
 *   SAME               both sides agree
 *   NOT_COUNTED        pairs on site, none counted in this scope, the shop shows none (nothing to compare)
 */
export type StockGapKind = "NOT_IN_SHOP" | "SHOP_SHOWS_LESS" | "SHOP_SHOWS_MORE" | "NOT_IN_WAREHOUSE" | "NO_BARCODE" | "SHOP_NO_BARCODE" | "SAME" | "NOT_COUNTED";

export const STOCK_GAP_KINDS: readonly StockGapKind[] = ["NOT_IN_SHOP", "SHOP_SHOWS_LESS", "SHOP_SHOWS_MORE", "NOT_IN_WAREHOUSE", "NO_BARCODE", "SHOP_NO_BARCODE", "SAME", "NOT_COUNTED"];

export type StockGapRow = {
  key: string;
  kind: StockGapKind;
  itemId: string | null;
  name: string;
  brand: string | null;
  sizeLabel: string | null;
  imageUrl: string | null;
  gtin: string | null;
  sku: string | null;
  /** Pairs compared with the shop in the chosen scope. */
  counted: number;
  warehouse: PairCounts;
  shop: { total: number; locations: { name: string; available: number }[] };
  /** Counted pairs minus what the shop shows: positive = the shop shows too few, negative = too many. */
  gap: number;
};

export type StockGapTotals = {
  scope: StockScope;
  /** Pairs counted on the shelves in this scope. */
  warehouseCounted: number;
  shopShown: number;
  /** Counted pairs that the shop does not show. */
  pairsMissingInShop: number;
  /** Pairs the shop shows beyond the counted ones. */
  pairsTooManyInShop: number;
  /** All scopes, to say what a change of scope would count. */
  onSite: { all: number; own: number; authorized: number; held: number; reserved: number };
  byKind: Record<StockGapKind, { articles: number; pairs: number }>;
};

const NO_PAIRS: PairCounts = { authorizedOwn: 0, authorizedPartner: 0, storageOnlyOwn: 0, storageOnlyPartner: 0, held: 0, reserved: 0 };

function addLocation(list: { name: string; available: number }[], name: string, available: number): void {
  const found = list.find((l) => l.name === name);
  if (found) found.available += available;
  else list.push({ name, available });
}

/** Pure comparison: no database, no network. */
export function compareStock(items: WarehouseStockItem[], lines: ShopStockLine[], scope: StockScope = "ALL"): { rows: StockGapRow[]; totals: StockGapTotals } {
  // A barcode belongs to the first article that carries it; a shop line is counted once.
  const itemByKey = new Map<string, WarehouseStockItem>();
  for (const item of items) for (const g of item.gtins) {
    const k = gtinKey(g);
    if (k && !itemByKey.has(k)) itemByKey.set(k, item);
  }

  type ShopSide = { total: number; locations: { name: string; available: number }[]; sku: string | null; gtin: string | null; name: string | null; sizeLabel: string | null };
  const shopByItem = new Map<string, ShopSide>();
  const shopOnly = new Map<string, ShopSide>();
  for (const line of lines) {
    const available = Math.max(0, Math.trunc(Number(line.available) || 0));
    if (available === 0) continue;
    const k = gtinKey(line.gtin);
    const item = k ? itemByKey.get(k) : undefined;
    const bucket = item ? shopByItem : shopOnly;
    const bucketKey = item ? item.itemId : k ? `gtin:${k}` : `sku:${line.sku ?? ""}:${line.name ?? ""}`;
    let side = bucket.get(bucketKey);
    if (!side) {
      side = { total: 0, locations: [], sku: line.sku ?? null, gtin: line.gtin ?? null, name: line.name ?? null, sizeLabel: line.sizeLabel ?? null };
      bucket.set(bucketKey, side);
    }
    side.total += available;
    addLocation(side.locations, line.locationName || "Boutique", available);
    side.sku ??= line.sku ?? null;
    side.name ??= line.name ?? null;
    side.sizeLabel ??= line.sizeLabel ?? null;
  }

  const rows: StockGapRow[] = [];
  for (const item of items) {
    const shop = shopByItem.get(item.itemId) ?? null;
    const shown = shop?.total ?? 0;
    const counted = countedPairs(item, scope);
    const hasBarcode = item.gtins.some((g) => gtinKey(g));
    let kind: StockGapKind;
    if (!hasBarcode) kind = counted > 0 ? "NO_BARCODE" : "NOT_COUNTED";
    else if (counted === shown) kind = shown > 0 ? "SAME" : "NOT_COUNTED";
    else if (counted > shown) kind = shown === 0 ? "NOT_IN_SHOP" : "SHOP_SHOWS_LESS";
    else kind = "SHOP_SHOWS_MORE";
    const { authorizedOwn, authorizedPartner, storageOnlyOwn, storageOnlyPartner, held, reserved } = item;
    rows.push({
      key: item.itemId,
      kind,
      itemId: item.itemId,
      name: item.name,
      brand: item.brand,
      sizeLabel: item.sizeLabel,
      imageUrl: item.imageUrl,
      gtin: item.gtins[0] ?? null,
      sku: shop?.sku ?? null,
      counted,
      warehouse: { authorizedOwn, authorizedPartner, storageOnlyOwn, storageOnlyPartner, held, reserved },
      shop: { total: shown, locations: shop?.locations ?? [] },
      gap: counted - shown,
    });
  }
  for (const [key, side] of shopOnly) {
    rows.push({
      key,
      kind: key.startsWith("gtin:") ? "NOT_IN_WAREHOUSE" : "SHOP_NO_BARCODE",
      itemId: null,
      name: side.name ?? side.sku ?? "Article de la boutique",
      brand: null,
      sizeLabel: side.sizeLabel,
      imageUrl: null,
      gtin: side.gtin,
      sku: side.sku,
      counted: 0,
      warehouse: { ...NO_PAIRS },
      shop: { total: side.total, locations: side.locations },
      gap: -side.total,
    });
  }

  const byKind = Object.fromEntries(STOCK_GAP_KINDS.map((k) => [k, { articles: 0, pairs: 0 }])) as StockGapTotals["byKind"];
  const totals: StockGapTotals = {
    scope,
    warehouseCounted: 0,
    shopShown: 0,
    pairsMissingInShop: 0,
    pairsTooManyInShop: 0,
    onSite: { all: 0, own: 0, authorized: 0, held: 0, reserved: 0 },
    byKind,
  };
  for (const item of items) {
    totals.onSite.all += countedPairs(item, "ALL");
    totals.onSite.own += countedPairs(item, "OWN");
    totals.onSite.authorized += countedPairs(item, "AUTHORIZED");
    totals.onSite.held += item.held;
    totals.onSite.reserved += item.reserved;
  }
  for (const row of rows) {
    totals.warehouseCounted += row.counted;
    totals.shopShown += row.shop.total;
    if (row.gap > 0) totals.pairsMissingInShop += row.gap;
    if (row.gap < 0) totals.pairsTooManyInShop += -row.gap;
    byKind[row.kind].articles += 1;
    byKind[row.kind].pairs += row.kind === "SAME" ? row.shop.total : row.kind === "NOT_COUNTED" ? onSite(row.warehouse) : Math.abs(row.gap);
  }

  const order = new Map(STOCK_GAP_KINDS.map((k, i) => [k, i]));
  rows.sort(
    (a, b) =>
      order.get(a.kind)! - order.get(b.kind)! ||
      Math.abs(b.gap) - Math.abs(a.gap) ||
      a.name.localeCompare(b.name) ||
      String(a.sizeLabel ?? "").localeCompare(String(b.sizeLabel ?? ""), undefined, { numeric: true })
  );
  return { rows, totals };
}

export type ShopStockGaps =
  | {
      available: true;
      seenAt: string;
      /** The shop's physical locations and what each shows, before any filter. */
      locations: { name: string; available: number }[];
      /** The location the comparison was limited to; null = every physical location. */
      location: string | null;
      rows: StockGapRow[];
      totals: StockGapTotals;
    }
  /** The shop's stock could not be read: no comparison is shown (never "everything is missing" by default). */
  | { available: false; reason: string; onSite: StockGapTotals["onSite"] };

export async function getShopStockGaps(conn: WarehouseConn, opts: { scope?: StockScope; location?: string | null } = {}): Promise<ShopStockGaps> {
  const scope = opts.scope ?? "ALL";
  const items = await listWarehouseStockItems(conn);
  const unavailable = (reason: string): ShopStockGaps => ({ available: false, reason, onSite: compareStock(items, [], scope).totals.onSite });
  if (!source) return unavailable("Le stock de la boutique n'est pas relié à cet écran sur ce serveur.");
  let snapshot: ShopStockSnapshot;
  try {
    snapshot = await source();
  } catch {
    return unavailable("Le stock de la boutique n'a pas pu être lu. Réessayer dans un instant.");
  }
  if (!snapshot.seenAt) return unavailable("Cette copie ne contient pas le stock de la boutique : la comparaison se fait sur le serveur principal.");
  const locations: { name: string; available: number }[] = [];
  for (const line of snapshot.lines) if (line.available > 0) addLocation(locations, line.locationName || "Boutique", line.available);
  locations.sort((a, b) => b.available - a.available || a.name.localeCompare(b.name));
  // An unknown location name is ignored (every location is compared) rather than answered with an empty shop.
  const location = opts.location && locations.some((l) => l.name === opts.location) ? opts.location : null;
  const lines = location ? snapshot.lines.filter((l) => (l.locationName || "Boutique") === location) : snapshot.lines;
  return { available: true, seenAt: snapshot.seenAt, locations, location, ...compareStock(items, lines, scope) };
}
