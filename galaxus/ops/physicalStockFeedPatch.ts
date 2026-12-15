import { prisma } from "@/app/lib/prisma";
import { resolveAppOriginForPartnerJobs } from "@/app/lib/partnerJobOrigin";
import { patchFeedSnapshotsForProviderKeys } from "@/galaxus/exports/feedSnapshot";
import { gtinCandidates } from "@/shopify/restock/gtinNormalize";

/**
 * Re-export Galaxus snapshot rows for GTINs whose physical stock moved.
 *
 * The feed snapshot is otherwise only rebuilt nightly, so stock entered in Shopify
 * admin stayed off Galaxus (and a size back in stock kept its stale shelf price)
 * until the next rebuild. Patching runs the same export as the rebuild.
 */
const PATCH_CHUNK = Number(process.env.GALAXUS_PHYSICAL_PATCH_CHUNK ?? 200);

export function providerKeysFromRows(rows: Array<{ providerKey: string | null }>): string[] {
  const keys = new Set<string>();
  for (const row of rows) {
    const key = String(row.providerKey ?? "").trim();
    // Hand-stock listings have no marketplace offer behind them.
    if (!key || key.startsWith("SHOPIFY_HAND_")) continue;
    keys.add(key);
  }
  return Array.from(keys).sort();
}

export async function providerKeysForGtins(gtins: string[]): Promise<string[]> {
  const candidates = Array.from(new Set(gtins.flatMap((gtin) => gtinCandidates(gtin))));
  if (candidates.length === 0) return [];
  const rows = await prisma.supplierVariant.findMany({
    where: { gtin: { in: candidates }, providerKey: { not: null } },
    select: { providerKey: true },
  });
  return providerKeysFromRows(rows);
}

/** Physical GTINs stocked now or moved in the last `days` (catch-up after a mirror outage). */
export async function loadRecentPhysicalGtins(days: number): Promise<string[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const rows = await prisma.shopifyVariantLocationStock.findMany({
    where: {
      sourceType: "physical",
      gtin: { not: null },
      OR: [{ available: { gt: 0 } }, { updatedAt: { gte: since } }],
    },
    select: { gtin: true },
    distinct: ["gtin"],
  });
  return rows.map((row) => String(row.gtin ?? "").trim()).filter(Boolean);
}

export async function patchFeedForPhysicalGtins(
  gtins: string[]
): Promise<{ gtins: number; providerKeys: number; patched: number }> {
  const keys = await providerKeysForGtins(gtins);
  const origin = resolveAppOriginForPartnerJobs(null) ?? "http://127.0.0.1:3000";
  let patched = 0;
  for (let i = 0; i < keys.length; i += PATCH_CHUNK) {
    const res = await patchFeedSnapshotsForProviderKeys({
      origin,
      providerKeys: keys.slice(i, i + PATCH_CHUNK),
    });
    patched += res.patched;
  }
  return { gtins: gtins.length, providerKeys: keys.length, patched };
}
