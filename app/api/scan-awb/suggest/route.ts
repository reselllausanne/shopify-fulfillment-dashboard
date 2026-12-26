import { withCatalogImages } from "@/lib/orderbook/images";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { Prisma } from "@prisma/client";
import { shopifyMatchMinCreatedAt } from "@/app/lib/shopifyMatchEligibility";
import {
  catalogSkuHitIndexes,
  resolveCatalogSkuHits,
} from "@/app/api/scan-awb/catalogSkuLookup";
import { expandGtinCandidates } from "@/lib/gtinCandidates";
import { resolveShopifySkusForGtinCandidates } from "@/lib/shopifyGtinSkuResolve";
import { lineIsScannedSize, loadScannedPair } from "@/lib/scannedPairSize";
import { searchLiveOpenShopifyLinesBySkus } from "@/lib/shopifyOpenOrdersBySku";
import {
  computeShipmentCoverageForOrders,
  loadDelrShipmentIdsForOrders,
  loadShipmentItemsForOrders,
} from "@/galaxus/warehouse/shipmentLineCoverage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Live SKU / product suggestion feed for the /scan page.
 *
 * Behaviour when the operator TYPES (as opposed to scanning) into the AWB
 * input: we search pending Galaxus warehouse + Galaxus direct-delivery +
 * Decathlon + Shopify lines whose identifiers or product name match the typed
 * text and return up to `limit` results. Ranking prefers exact identifier hits,
 * then prefix, then contains, tie-broken by oldest orderDate.
 *
 * Also resolves catalog `SupplierVariant.supplierSku` (e.g. Reichelt `MW 3A03GS`)
 * → GTIN / providerKey so typed style SKUs find open Galaxus/Decathlon lines.
 *
 * Fulfilled / fully-covered lines never appear — /scan typeahead is pending work
 * only (use Direct Delivery search for history).
 */

type SuggestKind = "galaxus_direct" | "galaxus_warehouse" | "decathlon" | "shopify";

type SuggestItem = {
  id: string;
  kind: SuggestKind;
  orderId: string;
  orderDbId: string;
  orderNumber: string | null;
  orderDate: string;
  lineId: string;
  supplierPid: string;
  buyerPid?: string | null;
  /** Catalog style SKU (SupplierVariant.supplierSku), e.g. MW 3A03GS. */
  styleSku?: string | null;
  gtin: string | null;
  productName: string;
  sizeEU?: string | null;
  deliveryType?: string | null;
  customerCity?: string | null;
  imageUrl?: string | null;
};

type SuggestResponse =
  | { ok: true; items: SuggestItem[]; total: number }
  | { ok: false; error: string };

const MAX_LIMIT = 20;

/** The catalogue's photo of each pair, by barcode then by style code. */
const withPhotos = async (items: SuggestItem[]): Promise<SuggestItem[]> => {
  const found = await withCatalogImages(prisma, items.map((i) => ({ imageUrl: i.imageUrl ?? null, gtin: i.gtin, sku: i.styleSku || i.supplierPid || null })));
  return items.map((item, n) => ({ ...item, imageUrl: found[n].imageUrl }));
};
const DEFAULT_LIMIT = 8;
const FETCH_MULTIPLIER = 4;
const LIVE_SHOPIFY_BUDGET_MS = 3_000;
const DECATHLON_TERMINAL_STATES = new Set([
  "CANCELED",
  "CANCELLED",
  "ORDER_CANCELLED",
  "CLOSED",
  "SHIPPED",
  // Mirakl post-shipment states: parcel already left / delivered. Never offer to ship again.
  "TO_COLLECT",
  "RECEIVED",
  "DELIVERED",
  "REFUSED",
  "REFUNDED",
]);

function normalizeQuery(raw: string): string {
  return raw.trim();
}

function digitsOnly(raw: string): string {
  return raw.replace(/\D+/g, "");
}

