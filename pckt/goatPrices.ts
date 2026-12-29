/**
 * GOAT asks for the products we sell: reading them at pckt, keeping them in GoatProductLink, handing them to the code
 * that stores StockX prices. The rule itself (12 % cheaper, or no StockX seller) is pckt/goatLane.ts.
 *
 *   link     style id → GOAT product (pckt/goatLink.ts), 50 references per search, 0.4 credit per 15 products found
 *   asks     GOAT's two daily lists (Hong Kong, United States), 20 products per call → the price for Switzerland
 *   live     GOAT itself for the models we really sell (1 credit each)
 *
 * An ask older than ASK_MAX_AGE_H is not an offer any more: if this stops, prices go back to StockX with its daily sweep.
 * Run by scripts/workers/goatPricesWorker.ts. Nothing here buys anything.
 */
import { prisma } from "@/app/lib/prisma";
import { fetchStockxProductByIdOrSlugRaw } from "@/galaxus/kickdb/client";
import { buildStxDualPriceFields, stxProductAskMedian } from "@/galaxus/stx/variantPriceLanes";
import { fetchGoatLiveAsks, goatAllInChf, goatCostModel, type GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { pcktClient, type PcktClient } from "./client";
import { goatKeyOfSize, goatOffersOn, goatRowOf, goatRuleFromEnv, stockxRowsOf, swissAskFromCatalog, withGoatOffer, type GoatOffer } from "./goatLane";
import { chooseGoatHit, goatSkusOf, skuKey, type GoatHit, type LinkChoice, type StyleProduct } from "./goatLink";

export const ASK_MAX_AGE_H = 36;

/** One size as stored: u = USD for Switzerland, h = the Hong Kong list price it was read with, l = 1 when read live. */
export type StoredAsk = { u: number; h?: number | null; l?: 1 };
export type StoredAsks = Record<string, StoredAsk>;
/** One size priced from GOAT now. stx / price / stock: what StockX alone would give (null, null, 0: no seller there). */
export type GoatUse = { size: string; usd: number; chf: number; stx: number | null; price: number | null; stock: number };
export type GoatUses = Record<string, GoatUse>;

// ---------------------------------------------------------------------------------------------------------- reading

let missingUntil = 0;
/** The table comes with a migration run apart from the deploy: until then there is simply no GOAT offer. */
export function isMissingTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string }; message?: string } | null;
  return e?.code === "P2021" || e?.meta?.code === "42P01" || /relation "GoatProductLink" does not exist/i.test(String(e?.message ?? ""));
}
async function unlessMissing<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  if (Date.now() < missingUntil) return fallback;
  try {
    return await run();
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    missingUntil = Date.now() + 10 * 60_000;
    console.warn("[goat] table GoatProductLink absent (migration not run yet): StockX alone");
    return fallback;
  }
}

type LinkRow = { id: string; goatId: number; name: string | null; slug: string | null; asks: StoredAsks | null; inUse: GoatUses | null };

export type GoatLinkState = { offer: GoatOffer | null; used: boolean };

/** The current offer of each linked product (offer null: asks too old), one query. Throws when the database fails. */
export async function loadGoatOffers(kickdbProductIds: string[]): Promise<Map<string, GoatLinkState>> {
  const out = new Map<string, GoatLinkState>();
  if (!kickdbProductIds.length) return out;
  const rows = await unlessMissing(
    () =>
      prisma.$queryRawUnsafe<Array<LinkRow & { fresh: boolean }>>(
        `SELECT "kickdbProductId" AS id, "goatId", "goatTitle" AS name, "goatSlug" AS slug, "asks", "inUse",
                COALESCE("asksAt" > (NOW() AT TIME ZONE 'UTC') - ($2::int * INTERVAL '1 hour'), false) AS fresh
         FROM "GoatProductLink" WHERE "kickdbProductId" = ANY($1::text[]) AND "goatId" IS NOT NULL AND ("asks" IS NOT NULL OR "inUse" IS NOT NULL)`,
        kickdbProductIds,
        ASK_MAX_AGE_H
      ),
    []
  );
  const on = goatOffersOn();
  for (const r of rows) {
    const asks: GoatOffer["asks"] = {};
    if (on && r.fresh) for (const [size, a] of Object.entries(r.asks ?? {})) if (a.u > 0) asks[size] = a.l ? { usd: a.u, live: true } : { usd: a.u };
    out.set(r.id, { offer: Object.keys(asks).length ? { goatId: r.goatId, name: r.name, slug: r.slug, asks } : null, used: r.inUse != null });
  }
  return out;
}

