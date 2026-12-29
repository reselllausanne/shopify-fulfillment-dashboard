/**
 * Aubonne buying data: our sales, the orders still waiting, StockX prices, and the Nike store stock.
 * Read-only. Heavy reads are cached in the process (sales 30 min, the rest 3 min).
 */
import { isGalaxusLineExpress } from "@/galaxus/orders/expressDelivery";
import { prisma } from "@/app/lib/prisma";
import { GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF, GALAXUS_STX_VAT_FLAT_RATE } from "@/galaxus/exports/pricing";
import { aubonneWaitUntil, shelfSeenRecently } from "@/lib/aubonne/buyerWait";
import { pendingWaitUntil, readShelfChecks } from "@/lib/aubonne/shelfStore";
import { gtinLeadingZeroVariants, stripGtinLeadingZeros } from "@/lib/aubonne/gtinLeadingZeros";
import type { CatalogCandidate } from "@/lib/warehouse/types";
import {
  AUBONNE_LOOKBACK_DAYS,
  aubonneVerdict,
  demandTier,
  emptyDemand,
  nikeModelCode,
  parseScanCode,
  resaleFromStockx,
  type AubonneVerdict,
  type Demand,
  type DemandTier,
  type Resale,
} from "@/lib/aubonne/verdict";

export type SaleChannel = "GALAXUS" | "SHOPIFY" | "DECATHLON";

export type SaleRow = {
  channel: SaleChannel;
  ref: string;
  at: string;
  gtin: string;
  qty: number;
  name: string | null;
  size: string | null;
  /** Unit price: Galaxus ex VAT, Shopify and Decathlon VAT included. */
  priceChf: number | null;
};

export type OpenOrder = SaleRow & {
  /** What the sale leaves us before the pair's cost (Galaxus only). */
  netChf: number | null;
  /** Galaxus latest delivery date. */
  deadline: string | null;
  note: string;
  /** Galaxus line, for the « Acheté à Aubonne » button. Null on Shopify. */
  lineId: string | null;
  /** Galaxus express order. Unknown (false) on Shopify. */
  express: boolean;
};

type ProductInfo = { styleColor: string | null; brand: string | null; name: string | null; imageUrl: string | null; sizeEu: string | null; retailPrice: number | null };

const SALES_TTL_MS = 30 * 60_000;
const SHORT_TTL_MS = 3 * 60_000;

