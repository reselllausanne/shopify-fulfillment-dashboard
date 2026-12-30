/**
 * pckt.sh → our DB. Two entry points:
 *
 *   ingestPcktProduct(idOrSlug)      full product (0.4 credit): sizes, barcodes, images, lanes.
 *   ingestPcktPricesForProducts(ids) lanes only, 20 products per credit-0.4 call; merged into the
 *                                    stored payload like a KicksDB price tick.
 *
 * Both end in `upsertKickdbProductPayload`, which owns the DB write path (KickDBProduct /
 * KickDBVariant / SupplierVariant / VariantMapping, lost-offer zeroing, Galaxus feed
 * scheduling, `stockChangedAt` for the Python consumer). Shopify prices are published by
 * scripts/shopify-price-publish-cron.sh, so the per-size inline push stays off.
 */
import { isHiddenStxVariant } from "@/galaxus/stx/variantPriceLanes";
import { prisma } from "@/app/lib/prisma";
import { upsertKickdbProductPayload, type KickdbUpsertResult } from "@/galaxus/kickdb/upsertProduct";
import { goatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { pcktClient, PcktNotFoundError } from "./client";
import { applyLanesToCompatPayload } from "./compat";
import { fetchPcktProductCompat } from "./fetch";
import { goatRuleFromEnv, withGoatOffer } from "./goatLane";
import { loadGoatOffers } from "./goatPrices";
import { lanesFromPriceItems } from "./snapshot";

export { fetchPcktProductCompat } from "./fetch";

/**
 * DB writes per product are ~10 round trips (≈2 s through the Supabase pooler) while
 * their execution time is ~0.2 s, so products of a batch are written in parallel.
 */
export function pcktIngestConcurrency(): number {
  const n = Number(process.env.PCKT_INGEST_CONCURRENCY ?? 8);
  return Number.isFinite(n) && n >= 1 ? Math.min(32, Math.floor(n)) : 8;
}

/**
 * Chunks of 20 products processed at once. A chunk waits for its slowest product (16-21 s
 * seen on prod on 2026-12-10, while the median product takes ~1.3 s, almost all of it
 * network round trips to the database), so one chunk at a time left most slots idle.
 * Products in flight = chunk concurrency × PCKT_INGEST_CONCURRENCY.
 */
export function pcktIngestChunkConcurrency(): number {
  const n = Number(process.env.PCKT_INGEST_CHUNK_CONCURRENCY ?? 2);
  return Number.isFinite(n) && n >= 1 ? Math.min(6, Math.floor(n)) : 2;
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PcktProductIngestResult =
  | { ok: true; kickdbProductId: string; notFound: false; upsert: KickdbUpsertResult }
  | { ok: true; kickdbProductId: string; notFound: true; stockZeroed: number }
  | { ok: false; kickdbProductId: string | null; error: string };

export async function ingestPcktProduct(
  idOrSlug: string,
  options: { skipShopifyPriceSync?: boolean } = {}
): Promise<PcktProductIngestResult> {
  const clean = String(idOrSlug ?? "").trim();
  if (!clean) return { ok: false, kickdbProductId: null, error: "empty_id" };
  try {
    const payload = await fetchPcktProductCompat(clean);
    const upsert = await upsertKickdbProductPayload({
      data: payload,
      skipShopifyPriceSync: options.skipShopifyPriceSync ?? true,
    });
    if (!upsert.ok) return { ok: false, kickdbProductId: String(payload.id), error: upsert.error };
    return { ok: true, kickdbProductId: String(payload.id), notFound: false, upsert };
  } catch (err) {
    if (err instanceof PcktNotFoundError && UUID_RE.test(clean)) {
      // Delisted at StockX: zero every linked STX size (price kept), same as the KicksDB 404 path.
      const res = await upsertKickdbProductPayload({ data: { id: clean }, notFound: true });
      const stockZeroed = res.ok && "delisted" in res ? res.stockZeroed : 0;
      return { ok: true, kickdbProductId: clean, notFound: true, stockZeroed };
    }
    return { ok: false, kickdbProductId: UUID_RE.test(clean) ? clean : null, error: err instanceof Error ? err.message : String(err) };
  }
}

export type PcktPricesIngestResult = {
  requested: number;
  /** Products whose lanes were merged and written. */
  updated: number;
  /**
   * Re-read with the same asks as stored: only `lastFetchedAt` is stamped (one bulk
   * UPDATE per batch of 20), the ~10 round trips of a full write are skipped.
   */
  unchanged: number;
  /** Known to us but with no stored payload: fetched in full instead. */
  fullFetched: number;
  /**
   * Not returned by `/prices` for this market (unknown there, or no size has any lane).
   * With `resolveAbsent` (default) each is fetched in full: a 404 flags it delisted and a
   * product without lanes zeroes its sizes, so the daily sweep does not re-select it.
   */
  absent: string[];
  errors: Array<{ productId: string; error: string }>;
  stockZeroed: number;
  supplierVariantsTouched: number;
};

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/**
 * Lane refresh for known products. Absent products are reported, never zeroed: the
 * `/prices` endpoint omits products it does not know, which is not "sold out".
 */
export async function ingestPcktPricesForProducts(
  productIds: string[],
  options: {
    onProgress?: (done: number, total: number) => void;
    /** Products just dealt with (written, unchanged or reported as errors): a restart does not read them again. */
    onBatchDone?: (ids: string[]) => void;
    resolveAbsent?: boolean;
    concurrency?: number;
    /** Default true: a product whose asks did not move is only stamped, not rewritten. */
    skipUnchanged?: boolean;
    /** Chunks of 20 in flight (default PCKT_INGEST_CHUNK_CONCURRENCY, 2). */
    chunkConcurrency?: number;
  } = {}
): Promise<PcktPricesIngestResult> {
  const ids = Array.from(new Set(productIds.map((s) => String(s ?? "").trim()).filter((s) => UUID_RE.test(s))));
  const result: PcktPricesIngestResult = {
    requested: ids.length,
    updated: 0,
    unchanged: 0,
    fullFetched: 0,
    absent: [],
    errors: [],
    stockZeroed: 0,
    supplierVariantsTouched: 0,
  };
  if (ids.length === 0) return result;
  const client = pcktClient();
  const tickAt = new Date().toISOString();
  const resolveAbsent = options.resolveAbsent ?? true;
  const concurrency = options.concurrency ?? pcktIngestConcurrency();
  const skipUnchanged = options.skipUnchanged ?? process.env.PCKT_SKIP_UNCHANGED !== "0";
  let done = 0;

  const addFull = (full: PcktProductIngestResult, productId: string) => {
    if (!full.ok) {
      result.errors.push({ productId, error: full.error });
      return;
    }
    result.fullFetched += 1;
    if (full.notFound) result.stockZeroed += full.stockZeroed;
    else if ("supplierVariantSync" in full.upsert) {
      result.stockZeroed += full.upsert.supplierVariantSync.stockZeroed;
      result.supplierVariantsTouched += full.upsert.supplierVariantSync.created + full.upsert.supplierVariantSync.updated;
    }
  };

  const chunkConcurrency = options.chunkConcurrency ?? pcktIngestChunkConcurrency();
  await mapPool(chunk(ids, 20), chunkConcurrency, async (batch) => {
    let items;
    try {
      items = await client.getCatalogPrices(batch);
    } catch (err) {
      for (const productId of batch) result.errors.push({ productId, error: err instanceof Error ? err.message : String(err) });
      done += batch.length;
      options.onProgress?.(done, ids.length);
      return;
    }
    const lanesByProduct = lanesFromPriceItems(items);
    const stored = await prisma.$queryRawUnsafe<Array<{ kickdbProductId: string; rawJson: unknown }>>(
      `SELECT "kickdbProductId", "rawJson" FROM "KickDBProduct" WHERE "kickdbProductId" = ANY($1::text[])`,
      batch
    );
    const rawById = new Map(stored.map((r) => [r.kickdbProductId, r.rawJson]));
    const goat = await loadGoatOffers(batch);
    const goatCost = await goatCostModel();
    const unchangedIds: string[] = [];

    await mapPool(batch, concurrency, async (productId) => {
      const lanes = lanesByProduct.get(productId);
      try {
        if (!lanes) {
          result.absent.push(productId);
          if (resolveAbsent) addFull(await ingestPcktProduct(productId), productId);
          return;
        }
        const existing = rawById.get(productId);
        if (!existing || typeof existing !== "object" || !Array.isArray((existing as any).variants)) {
          addFull(await ingestPcktProduct(productId), productId);
          return;
        }
        const stockx = {
          ...applyLanesToCompatPayload(existing as Record<string, unknown>, lanes, tickAt),
          price_rule: PCKT_PRICE_RULE,
          hidden_sizes_dropped: true,
        };
        const merged = withGoatOffer(stockx, goat.get(productId)?.offer ?? null, goatCost, { rule: goatRuleFromEnv(), previous: existing });
        if (skipUnchanged && !needsPriceRuleRewrite(existing, merged) && !needsHiddenSizeRewrite(existing, merged) && compatAskSignature(existing) === compatAskSignature(merged)) {
          unchangedIds.push(productId);
          return;
        }
        const res = await upsertKickdbProductPayload({ data: merged, priceOnly: true, existingRaw: existing, skipShopifyPriceSync: true, goat: goat.get(productId) ?? null });
        if (!res.ok) {
          result.errors.push({ productId, error: res.error });
          return;
        }
        result.updated += 1;
        if ("supplierVariantSync" in res) {
          result.stockZeroed += res.supplierVariantSync.stockZeroed;
          result.supplierVariantsTouched += res.supplierVariantSync.created + res.supplierVariantSync.updated;
        }
      } catch (err) {
        result.errors.push({ productId, error: err instanceof Error ? err.message : String(err) });
      }
    });
    if (unchangedIds.length > 0) {
      try {
        await prisma.$executeRawUnsafe(
          `UPDATE "KickDBProduct" SET "lastFetchedAt" = NOW() WHERE "kickdbProductId" = ANY($1::text[])`,
          unchangedIds
        );
        result.unchanged += unchangedIds.length;
      } catch (err) {
        for (const productId of unchangedIds) result.errors.push({ productId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    done += batch.length;
    options.onBatchDone?.(batch);
    options.onProgress?.(done, ids.length);
  });
  return result;
}

/**
 * Bump when the rule turning stored asks into prices changes: products it affects are
 * rewritten once on their next read, even though their asks did not move.
 */
export const PCKT_PRICE_RULE = "shopify-express-expedited";

/** Stored under an older rule and has an express lane (the only prices the rule touches). */
export function needsPriceRuleRewrite(existing: unknown, merged: unknown): boolean {
  if ((existing as any)?.price_rule === PCKT_PRICE_RULE) return false;
  const variants = Array.isArray((merged as any)?.variants) ? ((merged as any).variants as Array<Record<string, unknown>>) : [];
  return variants.some(
    (v) => Array.isArray(v.prices) && (v.prices as Array<Record<string, unknown>>).some((r) => String(r.type ?? "").startsWith("express"))
  );
}

/**
 * Stored before hidden sizes were refused and still has asks on one: rewritten once so the
 * size goes to stock 0 even though its asks did not move.
 */
export function needsHiddenSizeRewrite(existing: unknown, merged: unknown): boolean {
  if ((existing as any)?.hidden_sizes_dropped === true) return false;
  const variants = Array.isArray((merged as any)?.variants) ? ((merged as any).variants as Array<Record<string, unknown>>) : [];
  return variants.some((v) => isHiddenStxVariant(v) && Number(v.total_asks ?? 0) > 0);
}

/**
 * What our prices are computed from: per size the summary ask, the ask count and each
 * lane's ask and count. Bids and `updated_at` stamps are left out (no price reads them),
 * so a re-read where only timestamps moved compares equal.
 */
export function compatAskSignature(payload: unknown): string {
  const variants = Array.isArray((payload as any)?.variants) ? ((payload as any).variants as Array<Record<string, unknown>>) : [];
  const parts = variants
    .map((v) => {
      const rows = Array.isArray(v.prices) ? (v.prices as Array<Record<string, unknown>>) : [];
      const lanes = rows
        .map((r) => `${String(r.type ?? "")}=${Number(r.price ?? 0)}x${Number(r.asks ?? 0)}`)
        .sort()
        .join(",");
      return `${String(v.id ?? "")}:${Number(v.lowest_ask ?? 0)}x${Number(v.total_asks ?? 0)}[${lanes}]`;
    })
    .sort();
  return parts.join("|");
}

/** Known products among `ids` (not flagged delisted). */
export async function filterKnownKickdbProductIds(ids: string[]): Promise<{ known: string[]; unknown: string[] }> {
  const clean = Array.from(new Set(ids.map((s) => s.trim()).filter(Boolean)));
  const known = new Set<string>();
  for (const batch of chunk(clean, 2000)) {
    const rows = await prisma.kickDBProduct.findMany({
      where: { kickdbProductId: { in: batch }, notFound: false },
      select: { kickdbProductId: true },
    });
    for (const r of rows) known.add(r.kickdbProductId);
  }
  return { known: clean.filter((id) => known.has(id)), unknown: clean.filter((id) => !known.has(id)) };
}
