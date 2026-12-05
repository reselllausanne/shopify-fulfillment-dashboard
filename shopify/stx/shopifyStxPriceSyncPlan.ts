import { prisma } from "@/app/lib/prisma";
import { resolveShopifyStxListingProviderKey } from "@/galaxus/supplier/providerKey";
import {
  computeStxSellPrices,
  syncShopifyStxPricesForGtins,
  syncShopifyStxPricesForSupplierVariantIds,
} from "@/shopify/stx/syncShopifyStxPrices";
import { readLastPushedExpress, sameShopifyPush } from "@/shopify/stx/lastPushed";

const MAPPING_FAILURE_REASONS = new Set([
  "no_shopify_variant",
  "no_shopify_variant_by_size",
  "ambiguous_shopify_variant",
  "no_kickdb_handle",
]);

export type PlannedShopifyStxSyncResult = {
  offered: number;
  needsPush: number;
  unchanged: number;
  gtinsSynced: string[];
  pendingSynced: string[];
  hadMappingFailures: boolean;
  shopify: {
    synced: number;
    skipped: number;
    failed: number;
  };
};

type LastPushed = { price: number | null; express: number | null | undefined };

async function readLastPushedByProviderKeys(
  providerKeys: string[]
): Promise<Map<string, LastPushed>> {
  const out = new Map<string, LastPushed>();
  const keys = Array.from(new Set(providerKeys.map((k) => String(k ?? "").trim()).filter(Boolean)));
  if (keys.length === 0) return out;
  const cls = (prisma as any).channelListingState;
  if (!cls?.findMany) return out;
  try {
    const rows = await cls.findMany({
      where: { channel: "SHOPIFY", providerKey: { in: keys } },
      select: { providerKey: true, lastPushedPrice: true, metadataJson: true },
    });
    for (const row of rows as Array<{ providerKey: string; lastPushedPrice: unknown; metadataJson?: unknown }>) {
      const v = row.lastPushedPrice == null ? null : Number(row.lastPushedPrice);
      out.set(String(row.providerKey), {
        price: Number.isFinite(v as number) ? (v as number) : null,
        express: readLastPushedExpress(row.metadataJson),
      });
    }
  } catch {
    /* ignore */
  }
  return out;
}

/**
 * SSE / ingest path: DB is always updated first; Shopify gets a write only when
 * the normal or express sell price moved vs last push (zero GraphQL when unchanged).
 */