type Payload = Record<string, unknown>;

/** A StockX payload with the GOAT offers of its product, as the listings must see it. */
export async function applyStoredGoat<T extends Payload>(payload: T, options: { previous?: unknown } = {}): Promise<{ payload: T; state: GoatLinkState | null }> {
  const id = String(payload?.id ?? "").trim();
  if (!id) return { payload, state: null };
  const state = (await loadGoatOffers([id])).get(id) ?? null;
  return { payload: withGoatOffer(payload, state?.offer ?? null, await goatCostModel(), { rule: goatRuleFromEnv(), previous: options.previous }), state };
}

/**
 * fetchStockxProductByIdOrSlugRaw for code that writes our prices or stock: StockX and GOAT together. Code that wants
 * StockX alone (the buyer, the price of our own pairs) keeps calling fetchStockxProductByIdOrSlugRaw.
 */
export async function fetchListedProductRaw(idOrSlug: string): Promise<Awaited<ReturnType<typeof fetchStockxProductByIdOrSlugRaw>>> {
  const res = await fetchStockxProductByIdOrSlugRaw(idOrSlug);
  const { payload } = await applyStoredGoat(res.product as unknown as Payload);
  return { product: payload as unknown as typeof res.product, raw: { data: payload } };
}

// ----------------------------------------------------------------------------------------------------- what is in use

/** Pure: the sizes of a payload priced from GOAT, with what StockX alone would give. */
export function goatUsesOf(payload: Payload): GoatUses | null {
  const variants = Array.isArray(payload.variants) ? (payload.variants as Payload[]) : [];
  if (!variants.some((v) => goatRowOf(v))) return null;
  const stockx = variants.map((v) => ({ ...v, prices: stockxRowsOf(Array.isArray(v.prices) ? (v.prices as Payload[]) : []) }));
  const median = stxProductAskMedian(stockx);
  const name = String(payload.title ?? "") || null;
  const out: GoatUses = {};
  variants.forEach((v, i) => {
    const row = goatRowOf(v);
    if (!row) return;
    const alone = buildStxDualPriceFields(stockx[i]!, payload as Parameters<typeof buildStxDualPriceFields>[1], name, { productAskMedian: median });
    out[String(v.id)] = { size: row.goat.size, usd: row.goat.ask_usd, chf: row.goat.cost_chf, stx: alone?.standardBuyPrice ?? null, price: alone?.price ?? null, stock: alone?.stock ?? 0 };
  });
  return out;
}

/** Keeps "inUse" in step with the payload just stored. Only for a linked product. */
export async function recordGoatUses(kickdbProductId: string, payload: Payload, state: GoatLinkState): Promise<void> {
  const uses = goatUsesOf(payload);
  if (!uses && !state.used) return;
  await unlessMissing(
    () =>
      prisma.$executeRawUnsafe(
        `UPDATE "GoatProductLink" SET "inUse" = $2::jsonb, "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "kickdbProductId" = $1 AND "inUse" IS DISTINCT FROM $2::jsonb`,
        kickdbProductId,
        uses ? JSON.stringify(uses) : null
      ),
    0
  );
}

export type GoatUseOf = GoatUse & { goatId: number; slug: string | null; name: string | null };
type RawReader = { $queryRawUnsafe<T = unknown>(sql: string, ...values: unknown[]): Promise<T> };

