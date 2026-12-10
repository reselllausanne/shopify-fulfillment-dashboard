import { prisma } from "@/app/lib/prisma";
import { resolveAppOriginForPartnerJobs } from "@/app/lib/partnerJobOrigin";
import {
  patchFeedSnapshotsForProviderKeys,
  invalidateFeedSnapshot,
  startFeedSnapshotRebuildAsync,
} from "@/galaxus/exports/feedSnapshot";
import { countPendingFeedPushTriggers, startFeedPushAsync } from "@/galaxus/ops/feedPipelineCore";
import { decideStxFeedPush, stxPushMinIntervalMs } from "@/galaxus/ops/stxFeedPushDecision";
import { buildProviderKey } from "@/galaxus/supplier/providerKey";

const DEBOUNCE_MS = 45_000;
/** Armed when a wave is patched inside the push interval: one push when the slot opens. */
let deferredPushTimer: ReturnType<typeof setTimeout> | null = null;
const ID_CHUNK = 5_000;
/**
 * Above this, invalidate snapshot instead of per-key HTTP patch (full live until rebuild).
 * A full rebuild takes ~5h, during which every push runs the heavy live export and
 * patches no-op. Ordinary stx-refresh waves reach 50-75k keys and kept the snapshot
 * invalid under the old 25k cap; patching 100k keys is ~8 minutes.
 */
const PATCH_KEY_CAP = Number(process.env.GALAXUS_STX_PATCH_KEY_CAP ?? 150_000);
const PATCH_CHUNK = Number(process.env.GALAXUS_STX_PATCH_CHUNK ?? 200);

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
const pendingSupplierVariantIds = new Set<string>();

function cleanSvIds(ids: Iterable<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (id) out.add(id);
  }
  return Array.from(out);
}

/**
 * Resolve Galaxus providerKeys for refreshed STX variants.
 * Includes both SupplierVariant.providerKey and VariantMapping.providerKey (GTIN drift).
 */
export async function resolveGalaxusProviderKeysForSupplierVariantIds(
  supplierVariantIds: string[]
): Promise<string[]> {
  const ids = cleanSvIds(supplierVariantIds);
  if (ids.length === 0) return [];

  if (ids.length > ID_CHUNK) {
    const all = new Set<string>();
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      for (const key of await resolveGalaxusProviderKeysForSupplierVariantIds(ids.slice(i, i + ID_CHUNK))) {
        all.add(key);
      }
    }
    return Array.from(all);
  }

  const prismaAny = prisma as any;
  const [variants, mappings] = await Promise.all([
    prismaAny.supplierVariant.findMany({
      where: { supplierVariantId: { in: ids } },
      select: { providerKey: true, gtin: true, supplierVariantId: true },
    }),
    prismaAny.variantMapping.findMany({
      where: { supplierVariantId: { in: ids } },
      select: { providerKey: true, gtin: true, supplierVariantId: true },
    }),
  ]);

  const keys = new Set<string>();
  for (const row of variants as Array<{
    providerKey?: string | null;
    gtin?: string | null;
    supplierVariantId?: string;
  }>) {
    const pk = String(row.providerKey ?? "").trim();
    if (pk) keys.add(pk);
    const built = buildProviderKey(row.gtin, row.supplierVariantId);
    if (built) keys.add(built);
  }
  for (const row of mappings as Array<{
    providerKey?: string | null;
    gtin?: string | null;
    supplierVariantId?: string;
  }>) {
    const pk = String(row.providerKey ?? "").trim();
    if (pk) keys.add(pk);
    const built = buildProviderKey(row.gtin, row.supplierVariantId);
    if (built) keys.add(built);
  }
  return Array.from(keys);
}

/**
 * Prefer VariantMapping GTIN as Galaxus identity: copy mapping.gtin + providerKey onto SV
 * when they differ (DualSense-class orphan: SV.providerKey ≠ mapping.providerKey).
 */
