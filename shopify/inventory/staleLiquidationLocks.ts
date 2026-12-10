import { reingestStoredStxProductForSupplierVariant } from "@/galaxus/kickdb/reingestStored";
import { prisma } from "@/app/lib/prisma";
import { LIQUIDATION_LOCATION_IDS } from "@/shopify/inventory/locationConfig";

const ANTICA_LOCATION_ID =
  (process.env.SHOPIFY_LOC_ANTICA ?? "").trim() || "gid://shopify/Location/111267217794";

/** Bussigny, Antica, THE LAB, COLD BIEN. A lock stays while any of these still hold the pair. */
function warehouseLocationIds(): string[] {
  const ids = [...LIQUIDATION_LOCATION_IDS];
  if (!ids.includes(ANTICA_LOCATION_ID)) ids.push(ANTICA_LOCATION_ID);
  return ids;
}

/**
 * Physical-stock liquidation locks (`restock:liquidation …` from the scan /
 * backfill path, `phase4:liquidation …` from convergence). They price an owned
 * pair below the StockX Buy Now ask, so they are only valid while that pair is
 * still on a warehouse shelf (Bussigny, Antica, THE LAB, COLD BIEN). Operator Galaxus liquidation (`mq2-liquidation`,
 * `galaxus-liquidation`), JMoney, gld-source and `galaxus-delist` locks are not matched.
 */
const PHYSICAL_LIQUIDATION_NOTE_RE = /^\s*(restock|phase4):liquidation/i;

/**
 * In-stock fixed-price locks (Essentials / Bape / boxers …). Released by the
 * sweep only when they still claim `manualStock > 0` and no warehouse shelf
 * holds the pair: the claimed units were sold, and the fixed price must not
 * keep selling StockX asks.
 */
const IN_STOCK_FIXED_PRICE_NOTE_RE = /^\s*in-stock:fixed-price/i;

/**
 * Locks never released automatically: gld-source partner stock (not in the
 * physical mirror), deliberate delistings (`galaxus-delist:*`) and operator
 * Galaxus liquidation prices. JMoney / Money Kickz is stopped (2026-12-09):
 * no stock is held there any more, so its locks are released like the others.
 */
const PROTECTED_MANUAL_LOCK_NOTE_RE = /gld-source|galaxus-delist|mq2-liquidation|galaxus-liquidation/i;

/** JMoney / Money Kickz retail lock notes (incl. the `;` variant). */
const JMONEY_LOCK_NOTE_RE = /jmoney-kicks|money\s*kickz/i;

export const STALE_LIQUIDATION_RELEASE_NOTE = "phase4:dropship (stale-liquidation-sweep)";

/** STX price/stock is frozen while locked (bulk sync skips manualLock rows). */
const FROZEN_MARKET_DATA_MAX_AGE_MS = 48 * 60 * 60 * 1000;

export function isPhysicalLiquidationLockNote(note: string | null | undefined): boolean {
  return PHYSICAL_LIQUIDATION_NOTE_RE.test(String(note ?? ""));
}

export function isInStockFixedPriceLockNote(note: string | null | undefined): boolean {
  return IN_STOCK_FIXED_PRICE_NOTE_RE.test(String(note ?? ""));
}

export function isProtectedManualLockNote(note: string | null | undefined): boolean {
  return PROTECTED_MANUAL_LOCK_NOTE_RE.test(String(note ?? ""));
}

export function isJmoneyLockNote(note: string | null | undefined): boolean {
  return JMONEY_LOCK_NOTE_RE.test(String(note ?? ""));
}

export const JMONEY_STOP_RELEASE_NOTE = "phase4:dropship (jmoney-stopped)";

/**
 * Sweep decision for one locked row. Liquidation locks go when the shelf is
 * empty; in-stock fixed-price locks go when the shelf is empty and the row
 * still claims manual units. Everything else is left alone.
 */
export function shouldReleaseStaleLock(input: {
  note: string | null | undefined;
  physicalQty: number;
  manualStock: number | null | undefined;
}): boolean {
  if (isProtectedManualLockNote(input.note)) return false;
  if (Number(input.physicalQty) > 0) return false;
  if (isPhysicalLiquidationLockNote(input.note)) return true;
  // JMoney is stopped: nothing is stocked there, the lock only prices StockX asks.
  if (isJmoneyLockNote(input.note)) return true;
  if (isInStockFixedPriceLockNote(input.note)) {
    return input.manualStock != null && Number(input.manualStock) > 0;
  }
  return false;
}

export const SOLD_OUT_RELEASE_NOTE = "phase4:dropship (manual-stock-sold-out)";

/**
 * DB fields to clear a physical liquidation lock. When the row's STX data is
 * older than the sync window, stock goes to 0 so the frozen ask count / buy
 * price is never republished; the next STX refresh restores live values.
 */
