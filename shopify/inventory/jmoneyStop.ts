/**
 * JMoney / Money Kickz stop (decision 2026-12-09): nothing is stocked at
 * JMoney any more, all stock is in the Warehouse module.
 *
 *  - DB: every `jmoney-kicks*` manual lock is released like a sold-out lock
 *    (buildLiquidationReleaseData + STX reingest) → automatic StockX price/stock.
 *  - Shopify: every inventory level at the Money Kickz location goes to 0.
 *
 * Used by `scripts/release-jmoney-locks.ts` (dry-run by default).
 */
import crypto from "node:crypto";

import { prisma } from "@/app/lib/prisma";
import { reingestStoredStxProductForSupplierVariant } from "@/galaxus/kickdb/reingestStored";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { moneyKickzLocationId } from "@/shopify/inventory/locationConfig";
import {
  buildLiquidationReleaseData,
  isJmoneyLockNote,
  JMONEY_STOP_RELEASE_NOTE,
} from "@/shopify/inventory/staleLiquidationLocks";

/** Shopify caps one inventorySetQuantities call at 250 quantities. */
export const MONEY_KICKZ_SET_BATCH = 250;

export type JmoneyLockRow = {
  id: string;
  supplierVariantId: string;
  gtin: string | null;
  manualNote: string | null;
  manualPrice: unknown;
  manualStock: number | null;
  stock: number | null;
  lastSyncAt: Date | null;
};

export async function loadJmoneyLocks(): Promise<JmoneyLockRow[]> {
  const rows = (await prisma.supplierVariant.findMany({
    where: {
      manualLock: true,
      OR: [
        { manualNote: { contains: "jmoney-kicks", mode: "insensitive" } },
        { manualNote: { contains: "money kickz", mode: "insensitive" } },
      ],
    },
    select: {
      id: true,
      supplierVariantId: true,
      gtin: true,
      manualNote: true,
      manualPrice: true,
      manualStock: true,
      stock: true,
      lastSyncAt: true,
    },
  })) as JmoneyLockRow[];
  return rows.filter((r) => isJmoneyLockNote(r.manualNote));
}

export type JmoneyReleaseResult = {
  released: number;
  restoreFailed: Array<{ supplierVariantId: string; error: string }>;
  gtins: string[];
};

export async function releaseJmoneyLocks(
  rows: JmoneyLockRow[],
  options: { dryRun: boolean; now?: Date }
): Promise<JmoneyReleaseResult> {
  const now = options.now ?? new Date();
  const restoreFailed: JmoneyReleaseResult["restoreFailed"] = [];
  const gtins = new Set<string>();
  let released = 0;
  for (const row of rows) {
    if (row.gtin) gtins.add(row.gtin);
    if (options.dryRun) continue;
    await prisma.supplierVariant.update({
      where: { id: row.id },
      data: buildLiquidationReleaseData({
        lastSyncAt: row.lastSyncAt,
        note: JMONEY_STOP_RELEASE_NOTE,
        now,
      }),
    });
    released += 1;
    if (!row.supplierVariantId.startsWith("stx_")) continue;
    const restored = await reingestStoredStxProductForSupplierVariant(row.supplierVariantId);
    if (!restored.ok) restoreFailed.push({ supplierVariantId: row.supplierVariantId, error: restored.error });
  }
  return { released, restoreFailed, gtins: [...gtins] };
}

export type MoneyKickzLevel = {
  inventoryItemId: string;
  available: number;
  sku: string | null;
  barcode: string | null;
};

const LEVELS_QUERY = /* GraphQL */ `
query MoneyKickzLevels($loc: ID!, $after: String) {
  location(id: $loc) {
    id
    name
    inventoryLevels(first: 250, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        quantities(names: ["available"]) { name quantity }
        item { id sku variant { barcode } }
      }
    }
  }
}`;

type LevelsPage = {
  location: {
    id: string;
    name: string;
    inventoryLevels: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{
        quantities: Array<{ name: string; quantity: number }>;
        item: { id: string; sku: string | null; variant: { barcode: string | null } | null } | null;
      }>;
    };
  } | null;
};

