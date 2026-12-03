import { Prisma } from "@prisma/client";
import { prisma, prismaDirect } from "@/app/lib/prisma";
import { listStxBrandBuckets } from "@/galaxus/exports/stxBrandBuckets";

/** Focus brands we actually sell (Nike, UGG, New Balance, …). */
export const STX_FOCUS_REFRESH_MAX_AGE_HOURS = 48;

export type StxRefreshTarget = {
  kickdbProductId: string;
  urlKey: string | null;
};

/**
 * Focus-brand rows that are already overdue go first. The rest of the shard
 * stays stalest-first so the whole catalog still rotates.
 */
export function mergeStxRefreshTargets(
  priority: StxRefreshTarget[],
  rest: StxRefreshTarget[],
  limit: number
): StxRefreshTarget[] {
  const cap = Math.max(0, Math.floor(limit));
  const out: StxRefreshTarget[] = [];
  const seen = new Set<string>();
  for (const row of [...priority, ...rest]) {
    const id = String(row.kickdbProductId ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ kickdbProductId: id, urlKey: row.urlKey ?? null });
    if (out.length >= cap) break;
  }
  return out;
}

/** In-stock focus-brand products whose KickDB fetch is older than 48h. */
export async function loadFocusBrandOverdueProducts(
  limit: number,
  now = new Date()
): Promise<StxRefreshTarget[]> {
  const n = Math.max(0, Math.floor(limit));
  if (n === 0) return [];
  const cutoff = new Date(now.getTime() - STX_FOCUS_REFRESH_MAX_AGE_HOURS * 60 * 60 * 1000);
  const brands = listStxBrandBuckets().focus;
  const db = prismaDirect ?? prisma;
  const rows = await db.$queryRaw<Array<{ kickdbProductId: string; urlKey: string | null }>>(
    Prisma.sql`
      SELECT p."kickdbProductId" AS "kickdbProductId",
             p."urlKey" AS "urlKey"
      FROM "SupplierVariant" sv
      INNER JOIN "VariantMapping" m ON m."supplierVariantId" = sv."supplierVariantId"
      INNER JOIN "KickDBVariant" kv ON kv.id = m."kickdbVariantId"
      INNER JOIN "KickDBProduct" p ON p.id = kv."productId"
      WHERE sv."providerKey" LIKE 'STX\\_%'
        AND sv.stock > 0
        AND COALESCE(sv."manualLock", false) = false
        AND lower(btrim(COALESCE(sv."supplierBrand", ''))) IN (${Prisma.join(brands)})
        AND COALESCE(p."notFound", false) = false
        AND (p."lastFetchedAt" IS NULL OR p."lastFetchedAt" < ${cutoff})
      GROUP BY p."kickdbProductId", p."urlKey", p."lastFetchedAt"
      ORDER BY p."lastFetchedAt" ASC NULLS FIRST
      LIMIT ${n}
    `
  );
  return rows
    .map((row) => ({
      kickdbProductId: String(row.kickdbProductId ?? "").trim(),
      urlKey: row.urlKey ?? null,
    }))
    .filter((row) => row.kickdbProductId.length > 0);
}