function tierFor(fields: Array<string | null | undefined>, q: string): 0 | 1 | 2 {
  const needle = q.toLowerCase();
  const digits = digitsOnly(q);
  let bestTier: 0 | 1 | 2 = 2;
  for (const f of fields) {
    if (!f) continue;
    const s = String(f).toLowerCase();
    if (s === needle) return 0;
    if (digits && digits.length >= 8) {
      const fdigits = digitsOnly(String(f));
      if (fdigits === digits) return 0;
    }
    if (s.startsWith(needle) && bestTier > 1) bestTier = 1;
  }
  return bestTier;
}

async function searchGalaxus(
  q: string,
  limit: number,
  catalog?: { gtins: string[]; providerKeys: string[]; skuByGtin: Map<string, string> }
): Promise<SuggestItem[]> {
  const contains: Prisma.StringFilter = { contains: q, mode: "insensitive" };
  const lineOr: Prisma.GalaxusOrderLineWhereInput[] = [
    { supplierPid: contains },
    { buyerPid: contains },
    { gtin: contains },
    { supplierSku: contains },
    { description: contains },
    { providerKey: contains },
    { order: { orderNumber: contains } },
    { order: { galaxusOrderId: contains } },
  ];
  // Product-name contains needs a longer needle — "allo" hit Fallout / Allowed / Mallo.
  if (q.length >= 5) {
    lineOr.push({ productName: contains });
  }
  if (catalog?.gtins.length) lineOr.push({ gtin: { in: catalog.gtins } });
  if (catalog?.providerKeys.length) {
    lineOr.push({ providerKey: { in: catalog.providerKeys } });
    lineOr.push({ supplierPid: { in: catalog.providerKeys } });
  }

  const rows = await prisma.galaxusOrderLine.findMany({
    where: {
      OR: lineOr,
      // Pending filter: order not cancelled / archived. Warehouse lines get an
      // extra line-level filter after fetch (warehouseMarkedShippedAt IS NULL)
      // because direct-delivery lines don't use that column at all.
      order: {
        cancelledAt: null,
        archivedAt: null,
      },
    },
    select: {
      id: true,
      supplierPid: true,
      buyerPid: true,
      gtin: true,
      providerKey: true,
      productName: true,
      description: true,
      size: true,
      warehouseMarkedShippedAt: true,
      order: {
        select: {
          id: true,
          galaxusOrderId: true,
          orderNumber: true,
          orderDate: true,
          deliveryType: true,
          recipientCity: true,
          customerCity: true,
        },
      },
    },
    orderBy: { order: { orderDate: "asc" } },
    take: limit * FETCH_MULTIPLIER,
  });

  // Same coverage as GTIN fallback / DD — reserved MANUAL+track and DELR both
  // zero remaining. Order-level DELR alone missed partials + pre-DELR labels.
  const orderDbIds = Array.from(new Set(rows.map((r) => r.order.id)));
  const orderRefs = Array.from(
    new Set(rows.map((r) => String(r.order.galaxusOrderId ?? "").trim()).filter(Boolean))
  );
  let remainingByLineId = new Map<string, number>();
  if (orderDbIds.length > 0) {
    const [fullOrders, delrShipmentIds, existingItems] = await Promise.all([
      prisma.galaxusOrder.findMany({
        where: { id: { in: orderDbIds } },
        select: {
          id: true,
          galaxusOrderId: true,
          lines: {
            select: {
              id: true,
              quantity: true,
              buyerPid: true,
              supplierPid: true,
              gtin: true,
              warehouseMarkedShippedAt: true,
            },
          },
        },
      }),
      loadDelrShipmentIdsForOrders(orderDbIds, orderRefs),
      loadShipmentItemsForOrders(orderDbIds),
    ]);
    const coverage = computeShipmentCoverageForOrders(
      fullOrders,
      existingItems,
      delrShipmentIds
    );
    remainingByLineId = new Map(
      Object.entries(coverage).map(([lineId, cov]) => [
        lineId,
        Math.max(0, Number(cov?.remaining ?? 0)),
      ])
    );
  }

  const items: SuggestItem[] = [];
  for (const line of rows) {
    const deliveryType = String(line.order.deliveryType ?? "").toLowerCase();
    const isDirect = deliveryType === "direct_delivery";
    const gtin = line.gtin ?? null;
    // Warehouse: line marked shipped.
    if (!isDirect && line.warehouseMarkedShippedAt) continue;
    // Pending only: line remaining from shipment coverage (DELR, reserved
    // MANUAL+track, warehouse mark). Catalog SKU hits do not resurrect fulfilled.
    const remaining = remainingByLineId.has(line.id)
      ? (remainingByLineId.get(line.id) as number)
      : line.warehouseMarkedShippedAt
        ? 0
        : 1;
    if (remaining <= 0) continue;
    const styleSku = gtin ? catalog?.skuByGtin.get(gtin) ?? null : null;
    items.push({
      id: `galaxus:${line.id}`,
      kind: isDirect ? "galaxus_direct" : "galaxus_warehouse",
      orderId: line.order.galaxusOrderId,
      orderDbId: line.order.id,
      orderNumber: line.order.orderNumber ?? null,
      orderDate: line.order.orderDate.toISOString(),
      lineId: line.id,
      supplierPid: String(line.supplierPid ?? line.buyerPid ?? "").trim(),
      buyerPid: line.buyerPid ?? null,
      styleSku,
      gtin,
      productName: line.productName || line.description || line.supplierPid || "—",
      sizeEU: line.size ?? null,
      deliveryType: line.order.deliveryType ?? null,
      customerCity: line.order.recipientCity ?? line.order.customerCity ?? null,
    });
  }
  return items;
}