/** Every inventory level stocked at the Money Kickz location (read only). */
export async function listMoneyKickzLevels(
  locationId: string = moneyKickzLocationId()
): Promise<{ locationName: string | null; levels: MoneyKickzLevel[] }> {
  const levels: MoneyKickzLevel[] = [];
  let after: string | null = null;
  let locationName: string | null = null;
  for (let page = 0; page < 200; page += 1) {
    const res: { data?: LevelsPage | null; errors?: Array<{ message: string }> } =
      await shopifyGraphQL<LevelsPage>(LEVELS_QUERY, { loc: locationId, after });
    if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
    const loc: LevelsPage["location"] = res.data?.location ?? null;
    if (!loc) throw new Error(`Money Kickz location not found: ${locationId}`);
    locationName = loc.name;
    for (const node of loc.inventoryLevels.nodes) {
      if (!node.item?.id) continue;
      const available = node.quantities.find((q) => q.name === "available")?.quantity ?? 0;
      levels.push({
        inventoryItemId: node.item.id,
        available,
        sku: node.item.sku ?? null,
        barcode: node.item.variant?.barcode ?? null,
      });
    }
    if (!loc.inventoryLevels.pageInfo.hasNextPage) break;
    after = loc.inventoryLevels.pageInfo.endCursor;
  }
  return { locationName, levels };
}

/** Levels to zero, in batches of at most MONEY_KICKZ_SET_BATCH. Already-zero levels are skipped. */
export function buildMoneyKickzZeroBatches(
  levels: MoneyKickzLevel[],
  batchSize: number = MONEY_KICKZ_SET_BATCH
): MoneyKickzLevel[][] {
  const toZero = levels.filter((l) => l.available !== 0);
  const batches: MoneyKickzLevel[][] = [];
  for (let i = 0; i < toZero.length; i += batchSize) batches.push(toZero.slice(i, i + batchSize));
  return batches;
}

const SET_QUANTITIES = /* GraphQL */ `
mutation MoneyKickzZero($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    userErrors { field message }
  }
}`;

/**
 * One inventorySetQuantities per batch, compare-and-set on the read quantity
 * (a level that moved since the read fails instead of being overwritten).
 * shopifyGraphQL's limiter paces calls on the shop's cost budget; `pauseMs`
 * adds a fixed gap between batches on top.
 */
export async function zeroMoneyKickzLevels(
  batches: MoneyKickzLevel[][],
  options: { locationId?: string; pauseMs?: number } = {}
): Promise<{ zeroed: number; failed: Array<{ batch: number; error: string }> }> {
  const locationId = options.locationId ?? moneyKickzLocationId();
  const pauseMs = options.pauseMs ?? 1000;
  const failed: Array<{ batch: number; error: string }> = [];
  let zeroed = 0;
  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i]!;
    try {
      const res = await shopifyGraphQL<{
        inventorySetQuantities: { userErrors: Array<{ message: string }> };
      }>(SET_QUANTITIES, {
        input: {
          name: "available",
          reason: "correction",
          referenceDocumentUri: `gid://resell-lausanne/JmoneyStop/${Date.now()}`,
          quantities: batch.map((l) => ({
            inventoryItemId: l.inventoryItemId,
            locationId,
            quantity: 0,
            changeFromQuantity: l.available,
          })),
        },
        idempotencyKey: crypto.randomUUID(),
      });
      const errs = [
        ...(res.errors ?? []).map((e) => e.message),
        ...(res.data?.inventorySetQuantities?.userErrors ?? []).map((e) => e.message),
      ];
      if (errs.length) failed.push({ batch: i, error: errs.join("; ") });
      else zeroed += batch.length;
    } catch (err: any) {
      failed.push({ batch: i, error: err?.message ?? String(err) });
    }
    if (pauseMs > 0 && i < batches.length - 1) await new Promise((r) => setTimeout(r, pauseMs));
  }
  return { zeroed, failed };
}

export function summarizeMoneyKickzLevels(levels: MoneyKickzLevel[]) {
  const stocked = levels.filter((l) => l.available > 0);
  return {
    levels: levels.length,
    stockedLevels: stocked.length,
    units: stocked.reduce((sum, l) => sum + l.available, 0),
    negativeLevels: levels.filter((l) => l.available < 0).length,
  };
}

export function summarizeJmoneyLocks(rows: JmoneyLockRow[]) {
  return {
    locks: rows.length,
    manualUnits: rows.reduce((sum, r) => sum + Math.max(0, Number(r.manualStock ?? 0)), 0),
    withStxStock: rows.filter((r) => Number(r.stock ?? 0) > 0).length,
    gtins: new Set(rows.map((r) => r.gtin).filter(Boolean)).size,
  };
}
