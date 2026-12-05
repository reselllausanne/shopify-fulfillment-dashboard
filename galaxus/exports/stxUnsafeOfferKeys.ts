import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import {
  GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF,
  galaxusStxLockedDenom,
} from "@/galaxus/exports/pricing";

/**
 * STX keys Galaxus can still buy at terms we no longer offer: the last file said
 * "in stock", but the DB now says either sold out, or a buy price the published
 * PurchasePrice no longer covers.
 *
 * When the live export drops such a key (price cap, assortment gate, no ask),
 * silently omitting it leaves the old cheap offer on sale. The stock export must
 * send QuantityOnStock=0 for it.
 */
export async function findUnsafeStxOfferKeys(
  scopeKeys?: ReadonlyArray<string> | null,
  options: { limit?: number; timeoutSec?: number } = {}
): Promise<string[]> {
  const denom = galaxusStxLockedDenom();
  if (!(denom > 0)) return [];
  const limit = Math.max(1, Math.floor(options.limit ?? 100_000));
  const timeoutSec = Math.max(10, Math.floor(options.timeoutSec ?? 300));
  const scope = scopeKeys?.length
    ? Prisma.sql`AND s."providerKey" = ANY(${Array.from(scopeKeys)}::text[])`
    : Prisma.empty;
  const expected = Prisma.sql`ceil((sv.price + ${GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF}::numeric) / ${denom}::numeric * 100) / 100`;

  const rows = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${timeoutSec}s'`);
      return tx.$queryRaw<Array<{ providerKey: string }>>(Prisma.sql`
        SELECT s."providerKey" AS "providerKey"
        FROM "GalaxusFeedStockSnapshot" s
        JOIN "SupplierVariant" sv ON sv."providerKey" = s."providerKey"
        LEFT JOIN "GalaxusFeedOfferSnapshot" o ON o."providerKey" = s."providerKey"
        WHERE s."providerKey" LIKE 'STX\_%'
          ${scope}
          AND coalesce((s."rowJson"->>'QuantityOnStock')::numeric, 0) > 0
          AND sv."manualLock" IS DISTINCT FROM true
          AND (
            sv.stock <= 0
            OR (o."rowJson"->>'PurchasePriceExclVat_CHF')::numeric < 0.98 * ${expected}
          )
        LIMIT ${limit}`);
    },
    { timeout: (timeoutSec + 30) * 1000, maxWait: 30_000 }
  );
  return rows.map((r) => r.providerKey);
}