/** The GOAT offer in use on StockX sizes ("stx_<variant id>"), for the pages and the buyer. Index reads only. */
export async function goatUsesFor(supplierVariantIds: string[], db: Partial<RawReader> = prisma as unknown as RawReader): Promise<Map<string, GoatUseOf>> {
  const ids = [...new Set(supplierVariantIds.filter((s) => s.startsWith("stx_")).map((s) => s.slice(4)))];
  const out = new Map<string, GoatUseOf>();
  if (!ids.length || typeof db.$queryRawUnsafe !== "function") return out;
  const rows = await unlessMissing(
    () =>
      db.$queryRawUnsafe!<Array<{ variantId: string; goatId: number; slug: string | null; name: string | null; use: GoatUse | null }>>(
        `SELECT kv."kickdbVariantId" AS "variantId", l."goatId", l."goatSlug" AS slug, l."goatTitle" AS name, l."inUse" -> kv."kickdbVariantId" AS use
         FROM "KickDBVariant" kv JOIN "KickDBProduct" p ON p."id" = kv."productId" JOIN "GoatProductLink" l ON l."kickdbProductId" = p."kickdbProductId"
         WHERE kv."kickdbVariantId" = ANY($1::text[]) AND l."inUse" IS NOT NULL`,
        ids
      ),
    []
  );
  for (const r of rows) if (r.use) out.set(`stx_${r.variantId}`, { ...r.use, goatId: r.goatId, slug: r.slug, name: r.name });
  return out;
}

/** Pure: a StockX row as it would be without GOAT. stock 0 when StockX has nobody selling the size. */
export function rowWithoutGoat<T extends { price?: unknown; standardBuyPrice?: unknown; stock?: unknown }>(row: T, use: GoatUse | undefined): T {
  return use ? { ...row, standardBuyPrice: use.stx, price: use.price, ...("stock" in row ? { stock: use.stock } : {}) } : row;
}

/** One StockX row for the buyer, who pays StockX: its own price, never GOAT's. */
export async function stockxRowAlone<T extends { supplierVariantId: string; price?: unknown; standardBuyPrice?: unknown; stock?: unknown }>(row: T): Promise<T> {
  return rowWithoutGoat(row, (await goatUsesFor([row.supplierVariantId])).get(row.supplierVariantId));
}

// ---------------------------------------------------------------------------------------------------------- linking

export const SKUS_PER_SEARCH = 50;
const PAGE = 15;
const list = <T>(r: unknown): T[] => (Array.isArray(r) ? (r as T[]) : ((r as { items?: T[] } | null)?.items ?? []));