export function buildLiquidationReleaseData(input: {
  lastSyncAt: Date | null;
  note: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const lastSyncMs = input.lastSyncAt ? input.lastSyncAt.getTime() : 0;
  const marketDataStale = now.getTime() - lastSyncMs > FROZEN_MARKET_DATA_MAX_AGE_MS;
  return {
    manualLock: false,
    manualPrice: null,
    manualStock: null,
    manualUpdatedAt: now,
    manualNote: input.note,
    ...(marketDataStale ? { stock: 0 } : {}),
  };
}

/**
 * Release physical liquidation locks on any rows matching `where` (used before a
 * GTIN detach: a lock on a row that loses its GTIN can no longer be found by
 * convergence and would keep a below-buy price live on marketplaces forever).
 */
export async function releasePhysicalLiquidationLocksBeforeDetach(where: Record<string, unknown>) {
  const rows = await prisma.supplierVariant.findMany({
    where: { ...where, manualLock: true },
    select: { id: true, manualNote: true, lastSyncAt: true },
  });
  let released = 0;
  for (const row of rows) {
    if (!isPhysicalLiquidationLockNote(row.manualNote)) continue;
    await prisma.supplierVariant.update({
      where: { id: row.id },
      data: buildLiquidationReleaseData({
        lastSyncAt: row.lastSyncAt,
        note: "phase4:dropship (gtin detached)",
      }),
    });
    released += 1;
  }
  return released;
}

/**
 * False when the physical mirror holds no warehouse stock at all (wipe / failed
 * sync). Callers must then never read "physical = 0" as "sold".
 */
export async function physicalMirrorHasStock(): Promise<boolean> {
  const locationIds = warehouseLocationIds();
  const mirrorRows = await prisma.$queryRaw<Array<{ n: bigint }>>`
    SELECT COUNT(*)::bigint AS n
    FROM "public"."ShopifyVariantLocationStock" s
    WHERE s."sourceType" = 'physical'
      AND s."locationId" = ANY(${locationIds}::text[])
      AND s."available" > 0
  `;
  return Number(mirrorRows[0]?.n ?? 0) > 0;
}

export type SoldOutLockRelease = {
  released: boolean;
  reason?: "no-row" | "not-locked" | "protected";
  restored?: boolean;
  restoreError?: string;
};

/**
 * The manual units of a locked row sold out: lift the lock so the row goes back
 * to automatic StockX price/stock, instead of freezing `manualStock = 0` with the
 * manual price still live. Partner / delist locks are left untouched.
 */
export async function releaseManualLockAfterSoldOut(
  supplierVariantId: string,
  options: { now?: Date } = {}
): Promise<SoldOutLockRelease> {
  const row = await prisma.supplierVariant.findUnique({
    where: { supplierVariantId },
    select: { id: true, manualLock: true, manualNote: true, lastSyncAt: true },
  });
  if (!row) return { released: false, reason: "no-row" };
  if (!row.manualLock) return { released: false, reason: "not-locked" };
  if (isProtectedManualLockNote(row.manualNote)) return { released: false, reason: "protected" };

  await prisma.supplierVariant.update({
    where: { id: row.id },
    data: buildLiquidationReleaseData({
      lastSyncAt: row.lastSyncAt,
      note: SOLD_OUT_RELEASE_NOTE,
      now: options.now,
    }),
  });
  if (!supplierVariantId.startsWith("stx_")) return { released: true };
  // The bulk STX sync skipped this row while locked: put the live stock/price back now.
  const restored = await reingestStoredStxProductForSupplierVariant(supplierVariantId);
  return restored.ok
    ? { released: true, restored: true }
    : { released: true, restored: false, restoreError: restored.error };
}

type LockedLiquidationRow = {
  id: string;
  supplierVariantId: string;
  supplierProductName: string | null;
  sizeRaw: string | null;
  manualNote: string | null;
  manualPrice: string | null;
  manualStock: number | null;
  lastSyncAt: Date | null;
  svGtin: string | null;
  svProviderKey: string | null;
  mappingGtin: string | null;
  mappingProviderKey: string | null;
  physicalQty: number;
};

export type StaleLiquidationRelease = {
  supplierVariantId: string;
  name: string | null;
  size: string | null;
  gtin: string | null;
  manualPrice: number | null;
  restoredGtin: boolean;
  zeroedStaleStock: boolean;
};

export type StaleLiquidationSweepResult = {
  scanned: number;
  kept: number;
  released: StaleLiquidationRelease[];
  skippedReason?: string;
  dryRun: boolean;
};

/**
 * Release every physical liquidation lock whose pair is no longer on a
 * liquidation-lane shelf, and every in-stock fixed-price lock that still claims
 * `manualStock > 0` with an empty shelf. GTIN comes from `SupplierVariant.gtin` or, when that
 * was detached, from `VariantMapping.gtin` (the identity the feeds publish).
 * Padding-tolerant physical match. DB only — Shopify side converges after via
 * the `phase4:dropship` note (picked up by convergeAll).
 */
export async function releaseStaleLiquidationLocks(
  options: { dryRun?: boolean } = {}
): Promise<StaleLiquidationSweepResult> {
  const dryRun = Boolean(options.dryRun);
  const locationIds = warehouseLocationIds();

  // Empty mirror (wipe / failed sync) would read as "everything sold" — never act on it.
  if (!(await physicalMirrorHasStock())) {
    return { scanned: 0, kept: 0, released: [], dryRun, skippedReason: "physical_mirror_empty" };
  }

  const rows = await prisma.$queryRaw<LockedLiquidationRow[]>`
    SELECT
      sv."id",
      sv."supplierVariantId",
      sv."supplierProductName",
      sv."sizeRaw",
      sv."manualNote",
      sv."manualPrice"::text AS "manualPrice",
      sv."manualStock",
      sv."lastSyncAt",
      sv."gtin" AS "svGtin",
      sv."providerKey" AS "svProviderKey",
      vm."gtin" AS "mappingGtin",
      vm."providerKey" AS "mappingProviderKey",
      COALESCE((
        SELECT SUM(s."available")::int
        FROM "public"."ShopifyVariantLocationStock" s
        WHERE s."sourceType" = 'physical'
          AND s."locationId" = ANY(${locationIds}::text[])
          AND s."available" > 0
          AND NULLIF(LTRIM(s."gtin", '0'), '') IN (
            NULLIF(LTRIM(sv."gtin", '0'), ''),
            NULLIF(LTRIM(vm."gtin", '0'), '')
          )
      ), 0) AS "physicalQty"
    FROM "public"."SupplierVariant" sv
    LEFT JOIN "public"."VariantMapping" vm ON vm."supplierVariantId" = sv."supplierVariantId"
    WHERE sv."manualLock" = true
      AND sv."supplierVariantId" LIKE 'stx\\_%' ESCAPE '\\'
      AND (
        sv."manualNote" ILIKE 'restock:liquidation%'
        OR sv."manualNote" ILIKE 'phase4:liquidation%'
        OR (sv."manualNote" ILIKE 'in-stock:fixed-price%' AND sv."manualStock" > 0)
        OR sv."manualNote" ILIKE '%jmoney-kicks%'
      )
  `;

  const released: StaleLiquidationRelease[] = [];
  let kept = 0;
  const now = new Date();

  for (const row of rows) {
    if (
      !shouldReleaseStaleLock({
        note: row.manualNote,
        physicalQty: Number(row.physicalQty),
        manualStock: row.manualStock,
      })
    ) {
      kept += 1;
      continue;
    }

    const gtin = row.svGtin ?? row.mappingGtin ?? null;
    const restoreProviderKey = row.mappingProviderKey ?? (gtin ? `STX_${gtin}` : null);
    let restoredGtin = false;
    if (!row.svGtin && row.mappingGtin && restoreProviderKey) {
      const conflict = await prisma.supplierVariant.findFirst({
        where: {
          providerKey: restoreProviderKey,
          gtin: row.mappingGtin,
          NOT: { id: row.id },
        },
        select: { id: true },
      });
      restoredGtin = !conflict;
    }

    const data = buildLiquidationReleaseData({
      lastSyncAt: row.lastSyncAt,
      note: STALE_LIQUIDATION_RELEASE_NOTE,
      now,
    });
    if (!dryRun) {
      await prisma.supplierVariant.update({
        where: { id: row.id },
        data: {
          ...data,
          ...(restoredGtin ? { gtin: row.mappingGtin, providerKey: restoreProviderKey } : {}),
        },
      });
      // The bulk STX sync skipped this row while locked: put the live stock/price back now.
      const restored = await reingestStoredStxProductForSupplierVariant(row.supplierVariantId);
      if (!restored.ok) console.warn("[LIQUIDATION][STALE-LOCK-SWEEP] STX restore failed", row.supplierVariantId, restored.error);
    }
    released.push({
      supplierVariantId: row.supplierVariantId,
      name: row.supplierProductName,
      size: row.sizeRaw,
      gtin,
      manualPrice: row.manualPrice != null ? Number(row.manualPrice) : null,
      restoredGtin,
      zeroedStaleStock: "stock" in data,
    });
  }

  if (released.length > 0) {
    console.warn("[LIQUIDATION][STALE-LOCK-SWEEP]", dryRun ? "dry-run" : "released", {
      count: released.length,
      released: released.map((r) => `${r.supplierVariantId} ${r.gtin ?? "no-gtin"} @${r.manualPrice}`),
    });
  }

  return { scanned: rows.length, kept, released, dryRun };
}