export async function alignStxSupplierVariantKeysToMappings(
  supplierVariantIds: string[]
): Promise<{ aligned: number }> {
  const ids = cleanSvIds(supplierVariantIds);
  if (ids.length === 0) return { aligned: 0 };
  if (ids.length > ID_CHUNK) {
    let total = 0;
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      total += (await alignStxSupplierVariantKeysToMappings(ids.slice(i, i + ID_CHUNK))).aligned;
    }
    return { aligned: total };
  }

  const prismaAny = prisma as any;
  const mappings = await prismaAny.variantMapping.findMany({
    where: {
      supplierVariantId: { in: ids },
      providerKey: { startsWith: "STX_" },
      gtin: { not: null },
    },
    select: { supplierVariantId: true, providerKey: true, gtin: true },
  });

  if (mappings.length === 0) return { aligned: 0 };

  // One read for the whole chunk, then an UPDATE only for the rows that differ. The loop used
  // to send one "update if different" statement per mapping: 4M statements a month for 8.6k
  // rows actually changed. The comparison mirrors the SQL guard below (`<>`: a NULL
  // providerKey / gtin never counts as different), and that guard still runs in the UPDATE.
  const current: Array<{
    supplierVariantId: string;
    providerKey: string | null;
    gtin: string | null;
  }> = await prismaAny.supplierVariant.findMany({
    where: {
      supplierVariantId: {
        in: Array.from(
          new Set(
            mappings.map((m: { supplierVariantId: string }) =>
              String(m.supplierVariantId ?? "").trim()
            )
          )
        ).filter(Boolean),
      },
    },
    select: { supplierVariantId: true, providerKey: true, gtin: true },
  });
  const currentBySvId = new Map(current.map((row) => [row.supplierVariantId, row]));

  let aligned = 0;
  for (const m of mappings as Array<{
    supplierVariantId: string;
    providerKey: string | null;
    gtin: string | null;
  }>) {
    const svId = String(m.supplierVariantId ?? "").trim();
    const mapPk = String(m.providerKey ?? "").trim();
    const mapGtin = String(m.gtin ?? "").trim();
    if (!svId || !mapPk || !mapGtin) continue;

    const expected = buildProviderKey(mapGtin, svId) ?? mapPk;
    const row = currentBySvId.get(svId);
    if (!row) continue;
    const differs =
      (row.providerKey != null && row.providerKey !== expected) ||
      (row.gtin != null && row.gtin !== mapGtin);
    if (!differs) continue;

    const updated = await prismaAny.supplierVariant.updateMany({
      where: {
        supplierVariantId: svId,
        OR: [{ providerKey: { not: expected } }, { gtin: { not: mapGtin } }],
      },
      data: { providerKey: expected, gtin: mapGtin },
    });
    aligned += Number(updated?.count ?? 0);
  }
  return { aligned };
}

async function patchKeysInChunks(origin: string, providerKeys: string[]): Promise<number> {
  let patched = 0;
  for (let i = 0; i < providerKeys.length; i += PATCH_CHUNK) {
    const chunk = providerKeys.slice(i, i + PATCH_CHUNK);
    const res = await patchFeedSnapshotsForProviderKeys({ origin, providerKeys: chunk });
    patched += res.patched;
  }
  return patched;
}

/**
 * After STX price/stock land in DB: patch Galaxus snapshots + one stock-price SFTP.
 * Debounced across refresh waves. Not dual stock+price; not fake manual-pricing.
 */
export function scheduleStxRefreshMarketplaceFeedPush(
  supplierVariantIds: Array<string | null | undefined>
): void {
  for (const id of cleanSvIds(supplierVariantIds)) {
    pendingSupplierVariantIds.add(id);
  }
  if (pendingSupplierVariantIds.size === 0) return;

  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    const ids = Array.from(pendingSupplierVariantIds);
    pendingSupplierVariantIds.clear();
    void runStxRefreshMarketplaceFeedPush(ids).catch((err) => {
      console.error("[stx-refresh][galaxus-feed] unhandled", err);
    });
  }, DEBOUNCE_MS);
}

/**
 * Fire the pending debounced push now. Long-running ingests (worker-pckt-changes writes
 * ~3 products/s for 20-30 min per price wave) reset the 45 s debounce on every product,
 * so without this Galaxus would only see the wave once the whole tick ends.
 */
export function flushStxRefreshMarketplaceFeedPush(): { flushed: number } {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  const ids = Array.from(pendingSupplierVariantIds);
  pendingSupplierVariantIds.clear();
  if (ids.length === 0) return { flushed: 0 };
  void runStxRefreshMarketplaceFeedPush(ids).catch((err) => {
    console.error("[stx-refresh][galaxus-feed] unhandled", err);
  });
  return { flushed: ids.length };
}