/** Every GOAT product carrying one of these references. */
export async function searchGoatSkus(skus: string[], client: PcktClient = pcktClient()): Promise<GoatHit[]> {
  const out: GoatHit[] = [];
  const filter = `sku IN [${skus.map((s) => JSON.stringify(s)).join(",")}]`;
  for (let page = 1; page <= 20; page += 1) {
    const rows = list<GoatHit>(await client.get("/v1/catalog/goat/search", { market: "US", filter, page }));
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

/** Finds and stores the GOAT product of each StockX product. */
export async function linkGoatProducts(products: StyleProduct[], client: PcktClient = pcktClient()): Promise<{ linked: number; notFound: number; other: number }> {
  const skus = [...new Set(products.flatMap((p) => goatSkusOf(p.styleId)))];
  const hits: GoatHit[] = [];
  for (let i = 0; i < skus.length; i += SKUS_PER_SEARCH) hits.push(...(await searchGoatSkus(skus.slice(i, i + SKUS_PER_SEARCH), client)));
  const bySku = new Map<string, GoatHit[]>();
  for (const h of hits) bySku.set(skuKey(h.sku), [...(bySku.get(skuKey(h.sku)) ?? []), h]);
  const rows = products.map((p) => ({ p, c: chooseGoatHit(p, goatSkusOf(p.styleId).flatMap((s) => bySku.get(skuKey(s)) ?? [])) }));
  await storeLinks(rows);
  const n = (s: LinkChoice["status"]) => rows.filter((r) => r.c.status === s).length;
  return { linked: n("LINKED"), notFound: n("NOT_FOUND"), other: n("OTHER_PRODUCT") };
}

async function storeLinks(rows: Array<{ p: StyleProduct; c: LinkChoice }>): Promise<void> {
  if (!rows.length) return;
  await prisma.$executeRawUnsafe(
    `INSERT INTO "GoatProductLink" ("kickdbProductId", "styleId", "status", "goatId", "goatSku", "goatTitle", "goatSlug", "checkedAt")
     SELECT x."id", x."styleId", x."status", x."goatId", x."sku", x."title", x."slug", (NOW() AT TIME ZONE 'UTC')
     FROM jsonb_to_recordset($1::jsonb) AS x("id" text, "styleId" text, "status" text, "goatId" int, "sku" text, "title" text, "slug" text)
     ON CONFLICT ("kickdbProductId") DO UPDATE SET
       "styleId" = EXCLUDED."styleId", "status" = EXCLUDED."status", "goatSku" = EXCLUDED."goatSku", "goatTitle" = EXCLUDED."goatTitle", "goatSlug" = EXCLUDED."goatSlug",
       "asks" = CASE WHEN "GoatProductLink"."goatId" IS NOT DISTINCT FROM EXCLUDED."goatId" THEN "GoatProductLink"."asks" END,
       "asksAt" = CASE WHEN "GoatProductLink"."goatId" IS NOT DISTINCT FROM EXCLUDED."goatId" THEN "GoatProductLink"."asksAt" END,
       "goatId" = EXCLUDED."goatId", "checkedAt" = EXCLUDED."checkedAt", "updatedAt" = EXCLUDED."checkedAt"`,
    JSON.stringify(
      rows.map(({ p, c }) => ({ id: p.kickdbProductId, styleId: p.styleId, status: c.status, goatId: c.hit?.id ?? null, sku: c.hit?.sku ?? null, title: c.hit?.title ?? null, slug: c.hit?.slug ?? null }))
    )
  );
}

// ------------------------------------------------------------------------------------------------------------- asks

type ListRow = { goat_product_id: number | string; size: string | number; lowest_ask?: number | null; available?: boolean | null; updated_at?: string | null };
/** A line of a daily list not refreshed for this long is a product the list has dropped. */
const LIST_MAX_AGE_MS = 4 * 86_400_000;

/** Pure: one daily list → product → size → lowest ask of a pair on sale. */
export function asksFromList(rows: ListRow[], now: number = Date.now()): Map<number, Map<string, number>> {
  const out = new Map<number, Map<string, number>>();
  for (const r of rows) {
    const id = Number(r.goat_product_id);
    const ask = Number(r.lowest_ask);
    const size = goatKeyOfSize(r.size);
    if (!out.has(id)) out.set(id, new Map());
    if (!size || !(ask > 0) || r.available === false || (r.updated_at && now - Date.parse(r.updated_at) > LIST_MAX_AGE_MS)) continue;
    const sizes = out.get(id)!;
    sizes.set(size, Math.min(sizes.get(size) ?? Infinity, ask));
  }
  return out;
}

/** Pure: the asks for Switzerland from the two lists. A price read live is kept while the list price it came with stands. */
export function mergeAsks(hk: Map<string, number>, us: Map<string, number>, before: StoredAsks | null): StoredAsks {
  const out: StoredAsks = {};
  for (const [size, h] of hk) {
    const prev = before?.[size];
    if (prev?.l && prev.h === h) {
      out[size] = prev;
      continue;
    }
    const u = swissAskFromCatalog(h, us.get(size));
    if (u) out[size] = { u, h };
  }
  return out;
}

/** A smaller move than this changes no price (goatLane keeps the published one). */
const MOVED = 0.01;

/**
 * Pure: has a price of ours to follow this read? A size on sale from GOAT gone or moved; another size that came on sale
 * or got cheaper, and may now beat StockX. The StockX sweep reads a product once a day only: it cannot be relied on.
 */
export function needsReprice(inUse: GoatUses | null, asks: StoredAsks, before: StoredAsks | null, model: GoatCostModel): boolean {
  const used = new Set<string>();
  for (const u of Object.values(inUse ?? {})) {
    used.add(u.size);
    const a = asks[u.size];
    if (!a || Math.abs(goatAllInChf(a.u, model) - u.chf) > u.chf * MOVED) return true;
  }
  return Object.entries(asks).some(([size, a]) => {
    const was = before?.[size]?.u;
    return !used.has(size) && (was === undefined || a.u < was * (1 - MOVED));
  });
}

export type LinkedProduct = { id: string; goatId: number; asks: StoredAsks | null; inUse: GoatUses | null };
export type AsksReport = { read: number; failed: string[]; /** Products whose prices must follow, a pair gone or dearer first. */ reprice: string[] };

/** The daily read of linked products, 20 per call and list. A list that answers nothing changes nothing. */
export async function refreshGoatAsks(products: LinkedProduct[], client: PcktClient = pcktClient()): Promise<AsksReport> {
  const report: AsksReport = { read: 0, failed: [], reprice: [] };
  const model = await goatCostModel();
  for (let i = 0; i < products.length; i += 20) {
    const batch = products.slice(i, i + 20);
    const ids = [...new Set(batch.map((p) => p.goatId))].join(",");
    const [hkRows, usRows] = await Promise.all(["HK", "US"].map(async (market) => list<ListRow>(await client.get("/v1/catalog/goat/prices", { ids, market }))));
    if (!hkRows!.length) {
      report.failed.push(...batch.map((p) => p.id));
      continue;
    }
    const hk = asksFromList(hkRows!);
    const us = asksFromList(usRows!);
    const next = batch.map((p) => ({ p, asks: mergeAsks(hk.get(p.goatId) ?? new Map(), us.get(p.goatId) ?? new Map(), p.asks) }));
    await storeAsks(next.map((n) => ({ id: n.p.id, asks: n.asks })), false);
    for (const n of next) {
      report.read += 1;
      if (needsReprice(n.p.inUse, n.asks, n.p.asks, model)) n.p.inUse ? report.reprice.unshift(n.p.id) : report.reprice.push(n.p.id);
    }
  }
  return report;
}

async function storeAsks(rows: Array<{ id: string; asks: StoredAsks }>, live: boolean): Promise<void> {
  if (!rows.length) return;
  await prisma.$executeRawUnsafe(
    `UPDATE "GoatProductLink" l SET "asks" = x."asks", "asksAt" = (NOW() AT TIME ZONE 'UTC'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')${live ? `, "liveAt" = (NOW() AT TIME ZONE 'UTC')` : ""}
     FROM jsonb_to_recordset($1::jsonb) AS x("id" text, "asks" jsonb) WHERE l."kickdbProductId" = x."id"`,
    JSON.stringify(rows)
  );
}

/** Our products linked to one GOAT product. */
export const linkedByGoatId = (goatId: number): Promise<LinkedProduct[]> =>
  prisma.$queryRawUnsafe<LinkedProduct[]>(`SELECT "kickdbProductId" AS id, "goatId", "asks", "inUse" FROM "GoatProductLink" WHERE "goatId" = $1::int AND "status" = 'LINKED'`, goatId);

/** GOAT itself for one product: exact price for Switzerland, sizes really on sale. */
export async function refreshGoatLive(p: LinkedProduct, readLive: (goatId: number) => Promise<Map<string, number>> = fetchGoatLiveAsks): Promise<{ asks: StoredAsks; reprice: boolean }> {
  const live = await readLive(p.goatId);
  const asks: StoredAsks = {};
  for (const [size, usd] of live) asks[goatKeyOfSize(size)] = { u: Math.round(usd), h: p.asks?.[goatKeyOfSize(size)]?.h ?? null, l: 1 };
  await storeAsks([{ id: p.id, asks }], true);
  return { asks, reprice: needsReprice(p.inUse, asks, p.asks, await goatCostModel()) };
}