async function searchShopify(q: string, limit: number, signal: AbortSignal): Promise<SuggestItem[]> {
  const digits = digitsOnly(q);
  const contains: Prisma.StringFilter = { contains: q, mode: "insensitive" };
  const skusFromGtin =
    digits.length >= 8
      ? await resolveShopifySkusForGtinCandidates(expandGtinCandidates([digits]))
      : [];
  // A scanned box only proposes the orders of its own size.
  const pair = skusFromGtin.length > 0 ? await loadScannedPair([digits], skusFromGtin) : null;
  // Typed style SKU (JR3733) + GTIN-resolved SKUs → live Admin open lines.
  const liveSkuNeedles = Array.from(
    new Set(
      [q.trim(), ...skusFromGtin]
        .map((s) => String(s ?? "").trim())
        .filter((s) => s.length >= 2)
    )
  );

  const livePromise =
    liveSkuNeedles.length > 0 && !signal.aborted
      ? searchLiveOpenShopifyLinesBySkus({
          skus: liveSkuNeedles,
          take: limit * FETCH_MULTIPLIER,
          signal: AbortSignal.any([signal, AbortSignal.timeout(LIVE_SHOPIFY_BUDGET_MS)]),
        }).catch((err) => {
          if (!signal.aborted) {
            console.warn(
              "[scan-awb/suggest] live Shopify SKU search failed:",
              err instanceof Error ? err.message : err
            );
          }
          return [] as Awaited<ReturnType<typeof searchLiveOpenShopifyLinesBySkus>>;
        })
      : Promise.resolve([] as Awaited<ReturnType<typeof searchLiveOpenShopifyLinesBySkus>>);

  const or: Prisma.OrderMatchWhereInput[] = [
    { shopifyOrderName: contains },
    { shopifySku: contains },
    { shopifyProductTitle: contains },
    { stockxSkuKey: contains },
  ];
  if (skusFromGtin.length > 0) {
    or.push({ shopifySku: { in: skusFromGtin } });
  }

  const [liveLines, rows] = await Promise.all([
    livePromise,
    prisma.orderMatch.findMany({
      where: {
        OR: or,
        returnAppliedAt: null,
        // Drop fulfilled / ancient Shopify orders from typeahead.
        shopifyCreatedAt: { gte: shopifyMatchMinCreatedAt() },
      },
      select: {
        id: true,
        shopifyOrderId: true,
        shopifyOrderName: true,
        shopifyLineItemId: true,
        shopifySku: true,
        shopifyProductTitle: true,
        shopifySizeEU: true,
        shopifyCreatedAt: true,
      },
      orderBy: { shopifyCreatedAt: "desc" },
      take: limit * FETCH_MULTIPLIER,
    }),
  ]);

  const orderIds = Array.from(new Set(rows.map((r) => r.shopifyOrderId)));
  const [fulfilled, cancelled] = await Promise.all([
    orderIds.length
      ? prisma.shopifyFulfillmentRecord.findMany({
          where: { shopifyOrderId: { in: orderIds } },
          select: { shopifyOrderId: true },
        })
      : Promise.resolve([] as Array<{ shopifyOrderId: string }>),
    orderIds.length
      ? prisma.shopifyOrder.findMany({
          where: { shopifyOrderId: { in: orderIds }, OR: [{ cancelledAt: { not: null } }, { financialStatus: { in: ["REFUNDED", "VOIDED"] } }] },
          select: { shopifyOrderId: true },
        })
      : Promise.resolve([] as Array<{ shopifyOrderId: string }>),
  ]);
  const fulfilledSet = new Set(fulfilled.map((f) => f.shopifyOrderId));
  const cancelledSet = new Set(cancelled.map((c) => c.shopifyOrderId));

  const itemsByLineId = new Map<string, SuggestItem>();

  for (const live of liveLines) {
    const lineId = live.shopifyLineItemId;
    if (!lineId || itemsByLineId.has(lineId)) continue;
    if (pair && !lineIsScannedSize({ sku: live.shopifySku, size: live.sizeTitle, barcode: live.barcode, productName: live.productTitle }, pair)) continue;
    itemsByLineId.set(lineId, {
      id: `shopify:live:${lineId}`,
      kind: "shopify",
      orderId: live.shopifyOrderId,
      orderDbId: live.shopifyOrderId,
      orderNumber: live.shopifyOrderName ?? null,
      orderDate: live.createdAt,
      lineId,
      supplierPid: String(live.shopifySku ?? "").trim(),
      buyerPid: null,
      gtin: digits.length >= 8 ? digits : null,
      productName: live.productTitle || live.shopifySku || "—",
      sizeEU: live.sizeTitle ?? null,
      deliveryType: null,
      customerCity: null,
    });
  }

  for (const row of rows) {
    if (fulfilledSet.has(row.shopifyOrderId)) continue;
    if (cancelledSet.has(row.shopifyOrderId)) continue;
    const lineId = String(row.shopifyLineItemId ?? "").trim();
    if (!lineId || itemsByLineId.has(lineId)) continue;
    if (pair && !lineIsScannedSize({ sku: row.shopifySku, size: row.shopifySizeEU, productName: row.shopifyProductTitle }, pair)) continue;
    itemsByLineId.set(lineId, {
      id: `shopify:${row.id}`,
      kind: "shopify",
      orderId: row.shopifyOrderId,
      orderDbId: row.id,
      orderNumber: row.shopifyOrderName ?? null,
      orderDate: (row.shopifyCreatedAt ?? new Date(0)).toISOString(),
      lineId,
      supplierPid: String(row.shopifySku ?? "").trim(),
      buyerPid: null,
      gtin: digits.length >= 8 ? digits : null,
      productName: row.shopifyProductTitle || row.shopifySku || "—",
      sizeEU: row.shopifySizeEU ?? null,
      deliveryType: null,
      customerCity: null,
    });
  }
  return Array.from(itemsByLineId.values());
}