export async function runStxRefreshMarketplaceFeedPush(
  supplierVariantIds: string[]
): Promise<{
  ok: boolean;
  providerKeys: number;
  patched?: number;
  invalidated?: boolean;
  /** Set when the push waited for the cadence slot (snapshot patched, export later). */
  deferredMs?: number;
  error?: string;
}> {
  const ids = cleanSvIds(supplierVariantIds);
  if (ids.length === 0) return { ok: true, providerKeys: 0 };

  try {
    const align = await alignStxSupplierVariantKeysToMappings(ids);
    if (align.aligned > 0) {
      console.info("[stx-refresh][galaxus-feed] aligned SV keys to mappings", align);
    }
  } catch (err: any) {
    console.warn("[stx-refresh][galaxus-feed] key align failed", err?.message ?? err);
  }

  const providerKeys = await resolveGalaxusProviderKeysForSupplierVariantIds(ids);
  if (providerKeys.length === 0) return { ok: true, providerKeys: 0 };

  const origin = resolveAppOriginForPartnerJobs(null) ?? "http://127.0.0.1:3000";

  try {
    let patched = 0;
    let invalidated = false;

    if (providerKeys.length > PATCH_KEY_CAP) {
      await invalidateFeedSnapshot();
      invalidated = true;
      // Re-arm the snapshot immediately: while it is invalid every push runs a live
      // full-catalog export (slow + heavy DB egress), so don't wait for the next
      // scheduled rebuild. Enqueue is idempotent (409 when already running).
      const rebuild = await startFeedSnapshotRebuildAsync(origin).catch((err: any) => ({
        ok: false,
        error: err?.message ?? String(err),
      }));
      console.info("[stx-refresh][galaxus-feed] invalidated snapshot (key cap)", {
        keys: providerKeys.length,
        cap: PATCH_KEY_CAP,
        rebuildQueued: rebuild.ok,
        rebuildError: rebuild.ok ? undefined : rebuild.error,
      });
    } else {
      patched = await patchKeysInChunks(origin, providerKeys);
    }

    // One combined upload (stock+offer), not two separate SFTP runs, and not more often
    // than GALAXUS_STX_PUSH_MIN_INTERVAL_MIN: the snapshot already holds the new prices.
    const decision = await stxFeedPushDecision();
    if (!decision.push) {
      armDeferredStxPush(origin, decision.waitMs);
      console.info("[stx-refresh][galaxus-feed] patched, stock-price push deferred", {
        keys: providerKeys.length,
        patched,
        invalidated,
        reason: decision.reason,
        waitMin: Math.ceil(decision.waitMs / 60_000),
      });
      return { ok: true, providerKeys: providerKeys.length, patched, invalidated, deferredMs: decision.waitMs };
    }
    const push = await startFeedPushAsync({
      origin,
      scope: "stock-price",
      triggerSource: "stx-refresh",
    });
    console.info("[stx-refresh][galaxus-feed] patched + stock-price push", {
      keys: providerKeys.length,
      patched,
      invalidated,
      pushOk: push.ok,
      queued: push.queued,
      runId: push.runId,
    });
    return {
      ok: Boolean(push.ok),
      providerKeys: providerKeys.length,
      patched,
      invalidated,
    };
  } catch (err: any) {
    console.error("[stx-refresh][galaxus-feed] failed", err);
    return { ok: false, providerKeys: providerKeys.length, error: err?.message ?? String(err) };
  }
}

/** Newest stx-refresh stock-price run (active or done) + pending triggers → push now or wait. */
async function stxFeedPushDecision(): Promise<ReturnType<typeof decideStxFeedPush>> {
  const minIntervalMs = stxPushMinIntervalMs();
  if (minIntervalMs <= 0) return { push: true, reason: "interval_off" };
  try {
    const prismaAny = prisma as any;
    const [last, pending] = await Promise.all([
      prismaAny.galaxusFeedRun.findFirst({
        where: { triggerSource: "stx-refresh", scope: { in: ["stock-price", "full"] } },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true },
      }) as Promise<{ startedAt: Date } | null>,
      countPendingFeedPushTriggers("stock-price") as Promise<number>,
    ]);
    return decideStxFeedPush({ lastRunStartedAt: last?.startedAt ?? null, pendingTriggers: Number(pending ?? 0), minIntervalMs });
  } catch (err: any) {
    // Fail open: the old behaviour (push every wave) is the safe side for freshness.
    console.warn("[stx-refresh][galaxus-feed] push cadence lookup failed — pushing", err?.message ?? err);
    return { push: true, reason: "no_recent_run" };
  }
}

/**
 * A wave patched inside the interval still has to reach Galaxus once the slot opens, even if
 * no further wave comes (end of a pckt tick). One timer per process; the queue coalesces
 * duplicates if two processes fire together.
 */
function armDeferredStxPush(origin: string, waitMs: number): void {
  if (deferredPushTimer || waitMs <= 0) return;
  deferredPushTimer = setTimeout(() => {
    deferredPushTimer = null;
    void startFeedPushAsync({ origin, scope: "stock-price", triggerSource: "stx-refresh" })
      .then((push) => console.info("[stx-refresh][galaxus-feed] deferred stock-price push", { pushOk: push.ok, queued: push.queued, runId: push.runId }))
      .catch((err) => console.error("[stx-refresh][galaxus-feed] deferred push failed", err));
  }, waitMs + 1_000);
  deferredPushTimer.unref?.();
}

/** @internal test helper */
export function resetStxRefreshFeedPushDebounceForTests(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  if (deferredPushTimer) clearTimeout(deferredPushTimer);
  deferredPushTimer = null;
  pendingSupplierVariantIds.clear();
}