function num(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function iso(v: unknown): string {
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function cached<T>(ttlMs: number, load: () => Promise<T>): (() => Promise<T>) & { clear: () => void } {
  let hit: { at: number; value: Promise<T> } | null = null;
  const get = () => {
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = load();
    hit = { at: Date.now(), value };
    value.catch(() => {
      hit = null;
    });
    return value;
  };
  return Object.assign(get, {
    clear: () => {
      hit = null;
    },
  });
}

/** KickDB product per GTIN (stripped), looked up through every spelling so the gtin index is used. */
async function productsByGtin(gtins: Iterable<string>): Promise<Map<string, ProductInfo>> {
  const spellings = gtinLeadingZeroVariants(gtins);
  const out = new Map<string, ProductInfo>();
  for (let i = 0; i < spellings.length; i += 4000) {
    const rows = await prisma.$queryRawUnsafe<
      Array<{ gtin: string; styleId: string | null; brand: string | null; name: string | null; imageUrl: string | null; sizeEu: string | null; retailPrice: number | null }>
    >(
      `SELECT v.gtin, p."styleId", p.brand, p.name, p."imageUrl", v."sizeEu", p."retailPrice"
       FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p.id = v."productId"
       WHERE v.gtin = ANY($1::text[])`,
      spellings.slice(i, i + 4000)
    );
    for (const r of rows) {
      const key = stripGtinLeadingZeros(r.gtin);
      if (out.has(key)) continue;
      out.set(key, {
        styleColor: r.styleId ? r.styleId.trim().toUpperCase() : null,
        brand: r.brand,
        name: r.name,
        imageUrl: r.imageUrl,
        sizeEu: r.sizeEu,
        retailPrice: num(r.retailPrice),
      });
    }
  }
  return out;
}

/** StockX buy cost per GTIN (stripped): a live ask first, the cheapest. */
async function stockxCostByGtin(gtins: Iterable<string>): Promise<Map<string, { priceChf: number; stock: number; updatedAt: string }>> {
  const spellings = gtinLeadingZeroVariants(gtins);
  const out = new Map<string, { priceChf: number; stock: number; updatedAt: string }>();
  for (let i = 0; i < spellings.length; i += 4000) {
    const rows = await prisma.$queryRawUnsafe<Array<{ gtin: string; price: unknown; stock: number; updatedAt: Date }>>(
      `SELECT gtin, price, stock, "updatedAt" FROM "SupplierVariant"
       WHERE gtin = ANY($1::text[]) AND "providerKey" LIKE 'STX%' AND price > 0`,
      spellings.slice(i, i + 4000)
    );
    for (const r of rows) {
      const key = stripGtinLeadingZeros(r.gtin);
      const price = num(r.price);
      if (price == null) continue;
      const prev = out.get(key);
      const better = !prev || (r.stock > 0 && prev.stock <= 0) || ((r.stock > 0) === (prev.stock > 0) && price < prev.priceChf);
      if (better) out.set(key, { priceChf: price, stock: r.stock, updatedAt: iso(r.updatedAt) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Our sales over the lookback, all channels, with the product of each GTIN.
// ---------------------------------------------------------------------------

export type SalesIndex = {
  rows: SaleRow[];
  products: Map<string, ProductInfo>;
  bySize: Map<string, number>;
  byStyle: Map<string, number>;
  byModel: Map<string, number>;
  byBrand: Map<string, number>;
  at: string;
};

const brandKey = (b: string | null | undefined) => String(b ?? "").trim().toLowerCase().replace(/^nike (sb|acg)$/, "nike") || null;

async function loadSalesRows(days: number): Promise<SaleRow[]> {
  const [galaxus, shopify, decathlon] = await Promise.all([
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT o."galaxusOrderId" AS ref, o."orderDate" AS at, ltrim(l.gtin, '0') AS gtin, l.quantity AS qty,
              l."productName" AS name, l.size AS size,
              CASE WHEN l.quantity > 0 THEN l."lineNetAmount" / l.quantity END AS price
       FROM "GalaxusOrder" o JOIN "GalaxusOrderLine" l ON l."orderId" = o.id
       WHERE o."orderDate" > now() - make_interval(days => $1::int)
         AND o."cancelledAt" IS NULL AND COALESCE(l.gtin, '') <> ''`,
      days
    ),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT COALESCE(o."orderName", p."orderId") AS ref, COALESCE(o."createdAt", p."firstSeenAt") AS at,
              ltrim(p.gtin, '0') AS gtin, p.quantity AS qty,
              m."shopifyProductTitle" AS name, m."shopifySizeEU" AS size,
              CASE WHEN p.quantity > 0 THEN m."shopifyTotalPrice" / p.quantity END AS price
       FROM "ShopifyPaidLineState" p
       LEFT JOIN "ShopifyOrder" o ON o."shopifyOrderId" = 'gid://shopify/Order/' || p."orderId"
       LEFT JOIN LATERAL (
         SELECT "shopifyProductTitle", "shopifySizeEU", "shopifyTotalPrice" FROM "OrderMatch" mm
         WHERE mm."shopifyOrderId" = 'gid://shopify/Order/' || p."orderId"
           AND mm."shopifyLineItemId" = 'gid://shopify/LineItem/' || p."lineItemId"
         LIMIT 1
       ) m ON true
       WHERE p."firstSeenAt" > now() - make_interval(days => $1::int)
         AND o."cancelledAt" IS NULL
         AND COALESCE(o."financialStatus", '') NOT IN ('REFUNDED', 'VOIDED')
         AND COALESCE(p.gtin, '') <> ''`,
      days
    ),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT COALESCE(o."orderNumber", o."orderId") AS ref, o."orderDate" AS at, ltrim(l.gtin, '0') AS gtin,
              l.quantity AS qty, l."productTitle" AS name, l.size AS size, l."unitPrice" AS price
       FROM "DecathlonOrder" o JOIN "DecathlonOrderLine" l ON l."orderId" = o.id
       WHERE o."orderDate" > now() - make_interval(days => $1::int)
         AND COALESCE(o."orderState", '') NOT IN ('CANCELED', 'CANCELLED', 'REFUSED')
         AND COALESCE(l.gtin, '') <> ''`,
      days
    ),
  ]);
  const map = (channel: SaleChannel) => (r: Record<string, unknown>): SaleRow => ({
    channel,
    ref: String(r.ref ?? ""),
    at: iso(r.at),
    gtin: String(r.gtin ?? ""),
    qty: Math.max(1, Number(r.qty) || 1),
    name: r.name == null ? null : String(r.name),
    size: r.size == null ? null : String(r.size),
    priceChf: num(r.price),
  });
  return [...galaxus.map(map("GALAXUS")), ...shopify.map(map("SHOPIFY")), ...decathlon.map(map("DECATHLON"))].filter((r) => r.gtin);
}

export const loadSalesIndex = cached(SALES_TTL_MS, async (): Promise<SalesIndex> => {
  const rows = await loadSalesRows(AUBONNE_LOOKBACK_DAYS);
  const products = await productsByGtin(new Set(rows.map((r) => r.gtin)));
  const bump = (m: Map<string, number>, k: string | null, n: number) => {
    if (k) m.set(k, (m.get(k) ?? 0) + n);
  };
  const bySize = new Map<string, number>();
  const byStyle = new Map<string, number>();
  const byModel = new Map<string, number>();
  const byBrand = new Map<string, number>();
  for (const r of rows) {
    const p = products.get(r.gtin);
    bump(bySize, r.gtin, r.qty);
    bump(byStyle, p?.styleColor ?? null, r.qty);
    bump(byModel, nikeModelCode(p?.styleColor), r.qty);
    bump(byBrand, brandKey(p?.brand ?? (r.name && /jordan/i.test(r.name) ? "Jordan" : r.name && /nike/i.test(r.name) ? "Nike" : null)), r.qty);
  }
  return { rows, products, bySize, byStyle, byModel, byBrand, at: new Date().toISOString() };
});

// ---------------------------------------------------------------------------
// Orders still waiting for a pair: sold, nothing bought, nothing shipped.
// ---------------------------------------------------------------------------

const GALAXUS_OPEN_DAYS = 45;
const SHOPIFY_OPEN_DAYS = 21;

function galaxusNet(unitExVat: number | null): number | null {
  if (unitExVat == null || unitExVat <= 0) return null;
  return Math.round((unitExVat * (1 - GALAXUS_STX_VAT_FLAT_RATE) - GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF) * 100) / 100;
}

export const loadOpenOrders = cached(SHORT_TTL_MS, async (): Promise<OpenOrder[]> => {
  const [galaxus, shopify] = await Promise.all([
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT o."galaxusOrderId" AS ref, o."orderDate" AS at, ltrim(l.gtin, '0') AS gtin, l.quantity AS qty,
              l."productName" AS name, l.size AS size,
              CASE WHEN l.quantity > 0 THEN l."lineNetAmount" / l.quantity END AS price,
              l."arrivalDateEnd" AS deadline, l.id AS "lineId", o."expressDelivery" AS express
       FROM "GalaxusOrder" o JOIN "GalaxusOrderLine" l ON l."orderId" = o.id
       WHERE o."orderDate" > now() - make_interval(days => $1::int)
         AND o."cancelledAt" IS NULL AND o."archivedAt" IS NULL
         AND l."warehouseMarkedShippedAt" IS NULL AND COALESCE(l.gtin, '') <> ''
         AND NOT EXISTS (SELECT 1 FROM "GalaxusStockxMatch" m WHERE m."galaxusOrderLineId" = l.id)
         AND NOT EXISTS (SELECT 1 FROM "GalaxusExternalBuy" e WHERE e."galaxusOrderLineId" = l.id AND e."cancelledAt" IS NULL)
         AND NOT EXISTS (SELECT 1 FROM "ShipmentItem" si WHERE si."orderId" = o.id)`,
      GALAXUS_OPEN_DAYS
    ),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT o."orderName" AS ref, o."createdAt" AS at, ltrim(p.gtin, '0') AS gtin, p.quantity AS qty
       FROM "ShopifyPaidLineState" p
       JOIN "ShopifyOrder" o ON o."shopifyOrderId" = 'gid://shopify/Order/' || p."orderId"
       WHERE p."firstSeenAt" > now() - make_interval(days => $1::int)
         AND o."cancelledAt" IS NULL
         AND COALESCE(o."financialStatus", '') NOT IN ('REFUNDED', 'VOIDED')
         AND COALESCE(p.gtin, '') <> ''
         AND NOT EXISTS (
           SELECT 1 FROM "OrderMatch" mm
           WHERE mm."shopifyOrderId" = o."shopifyOrderId"
             AND mm."shopifyLineItemId" = 'gid://shopify/LineItem/' || p."lineItemId"
         )`,
      SHOPIFY_OPEN_DAYS
    ),
  ]);
  const out: OpenOrder[] = [];
  for (const r of galaxus) {
    const price = num(r.price);
    out.push({
      channel: "GALAXUS",
      ref: String(r.ref),
      at: iso(r.at),
      gtin: String(r.gtin),
      qty: Math.max(1, Number(r.qty) || 1),
      name: r.name == null ? null : String(r.name),
      size: r.size == null ? null : String(r.size),
      priceChf: price,
      netChf: galaxusNet(price),
      deadline: r.deadline ? iso(r.deadline) : null,
      note: "Aucun achat StockX ni externe, rien expédié",
      lineId: String(r.lineId),
      express: isGalaxusLineExpress(r.express === true, r.at as Date | string | null, r.deadline as Date | string | null),
    });
  }
  for (const r of shopify) {
    out.push({
      channel: "SHOPIFY",
      ref: String(r.ref),
      at: iso(r.at),
      gtin: String(r.gtin),
      qty: Math.max(1, Number(r.qty) || 1),
      name: null,
      size: null,
      priceChf: null,
      netChf: null,
      deadline: null,
      note: "Aucun achat lié trouvé : à vérifier dans Shopify",
      lineId: null,
      express: false,
    });
  }
  return out;
});

// ---------------------------------------------------------------------------
// Nike store stock.
// ---------------------------------------------------------------------------

type StoreRow = { styleColor: string; gtin: string; level: string; sizeEu: string | null; name: string | null; imageUrl: string | null; lastCheckedAt: string };

const loadStoreInStock = cached(SHORT_TTL_MS, async (): Promise<StoreRow[]> => {
  const rows = await prisma.aubonneStoreStock.findMany({ where: { NOT: { level: "OOS" } } });
  return rows
    .filter((r) => r.level && r.level.trim() !== "")
    .map((r) => ({
      styleColor: r.styleColor.toUpperCase(),
      gtin: stripGtinLeadingZeros(r.gtin),
      level: r.level,
      sizeEu: r.sizeEu,
      name: r.name,
      imageUrl: r.imageUrl,
      lastCheckedAt: r.lastCheckedAt.toISOString(),
    }));
});

function demandFor(index: SalesIndex, open: OpenOrder[], gtin: string, styleColor: string | null, brand: string | null): Demand {
  const d = emptyDemand();
  const waiting = open.filter((o) => o.gtin === gtin);
  d.openOrders = waiting.reduce((s, o) => s + o.qty, 0);
  const nets = waiting.map((o) => o.netChf).filter((n): n is number => n != null);
  d.openOrderNetChf = nets.length ? Math.max(...nets) : null;
  d.sizeSales = index.bySize.get(gtin) ?? 0;
  d.styleSales = styleColor ? index.byStyle.get(styleColor) ?? 0 : 0;
  const model = nikeModelCode(styleColor);
  d.modelSales = model ? index.byModel.get(model) ?? 0 : 0;
  const bk = brandKey(brand);
  d.brandSales = bk ? index.byBrand.get(bk) ?? 0 : 0;
  d.brand = brand;
  return d;
}

// ---------------------------------------------------------------------------
// Scanner: one barcode or one style code.
// ---------------------------------------------------------------------------

export type ScanSize = {
  gtin: string;
  sizeEu: string | null;
  /** Nike level at Aubonne (null: our scan never saw this size there). */
  level: string | null;
  levelCheckedAt: string | null;
  stockxCostChf: number | null;
  stockxLive: boolean;
  resale: Resale;
  demand: Demand;
  verdict: AubonneVerdict;
  openOrders: OpenOrder[];
  /** Pairs of this size already on our shelf (warehouse) or in the old in-hand stock. */
  ownedUnits: number;
  /** What we list this size at today, per channel (last price pushed), null when we never listed it. */
  ours: OurListing;
};

export type OurListing = { galaxusChf: number | null; galaxusStock: number | null; shopifyChf: number | null; shopifyStock: number | null };

const noListing = (): OurListing => ({ galaxusChf: null, galaxusStock: null, shopifyChf: null, shopifyStock: null });

/** Our live listings per barcode: the last price and stock pushed to Galaxus and to the shop (ChannelListingState). */
async function ourListingsByGtin(gtins: string[]): Promise<Map<string, OurListing>> {
  const spellings = gtinLeadingZeroVariants(gtins);
  const out = new Map<string, OurListing>();
  if (!spellings.length) return out;
  const rows = await prisma.$queryRawUnsafe<Array<{ gtin: string; channel: string; price: unknown; stock: unknown; status: string | null; at: Date | null }>>(
    `SELECT gtin, channel, "lastPushedPrice" AS price, "lastPushedStock" AS stock, status, "lastSyncedAt" AS at
       FROM "ChannelListingState" WHERE gtin = ANY($1::text[]) AND channel IN ('GALAXUS', 'SHOPIFY') ORDER BY "lastSyncedAt" DESC NULLS LAST`,
    spellings
  );
  for (const r of rows) {
    const k = stripGtinLeadingZeros(r.gtin);
    const cur = out.get(k) ?? noListing();
    const price = num(r.price);
    const stock = num(r.stock);
    // Newest row per channel wins (rows come newest first).
    if (r.channel === "GALAXUS" && cur.galaxusChf == null && cur.galaxusStock == null) Object.assign(cur, { galaxusChf: price, galaxusStock: stock });
    if (r.channel === "SHOPIFY" && cur.shopifyChf == null && cur.shopifyStock == null) Object.assign(cur, { shopifyChf: price, shopifyStock: stock });
    out.set(k, cur);
  }
  return out;
}

export type ScanResult =
  | {
      ok: true;
      code: string;
      kind: "gtin" | "style";
      product: { name: string | null; brand: string | null; styleColor: string | null; modelCode: string | null; imageUrl: string | null; retailPrice: number | null };
      /** The size scanned (barcode); null for a style code. */
      scanned: ScanSize | null;
      /** Every size of this colourway known at Aubonne (or in KickDB when the store scan never saw it). */
      sizes: ScanSize[];
      salesAt: string;
    }
  | { ok: false; error: string };

async function ownedUnitsByGtin(gtins: string[]): Promise<Map<string, number>> {
  const spellings = gtinLeadingZeroVariants(gtins);
  const out = new Map<string, number>();
  if (!spellings.length) return out;
  const rows = await prisma.$queryRawUnsafe<Array<{ gtin: string; n: unknown }>>(
    `SELECT gtin, sum(available)::int AS n FROM "ShopifyVariantLocationStock"
       WHERE "sourceType" = 'physical' AND available > 0 AND gtin = ANY($1::text[]) GROUP BY gtin
     UNION ALL
     SELECT gtin, sum("qtyAvailable")::int AS n FROM "LocalStockLot"
       WHERE status = 'OPEN' AND "qtyAvailable" > 0 AND gtin = ANY($1::text[]) GROUP BY gtin
     UNION ALL
     SELECT i.gtin, count(*)::int AS n FROM "WarehouseUnit" u JOIN "WarehouseItem" i ON i.id = u."itemId"
       WHERE u.presence = 'PRESENT' AND i.gtin = ANY($1::text[]) GROUP BY i.gtin`,
    spellings
  );
  for (const r of rows) {
    const k = stripGtinLeadingZeros(r.gtin);
    out.set(k, (out.get(k) ?? 0) + (Number(r.n) || 0));
  }
  return out;
}

const SIZE_ORDER = (s: string | null) => {
  const n = Number.parseFloat(String(s ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : 999;
};

type SizeRow = { sizeEu: string | null; level: string | null; checkedAt: string | null; name: string | null; imageUrl: string | null };

/** Every size KickDB knows for a style code, by barcode. */
async function kickdbSizes(styleColor: string): Promise<Array<{ gtin: string; sizeEu: string | null }>> {
  return prisma.$queryRawUnsafe<Array<{ gtin: string; sizeEu: string | null }>>(
    `SELECT v.gtin, v."sizeEu" FROM "KickDBProduct" p JOIN "KickDBVariant" v ON v."productId" = p.id
     WHERE upper(p."styleId") = $1 AND COALESCE(v.gtin, '') <> '' LIMIT 60`,
    styleColor.toUpperCase()
  );
}

/** A code typed by hand that is neither a barcode nor a Nike style: any brand's style code, looked up online. */
function freeStyleCode(raw: string): string | null {
  const text = String(raw ?? "").trim();
  return /^[A-Z0-9][A-Z0-9 .\-_/]{3,19}$/i.test(text) && /\d/.test(text) ? text : null;
}

const brandFromName = (name: string | null | undefined): string | null => {
  const n = String(name ?? "");
  if (/jordan/i.test(n)) return "Jordan";
  if (/\bnike\b/i.test(n)) return "Nike";
  if (/adidas|yeezy/i.test(n)) return "adidas";
  if (/new balance/i.test(n)) return "New Balance";
  if (/\basics\b/i.test(n)) return "ASICS";
  return null;
};

/**
 * One box barcode (any brand, any shop) or one style code → the pair, every size of its colourway, what StockX asks,
 * what we list it at today, our demand, and the verdict against the tag price. Local tables first (store scan,
 * KickDB, our catalogue); a barcode nobody knows goes through the online cascade (pckt/KickDB, shop, Google).
 */
export async function scanAubonneCode(raw: string): Promise<ScanResult> {
  const parsed = parseScanCode(raw);
  const typedStyle = parsed ? null : freeStyleCode(raw);
  if (!parsed && !typedStyle) return { ok: false, error: "Code non reconnu : scanne le code-barres de la boîte ou tape le code style (ex. JA1369-001)." };

  const [index, open, store] = await Promise.all([loadSalesIndex(), loadOpenOrders(), loadStoreInStock()]);

  let styleColor: string | null = null;
  let scannedGtin: string | null = null;
  let product: ProductInfo | null = null;
  let online: CatalogCandidate | null = null;
  const onlineSizes: CatalogCandidate[] = [];
  if (parsed?.kind === "gtin") {
    scannedGtin = parsed.gtin;
    product = (await productsByGtin([parsed.gtin])).get(parsed.gtin) ?? null;
    const storeRow = store.find((r) => r.gtin === parsed.gtin);
    if (!storeRow) {
      const any = await prisma.aubonneStoreStock.findFirst({ where: { gtin: { in: gtinLeadingZeroVariants([parsed.gtin]) } } });
      styleColor = product?.styleColor ?? (any ? any.styleColor.toUpperCase() : null);
    } else {
      styleColor = product?.styleColor ?? storeRow.styleColor;
    }
    if (!product && !styleColor) {
      // Unknown to every local table: identify it online (one cascade, cached), then the style gives the sizes.
      const { lookupGtinOnline } = await import("@/lib/warehouseGtinLookup");
      online = (await lookupGtinOnline(parsed.gtin).catch(() => []))[0] ?? null;
      styleColor = online?.styleCode ? online.styleCode.toUpperCase() : null;
    }
  } else if (parsed) {
    styleColor = parsed.style;
  } else if (typedStyle) {
    const { lookupStyleOnline } = await import("@/lib/warehouseGtinLookup");
    onlineSizes.push(...(await lookupStyleOnline(typedStyle).catch(() => [])));
    online = onlineSizes[0] ?? null;
    styleColor = (online?.styleCode ?? typedStyle).replace(/\s+/g, "").toUpperCase();
  }

  // Sizes of the colourway: the store scan (all levels), else KickDB, else what the online lookup listed.
  const storeAll = styleColor
    ? await prisma.aubonneStoreStock.findMany({ where: { styleColor: { equals: styleColor, mode: "insensitive" } } })
    : [];
  const sizeRows = new Map<string, SizeRow>();
  for (const r of storeAll) {
    sizeRows.set(stripGtinLeadingZeros(r.gtin), { sizeEu: r.sizeEu, level: r.level, checkedAt: r.lastCheckedAt.toISOString(), name: r.name, imageUrl: r.imageUrl });
  }
  if (!sizeRows.size && styleColor) {
    for (const k of await kickdbSizes(styleColor)) sizeRows.set(stripGtinLeadingZeros(k.gtin), { sizeEu: k.sizeEu, level: null, checkedAt: null, name: null, imageUrl: null });
  }
  if (!sizeRows.size && styleColor && !onlineSizes.length) {
    // A style our tables never saw (another brand, a new release): ask the online catalogue for its sizes.
    const { lookupStyleOnline } = await import("@/lib/warehouseGtinLookup");
    onlineSizes.push(...(await lookupStyleOnline(styleColor).catch(() => [])));
    online = online ?? onlineSizes[0] ?? null;
  }
  if (!sizeRows.size) {
    for (const c of onlineSizes) {
      if (c.gtin) sizeRows.set(stripGtinLeadingZeros(c.gtin), { sizeEu: c.sizeEu, level: null, checkedAt: null, name: c.name, imageUrl: c.imageUrl });
    }
  }
  if (scannedGtin && !sizeRows.has(scannedGtin)) {
    sizeRows.set(scannedGtin, { sizeEu: product?.sizeEu ?? online?.sizeEu ?? null, level: null, checkedAt: null, name: online?.name ?? null, imageUrl: online?.imageUrl ?? null });
  }
  if (!sizeRows.size) return { ok: false, error: `Rien trouvé pour ${raw.trim()} : ni dans le stock Aubonne, ni dans notre catalogue, ni en ligne.` };

  const gtins = [...sizeRows.keys()];
  const [products, costs, owned, ours] = await Promise.all([productsByGtin(gtins), stockxCostByGtin(gtins), ownedUnitsByGtin(gtins), ourListingsByGtin(gtins)]);
  const first = scannedGtin ? products.get(scannedGtin) : products.get(gtins[0]);
  product = product ?? first ?? null;
  const anyStore = [...sizeRows.values()].find((s) => s.name || s.imageUrl);
  // Only the Nike store scan makes a nameless pair a Nike: anything else keeps the brand we can read, or none.
  const brand = product?.brand ?? online?.brand ?? brandFromName(product?.name ?? anyStore?.name) ?? (storeAll.length ? "Nike" : null);

  const sizes: ScanSize[] = gtins.map((g) => {
    const s = sizeRows.get(g)!;
    const cost = costs.get(g);
    const resale = resaleFromStockx(cost?.priceChf ?? null);
    const demand = demandFor(index, open, g, styleColor, brand);
    return {
      gtin: g,
      sizeEu: s.sizeEu ?? products.get(g)?.sizeEu ?? null,
      level: s.level,
      levelCheckedAt: s.checkedAt,
      stockxCostChf: cost?.priceChf ?? null,
      stockxLive: (cost?.stock ?? 0) > 0,
      resale,
      demand,
      verdict: aubonneVerdict({ resale, demand }),
      openOrders: open.filter((o) => o.gtin === g),
      ownedUnits: owned.get(g) ?? 0,
      ours: ours.get(g) ?? noListing(),
    };
  });
  sizes.sort((a, b) => SIZE_ORDER(a.sizeEu) - SIZE_ORDER(b.sizeEu));

  return {
    ok: true,
    code: raw.trim(),
    kind: parsed?.kind ?? "style",
    product: {
      name: product?.name ?? anyStore?.name ?? online?.name ?? null,
      brand,
      styleColor,
      modelCode: nikeModelCode(styleColor),
      imageUrl: product?.imageUrl ?? anyStore?.imageUrl ?? online?.imageUrl ?? null,
      retailPrice: product?.retailPrice ?? null,
    },
    scanned: scannedGtin ? sizes.find((s) => s.gtin === scannedGtin) ?? null : null,
    sizes,
    salesAt: index.at,
  };
}

// ---------------------------------------------------------------------------
// Admin: waiting orders Aubonne can serve, the visit list, our sales Aubonne has.
// ---------------------------------------------------------------------------

export type VisitSize = {
  gtin: string;
  sizeEu: string | null;
  level: string;
  stockxCostChf: number | null;
  tier: DemandTier;
  sizeSales: number;
  openOrders: number;
  maxBuyChf: number | null;
  maxPotentialChf: number | null;
};

export type VisitStyle = {
  styleColor: string;
  name: string | null;
  imageUrl: string | null;
  brand: string | null;
  styleSales: number;
  modelSales: number;
  openOrders: number;
  bestTier: DemandTier;
  /** Highest "buy" price over the sizes: the most room this colourway gives. */
  bestMaxBuyChf: number | null;
  sizes: VisitSize[];
  lastCheckedAt: string;
};

export type AubonneOpportunities = {
  at: string;
  salesAt: string;
  lookbackDays: number;
  openOrders: Array<
    OpenOrder & {
      level: string;
      styleColor: string;
      sizeEu: string | null;
      stockxCostChf: number | null;
      levelCheckedAt: string;
      /** The auto buyer leaves this order alone until then. Null: it may buy it now. */
      buyerWaitsUntil: string | null;
      /** Galaxus: pending = waiting for a person's answer; no = Pas dispo; yes = bought in store. */
      checkStatus: "pending" | "no" | "yes" | null;
    }
  >;
  visit: VisitStyle[];
  sales: Array<SaleRow & { level: string; styleColor: string; sizeEu: string | null }>;
  summary: { storeSizes: number; storeStyles: number; salesUnits: number; salesByChannel: Record<SaleChannel, number> };
};

const TIER_RANK: Record<DemandTier, number> = { COMMANDE: 4, FORTE: 3, MOYENNE: 2, FAIBLE: 1, AUCUNE: 0 };

export const loadAubonneOpportunities = cached(SHORT_TTL_MS, async (): Promise<AubonneOpportunities> => {
  const [index, open, store] = await Promise.all([loadSalesIndex(), loadOpenOrders(), loadStoreInStock()]);
  const storeByGtin = new Map(store.map((r) => [r.gtin, r]));
  const costs = await stockxCostByGtin(storeByGtin.keys());
  const checks = await readShelfChecks();
  const checkOf = (lineId: string | null) => (lineId ? checks[lineId] ?? null : null);

  const openOrders = open
    .filter((o) => storeByGtin.has(o.gtin))
    .map((o) => {
      const s = storeByGtin.get(o.gtin)!;
      const p = index.products.get(o.gtin);
      return {
        ...o,
        name: o.name ?? p?.name ?? s.name,
        size: o.size ?? s.sizeEu,
        level: s.level,
        styleColor: s.styleColor,
        sizeEu: s.sizeEu,
        stockxCostChf: costs.get(o.gtin)?.priceChf ?? null,
        levelCheckedAt: s.lastCheckedAt,
        buyerWaitsUntil: checkOf(o.lineId)?.status === "pending" && !o.express
          ? pendingWaitUntil(checkOf(o.lineId)!)?.toISOString() ?? null
          : shelfSeenRecently(s.lastCheckedAt)
            ? aubonneWaitUntil({ orderedAt: o.at, express: o.express, deadline: o.deadline })?.toISOString() ?? null
            : null,
        checkStatus: checkOf(o.lineId)?.status ?? null,
      };
    })
    .sort((a, b) => a.at.localeCompare(b.at));

  const byStyle = new Map<string, VisitStyle>();
  for (const s of store) {
    const brand = /jordan/i.test(s.name ?? "") ? "Jordan" : "Nike";
    const demand = demandFor(index, open, s.gtin, s.styleColor, brand);
    const cost = costs.get(s.gtin)?.priceChf ?? null;
    const v = aubonneVerdict({ resale: resaleFromStockx(cost), demand });
    const tier = demandTier(demand);
    let card = byStyle.get(s.styleColor);
    if (!card) {
      card = {
        styleColor: s.styleColor,
        name: s.name,
        imageUrl: s.imageUrl,
        brand,
        styleSales: demand.styleSales,
        modelSales: demand.modelSales,
        openOrders: 0,
        bestTier: tier,
        bestMaxBuyChf: null,
        sizes: [],
        lastCheckedAt: s.lastCheckedAt,
      };
      byStyle.set(s.styleColor, card);
    }
    card.openOrders += demand.openOrders;
    if (TIER_RANK[tier] > TIER_RANK[card.bestTier]) card.bestTier = tier;
    if (v.maxBuyChf != null && (card.bestMaxBuyChf == null || v.maxBuyChf > card.bestMaxBuyChf)) card.bestMaxBuyChf = v.maxBuyChf;
    if (s.lastCheckedAt > card.lastCheckedAt) card.lastCheckedAt = s.lastCheckedAt;
    card.sizes.push({
      gtin: s.gtin,
      sizeEu: s.sizeEu,
      level: s.level,
      stockxCostChf: cost,
      tier,
      sizeSales: demand.sizeSales,
      openOrders: demand.openOrders,
      maxBuyChf: v.maxBuyChf,
      maxPotentialChf: v.maxPotentialChf,
    });
  }
  const visit = [...byStyle.values()]
    .map((c) => ({ ...c, sizes: c.sizes.sort((a, b) => SIZE_ORDER(a.sizeEu) - SIZE_ORDER(b.sizeEu)) }))
    .sort(
      (a, b) =>
        b.openOrders - a.openOrders ||
        TIER_RANK[b.bestTier] - TIER_RANK[a.bestTier] ||
        b.styleSales - a.styleSales ||
        b.modelSales - a.modelSales ||
        (b.bestMaxBuyChf ?? 0) - (a.bestMaxBuyChf ?? 0)
    );

  const sales = index.rows
    .filter((r) => storeByGtin.has(r.gtin))
    .map((r) => {
      const s = storeByGtin.get(r.gtin)!;
      return { ...r, name: r.name ?? index.products.get(r.gtin)?.name ?? s.name, level: s.level, styleColor: s.styleColor, sizeEu: s.sizeEu };
    })
    .sort((a, b) => b.at.localeCompare(a.at));

  const salesByChannel: Record<SaleChannel, number> = { GALAXUS: 0, SHOPIFY: 0, DECATHLON: 0 };
  for (const r of sales) salesByChannel[r.channel] += r.qty;

  return {
    at: new Date().toISOString(),
    salesAt: index.at,
    lookbackDays: AUBONNE_LOOKBACK_DAYS,
    openOrders,
    visit,
    sales,
    summary: {
      storeSizes: store.length,
      storeStyles: byStyle.size,
      salesUnits: sales.reduce((s, r) => s + r.qty, 0),
      salesByChannel,
    },
  };
});

/** The Aubonne line for "acheter ailleurs": the pair is on the store shelf (Nike level, not a count). */
export async function aubonneShelfForGtin(gtin: string): Promise<{ level: string; sizeEu: string | null; name: string | null; lastCheckedAt: string } | null> {
  const key = stripGtinLeadingZeros(gtin);
  if (!key) return null;
  const row = (await loadStoreInStock()).find((r) => r.gtin === key);
  return row ? { level: row.level, sizeEu: row.sizeEu, name: row.name, lastCheckedAt: row.lastCheckedAt } : null;
}

/** A pair was just bought: the next read must not show it as waiting. */
export function forgetAubonneOpenOrders(): void {
  loadOpenOrders.clear();
  loadAubonneOpportunities.clear();
}