export async function filterSupplierVariantsNeedingShopifyPricePush(
  supplierVariantIds: string[]
): Promise<{
  gtins: string[];
  pendingNoGtin: string[];
  unchanged: number;
}> {
  const ids = Array.from(
    new Set(
      supplierVariantIds.map((id) => String(id ?? "").trim()).filter((id) => id.startsWith("stx_"))
    )
  );
  const gtins: string[] = [];
  const pendingNoGtin: string[] = [];
  let unchanged = 0;
  if (ids.length === 0) return { gtins, pendingNoGtin, unchanged };

  // One findMany (+ one CLS batch) instead of N× findFirst — keep-current batches were hanging here.
  const rows = await prisma.supplierVariant.findMany({
    where: {
      supplierVariantId: { in: ids },
      manualLock: false,
      stock: { gt: 0 },
    },
    select: {
      supplierVariantId: true,
      providerKey: true,
      gtin: true,
      deliveryType: true,
      price: true,
      standardBuyPrice: true,
      expressBuyPrice: true,
      supplierProductName: true,
      supplierBrand: true,
      mappings: {
        orderBy: { updatedAt: "desc" },
        take: 1,
        select: { kickdbVariant: { select: { product: { select: { urlKey: true } } } } },
      },
    },
  });

  const providerKeys: string[] = [];
  const computedById = new Map<
    string,
    { normalSell: number | null; expressSell: number | null; providerKey: string | null; gtin: string | null }
  >();
  for (const row of rows) {
    const handle = row.mappings?.[0]?.kickdbVariant?.product?.urlKey ?? null;
    const { normalSell, expressSell } = computeStxSellPrices({
      stxRow: {
        deliveryType: row.deliveryType ?? null,
        price: row.price,
        standardBuyPrice: row.standardBuyPrice,
        expressBuyPrice: row.expressBuyPrice,
        supplierProductName: row.supplierProductName ?? null,
        supplierBrand: row.supplierBrand ?? null,
      },
      productHandle: handle,
    });
    const providerKey = resolveShopifyStxListingProviderKey({
      providerKey: row.providerKey,
      gtin: row.gtin,
      supplierVariantId: row.supplierVariantId,
    });
    if (providerKey) providerKeys.push(providerKey);
    computedById.set(row.supplierVariantId, {
      normalSell,
      expressSell,
      providerKey,
      gtin: row.gtin ? String(row.gtin) : null,
    });
  }

  const lastByKey = await readLastPushedByProviderKeys(providerKeys);
  for (const row of rows) {
    const computed = computedById.get(row.supplierVariantId);
    if (!computed) continue;
    const lastPushed = (computed.providerKey != null ? lastByKey.get(computed.providerKey) : null) ?? {
      price: null,
      express: undefined,
    };
    if (computed.normalSell == null || sameShopifyPush(lastPushed, computed)) {
      unchanged += 1;
      continue;
    }
    if (computed.gtin) gtins.push(computed.gtin);
    else pendingNoGtin.push(row.supplierVariantId);
  }

  return { gtins, pendingNoGtin, unchanged };
}

export async function runPlannedShopifyStxPriceSyncForSupplierVariantIds(
  supplierVariantIds: string[]
): Promise<PlannedShopifyStxSyncResult> {
  const offered = supplierVariantIds.length;
  const { gtins, pendingNoGtin, unchanged } =
    await filterSupplierVariantsNeedingShopifyPricePush(supplierVariantIds);

  let synced = 0;
  let skipped = 0;
  let failed = 0;
  let hadMappingFailures = false;

  if (gtins.length > 0) {
    const r = await syncShopifyStxPricesForGtins(Array.from(new Set(gtins)));
    synced += r.synced;
    skipped += r.skipped;
    failed += r.failed;
    for (const row of r.results) {
      if (row.ok) continue;
      if (row.reason && MAPPING_FAILURE_REASONS.has(row.reason)) hadMappingFailures = true;
    }
  }
  if (pendingNoGtin.length > 0) {
    const r = await syncShopifyStxPricesForSupplierVariantIds(
      Array.from(new Set(pendingNoGtin))
    );
    synced += r.synced;
    skipped += r.skipped;
    failed += r.failed;
    for (const row of r.results) {
      if (row.ok) continue;
      if (row.reason && MAPPING_FAILURE_REASONS.has(row.reason)) hadMappingFailures = true;
    }
  }

  return {
    offered,
    needsPush: gtins.length + pendingNoGtin.length,
    unchanged,
    gtinsSynced: gtins,
    pendingSynced: pendingNoGtin,
    hadMappingFailures,
    shopify: { synced, skipped, failed },
  };
}

/** Python consumer fallback when TS cannot map a Shopify variant. */
export async function bumpKickdbRawFetchedAtForPythonRetry(
  kickdbProductId: string
): Promise<void> {
  const id = String(kickdbProductId ?? "").trim();
  if (!id) return;
  await prisma.kickDBProduct.updateMany({
    where: { kickdbProductId: id },
    data: { rawFetchedAt: new Date(), updatedAt: new Date() },
  });
}

export function isTcgPriorityProductName(name: string | null | undefined): boolean {
  const t = String(name ?? "").toLowerCase();
  return /\b(pokemon|pokémon|tcg|trading card|booster box|booster pack|elite trainer)\b/.test(t);
}
