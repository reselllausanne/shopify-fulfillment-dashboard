import { prisma } from "@/app/lib/prisma";

export type ClaimChannel = "decathlon" | "galaxus" | "shopify";

export type StockxOrderClaim = {
  channel: ClaimChannel;
  matchId: string;
  stockxOrderId: string | null;
  stockxOrderNumber: string | null;
};

export type StockxOrderClaimIndex = {
  byOrderId: Map<string, StockxOrderClaim>;
  byOrderNumber: Map<string, StockxOrderClaim>;
};

/** Synthetic / non-StockX OrderMatch refs (same list as shopify/orders/autoLinkStockxBuys.ts). */
const SYNTHETIC_STOCKX_REF = /^(ESS-|LOCAL-|PHYS-|MK-|INV-|FIX-|SAVED-|pp:)/i;

function normalizeKey(value: string | null | undefined): string | null {
  const trimmed = String(value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function addClaim(index: StockxOrderClaimIndex, claim: StockxOrderClaim) {
  const orderId = normalizeKey(claim.stockxOrderId);
  const orderNumber = normalizeKey(claim.stockxOrderNumber);
  if (orderId && !index.byOrderId.has(orderId)) {
    index.byOrderId.set(orderId, claim);
  }
  if (orderNumber && !index.byOrderNumber.has(orderNumber)) {
    index.byOrderNumber.set(orderNumber, claim);
  }
}

export function createEmptyStockxOrderClaimIndex(): StockxOrderClaimIndex {
  return {
    byOrderId: new Map<string, StockxOrderClaim>(),
    byOrderNumber: new Map<string, StockxOrderClaim>(),
  };
}

export async function buildStockxOrderClaimIndex(args: {
  stockxOrderIds?: Array<string | null | undefined>;
  stockxOrderNumbers?: Array<string | null | undefined>;
}): Promise<StockxOrderClaimIndex> {
  const ids = Array.from(
    new Set((args.stockxOrderIds ?? []).map((v) => normalizeKey(v)).filter((v): v is string => Boolean(v)))
  );
  const nums = Array.from(
    new Set(
      (args.stockxOrderNumbers ?? [])
        .map((v) => normalizeKey(v))
        .filter((v): v is string => Boolean(v))
    )
  );

  const index = createEmptyStockxOrderClaimIndex();
  if (ids.length === 0 && nums.length === 0) {
    return index;
  }

  const whereOr: any[] = [];
  if (ids.length > 0) whereOr.push({ stockxOrderId: { in: ids } });
  if (nums.length > 0) whereOr.push({ stockxOrderNumber: { in: nums } });
  const where = whereOr.length === 1 ? whereOr[0] : { OR: whereOr };

  // Shopify OrderMatch is a claim source too: without it a StockX order already linked to a
  // Shopify line (auto-checkout) could be re-claimed by the Galaxus / Decathlon auto-link.
  const [decathlonRows, galaxusRows, stxUnitRows, shopifyRows] = await Promise.all([
    prisma.decathlonStockxMatch.findMany({
      where,
      select: {
        id: true,
        stockxOrderId: true,
        stockxOrderNumber: true,
      },
    }),
    (prisma as any).galaxusStockxMatch.findMany({
      where,
      select: {
        id: true,
        stockxOrderId: true,
        stockxOrderNumber: true,
      },
    }),
    (prisma as any).stxPurchaseUnit.findMany({
      where: {
        AND: [where, { cancelledAt: null }],
      },
      select: {
        id: true,
        stockxOrderId: true,
        stockxOrderNumber: true,
      },
    }).catch(async () =>
      // Older DBs without cancelledAt: fall back to unfiltered unit claims.
      (prisma as any).stxPurchaseUnit.findMany({
        where,
        select: {
          id: true,
          stockxOrderId: true,
          stockxOrderNumber: true,
        },
      })
    ),
    (prisma as any).orderMatch.findMany({
      where,
      select: {
        id: true,
        stockxOrderId: true,
        stockxOrderNumber: true,
      },
    }),
  ]);

  for (const row of decathlonRows) {
    addClaim(index, {
      channel: "decathlon",
      matchId: String(row.id),
      stockxOrderId: normalizeKey(row.stockxOrderId),
      stockxOrderNumber: normalizeKey(row.stockxOrderNumber),
    });
  }
  for (const row of galaxusRows) {
    addClaim(index, {
      channel: "galaxus",
      matchId: String(row.id),
      stockxOrderId: normalizeKey(row.stockxOrderId),
      stockxOrderNumber: normalizeKey(row.stockxOrderNumber),
    });
  }
  for (const row of stxUnitRows) {
    addClaim(index, {
      channel: "galaxus",
      matchId: `stx_unit:${String(row.id)}`,
      stockxOrderId: normalizeKey(row.stockxOrderId),
      stockxOrderNumber: normalizeKey(row.stockxOrderNumber),
    });
  }
  for (const row of shopifyRows) {
    const orderNumber = normalizeKey(row.stockxOrderNumber);
    // Synthetic / manual refs (ESS-, LOCAL-, PHYS-...) are not StockX orders: never a claim.
    if (orderNumber && SYNTHETIC_STOCKX_REF.test(orderNumber)) continue;
    addClaim(index, {
      channel: "shopify",
      matchId: String(row.id),
      stockxOrderId: normalizeKey(row.stockxOrderId),
      stockxOrderNumber: orderNumber,
    });
  }

  return index;
}

export function findStockxOrderClaim(
  index: StockxOrderClaimIndex,
  stockxOrderId?: string | null,
  stockxOrderNumber?: string | null
): StockxOrderClaim | null {
  const byId = normalizeKey(stockxOrderId);
  if (byId && index.byOrderId.has(byId)) {
    return index.byOrderId.get(byId) ?? null;
  }
  const byNum = normalizeKey(stockxOrderNumber);
  if (byNum && index.byOrderNumber.has(byNum)) {
    return index.byOrderNumber.get(byNum) ?? null;
  }
  return null;
}

export function registerStockxOrderClaim(index: StockxOrderClaimIndex, claim: StockxOrderClaim): void {
  addClaim(index, claim);
}

export type ShopifyOrderMatchClaim = {
  id: string;
  shopifyOrderName: string | null;
  shopifyLineItemId: string | null;
};

/**
 * Direct (non-indexed) lookup: is this StockX order already linked to a Shopify line?
 * The claim index keeps only the first claim per key, so a Galaxus-side guard that must
 * know specifically about Shopify queries OrderMatch itself.
 */
export async function findShopifyOrderMatchClaim(args: {
  stockxOrderNumber?: string | null;
  stockxOrderId?: string | null;
}): Promise<ShopifyOrderMatchClaim | null> {
  const num = normalizeKey(args.stockxOrderNumber);
  const id = normalizeKey(args.stockxOrderId);
  if (num && SYNTHETIC_STOCKX_REF.test(num)) return null;
  const or: any[] = [];
  if (num) or.push({ stockxOrderNumber: num });
  if (id) or.push({ stockxOrderId: id });
  if (or.length === 0) return null;
  const row = await (prisma as any).orderMatch.findFirst({
    where: or.length === 1 ? or[0] : { OR: or },
    select: { id: true, shopifyOrderName: true, shopifyLineItemId: true },
  });
  return row
    ? {
        id: String(row.id),
        shopifyOrderName: row.shopifyOrderName ?? null,
        shopifyLineItemId: row.shopifyLineItemId ?? null,
      }
    : null;
}