async function searchDecathlon(
  q: string,
  limit: number,
  catalog?: { gtins: string[]; providerKeys: string[]; skuByGtin: Map<string, string> }
): Promise<SuggestItem[]> {
  const contains: Prisma.StringFilter = { contains: q, mode: "insensitive" };
  const lineOr: Prisma.DecathlonOrderLineWhereInput[] = [
    { offerSku: contains },
    { productSku: contains },
    { supplierSku: contains },
    { gtin: contains },
    { description: contains },
    { productTitle: contains },
    { providerKey: contains },
    { order: { orderNumber: contains } },
    { order: { orderId: contains } },
  ];
  if (catalog?.gtins.length) lineOr.push({ gtin: { in: catalog.gtins } });
  if (catalog?.providerKeys.length) {
    lineOr.push({ providerKey: { in: catalog.providerKeys } });
  }

  const rows = await prisma.decathlonOrderLine.findMany({
    where: {
      OR: lineOr,
      order: {
        NOT: { orderState: { in: Array.from(DECATHLON_TERMINAL_STATES) } },
      },
    },
    select: {
      id: true,
      offerSku: true,
      productSku: true,
      supplierSku: true,
      gtin: true,
      productTitle: true,
      description: true,
      size: true,
      order: {
        select: {
          id: true,
          orderId: true,
          orderNumber: true,
          orderDate: true,
          orderState: true,
          recipientCity: true,
          customerCity: true,
        },
      },
    },
    orderBy: { order: { orderDate: "asc" } },
    take: limit * FETCH_MULTIPLIER,
  });

  return rows.map((line) => {
    const gtin = line.gtin ?? null;
    const styleSku = gtin ? catalog?.skuByGtin.get(gtin) ?? null : null;
    return {
      id: `decathlon:${line.id}`,
      kind: "decathlon" as const,
      orderId: line.order.orderId,
      orderDbId: line.order.id,
      orderNumber: line.order.orderNumber ?? null,
      orderDate: line.order.orderDate.toISOString(),
      lineId: line.id,
      supplierPid: String(line.offerSku ?? line.productSku ?? line.supplierSku ?? "").trim(),
      buyerPid: null,
      styleSku,
      gtin,
      productName: line.productTitle || line.description || line.offerSku || "—",
      sizeEU: line.size ?? null,
      deliveryType: null,
      customerCity: line.order.recipientCity ?? line.order.customerCity ?? null,
    };
  });
}

function rankFieldsFor(item: SuggestItem): Array<string | null | undefined> {
  return [
    item.styleSku,
    item.supplierPid,
    item.buyerPid,
    item.gtin,
    item.productName,
    item.orderNumber,
    item.orderId,
  ];
}

export async function GET(req: NextRequest): Promise<NextResponse<SuggestResponse>> {
  try {
    const url = new URL(req.url);
    const qRaw = url.searchParams.get("q") ?? "";
    const q = normalizeQuery(qRaw);
    const limitRaw = Number(url.searchParams.get("limit") ?? DEFAULT_LIMIT);
    const limit = Math.max(
      1,
      Math.min(MAX_LIMIT, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : DEFAULT_LIMIT)
    );

    if (q.length < 2) {
      return NextResponse.json<SuggestResponse>({ ok: true, items: [], total: 0 });
    }

    // Catalog style SKU (MW 3A03GS, …) → GTIN before line search.
    const catalog = /[a-z]/i.test(q)
      ? resolveCatalogSkuHits(q, limit * FETCH_MULTIPLIER).then(catalogSkuHitIndexes)
      : Promise.resolve(undefined);
    const [galaxusItems, decathlonItems, shopifyItems] = await Promise.all([
      catalog.then((hits) => req.signal.aborted ? [] : searchGalaxus(q, limit, hits)),
      catalog.then((hits) => req.signal.aborted ? [] : searchDecathlon(q, limit, hits)),
      searchShopify(q, limit, req.signal),
    ]);

    const combined = [...galaxusItems, ...decathlonItems, ...shopifyItems];
    const ranked = combined
      .map((item) => ({ item, tier: tierFor(rankFieldsFor(item), q) }))
      .sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        const da = new Date(a.item.orderDate).getTime();
        const db = new Date(b.item.orderDate).getTime();
        if (da !== db) return da - db;
        return a.item.id.localeCompare(b.item.id);
      })
      .slice(0, limit)
      .map(({ item }) => item);

    const res = NextResponse.json<SuggestResponse>({
      ok: true,
      items: await withPhotos(ranked),
      total: combined.length,
    });
    res.headers.set("Cache-Control", "no-store");
    return res;
  } catch (err: any) {
    console.error("[SCAN-AWB][suggest] error:", err);
    return NextResponse.json<SuggestResponse>(
      { ok: false, error: err?.message || "Internal error" },
      { status: 500 }
    );
  }
}
