/**
 * Keeps every Shopify product in the category StockX says it belongs to.
 *
 * Reads the whole store in one bulk export (no rate-limit cost), reads StockX's
 * category path for each product from the DB, and writes only the products
 * whose category (or contradictory product type) is wrong. Writes go through
 * the shared Shopify limiter with a large reserve so price syncs keep priority.
 *
 * Runs once a night in the ops worker (startShopifyCategorySyncLoop) and by hand
 * with `npx tsx scripts/shopify-category-sync.ts [--apply]`.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import {
  categoryFits,
  classifyStockxCategory,
  productTypeFix,
  shortTaxonomyId,
  TAXONOMY_GID_PREFIX,
} from "./stockxCategory";

export type CategoryChange = {
  productId: string;
  from: string | null;
  /** Product type before the change (backup). */
  fromType: string;
  category: string | null;
  productType: string | null;
  rule: string;
};

export type CategorySyncSummary = {
  shopifyProducts: number;
  classified: number;
  changes: number;
  categoryChanges: number;
  typeChanges: number;
  written: number;
  errors: number;
  firstErrors: string[];
  byRule: Record<string, number>;
};

type ShopifyRow = { productType: string; categoryId: string | null };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readShopifyProducts(log: (m: string) => void): Promise<Map<string, ShopifyRow>> {
  const inner = `{ products { edges { node { id productType category { id } } } } }`;
  const start = await shopifyGraphQL<{
    bulkOperationRunQuery: { bulkOperation: { id: string } | null; userErrors: Array<{ message: string }> };
  }>(
    `mutation($query: String!) { bulkOperationRunQuery(query: $query) { bulkOperation { id } userErrors { message } } }`,
    { query: inner }
  );
  const ue = start.data?.bulkOperationRunQuery?.userErrors ?? [];
  const id = start.data?.bulkOperationRunQuery?.bulkOperation?.id;
  if (!id) throw new Error(`bulk export not started: ${ue.map((e) => e.message).join("; ") || JSON.stringify(start.errors ?? [])}`);
  log(`[category-sync] bulk export ${id}`);
  const deadline = Date.now() + 60 * 60_000;
  for (;;) {
    await sleep(15_000);
    const r = await shopifyGraphQL<{ node: { status: string; url: string | null; errorCode: string | null; objectCount: string } | null }>(
      `query($id: ID!) { node(id: $id) { ... on BulkOperation { status url errorCode objectCount } } }`,
      { id }
    );
    const op = r.data?.node;
    if (op?.status === "COMPLETED") {
      const map = new Map<string, ShopifyRow>();
      if (!op.url) return map;
      const res = await fetch(op.url);
      if (!res.ok) throw new Error(`bulk export download HTTP ${res.status}`);
      for (const line of (await res.text()).split("\n")) {
        if (!line) continue;
        const p = JSON.parse(line) as { id: string; productType?: string; category?: { id: string } | null };
        map.set(p.id, { productType: p.productType ?? "", categoryId: p.category?.id ?? null });
      }
      return map;
    }
    if (op && !["CREATED", "RUNNING"].includes(op.status)) throw new Error(`bulk export ${op.status} ${op.errorCode ?? ""}`);
    if (Date.now() > deadline) throw new Error("bulk export still running after 60 min");
  }
}

type StockxRow = {
  sid: string;
  k: string;
  cat: unknown;
  pt: string | null;
  t: string | null;
  b: string | null;
  g: string | null;
};

async function* readStockxRows(pageSize = 3000): AsyncGenerator<StockxRow[]> {
  let last = "";
  for (;;) {
    const rows = await prisma.$queryRaw<StockxRow[]>(Prisma.sql`
      SELECT s."shopifyProductId" AS sid, s."kickdbProductId" AS k,
             p."rawJson"->'categories' AS cat, p."rawJson"->>'product_type' AS pt,
             p."rawJson"->>'title' AS t, p."rawJson"->>'brand' AS b, p."rawJson"->>'gender' AS g
      FROM "ShopifySyncState" s
      JOIN "KickDBProduct" p ON p."kickdbProductId" = s."kickdbProductId"
      WHERE s."shopifyProductId" IS NOT NULL AND s."kickdbProductId" > ${last}
      ORDER BY s."kickdbProductId"
      LIMIT ${pageSize}`);
    if (!rows.length) return;
    yield rows;
    last = rows[rows.length - 1].k;
    if (rows.length < pageSize) return;
  }
}

function toProductGid(id: string): string {
  return id.startsWith("gid://") ? id : `gid://shopify/Product/${id}`;
}

/** Pure: what to change on one product (null = nothing). */
export function planCategoryChange(
  productId: string,
  shop: ShopifyRow,
  stockx: { cat: unknown; pt: string | null; t: string | null; b: string | null; g: string | null }
): CategoryChange | null {
  const c = classifyStockxCategory({ categories: stockx.cat, product_type: stockx.pt, title: stockx.t, brand: stockx.b, gender: stockx.g });
  if (!c) return null;
  const category = categoryFits(shop.categoryId, c) ? null : c.target;
  const productType = productTypeFix(shop.productType, c, stockx.pt);
  if (!category && !productType) return null;
  return {
    productId,
    from: shop.categoryId ? shortTaxonomyId(shop.categoryId) : null,
    fromType: shop.productType,
    category,
    productType,
    rule: c.rule,
  };
}

export async function planCategorySync(log: (m: string) => void = console.info): Promise<{ changes: CategoryChange[]; summary: CategorySyncSummary }> {
  const shop = await readShopifyProducts(log);
  const changes: CategoryChange[] = [];
  let classified = 0;
  const seen = new Set<string>();
  for await (const page of readStockxRows()) {
    for (const row of page) {
      const pid = toProductGid(row.sid);
      if (seen.has(pid)) continue;
      const s = shop.get(pid);
      if (!s) continue;
      seen.add(pid);
      classified += 1;
      const change = planCategoryChange(pid, s, row);
      if (change) changes.push(change);
    }
  }
  const byRule: Record<string, number> = {};
  for (const c of changes) byRule[c.rule] = (byRule[c.rule] ?? 0) + 1;
  return {
    changes,
    summary: {
      shopifyProducts: shop.size,
      classified,
      changes: changes.length,
      categoryChanges: changes.filter((c) => c.category).length,
      typeChanges: changes.filter((c) => c.productType).length,
      written: 0,
      errors: 0,
      firstErrors: [],
      byRule,
    },
  };
}

export async function applyCategoryChanges(
  changes: CategoryChange[],
  opts: { maxWrites: number; reservePoints: number; concurrency?: number; log?: (m: string) => void }
): Promise<{ written: number; errors: number; firstErrors: string[] }> {
  const log = opts.log ?? console.info;
  const todo = changes.slice(0, opts.maxWrites);
  let written = 0;
  let errors = 0;
  let next = 0;
  const firstErrors: string[] = [];
  const writeOne = async (c: CategoryChange) => {
    const product: Record<string, string> = { id: c.productId };
    if (c.category) product.category = `${TAXONOMY_GID_PREFIX}${c.category}`;
    if (c.productType) product.productType = c.productType;
    try {
      const r = await shopifyGraphQL<{ productUpdate: { userErrors: Array<{ message: string }> } }>(
        `mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { userErrors { field message } } }`,
        { product },
        // bypassQueue: waiting for the 1000-point reserve must not hold the worker's other Shopify calls.
        { reservePoints: opts.reservePoints, estimatedQueryCost: 10, bypassQueue: true }
      );
      const ue = r.data?.productUpdate?.userErrors ?? [];
      if (r.errors?.length || ue.length) {
        errors += 1;
        if (firstErrors.length < 5) firstErrors.push(`${c.productId}: ${(ue.length ? ue : r.errors ?? []).map((e) => e.message).join("; ")}`);
      } else {
        written += 1;
      }
    } catch (err) {
      errors += 1;
      if (firstErrors.length < 5) firstErrors.push(`${c.productId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if ((written + errors) % 500 === 0) log(`[category-sync] ${written + errors}/${todo.length} (errors ${errors})`);
  };
  // Each write takes ~1 s of Shopify time and costs 10 points: a few in parallel stay far under the
  // 100 points/s refill, and every call still waits for the reserve kept for price syncs.
  const lanes = Math.max(1, Math.min(8, opts.concurrency ?? 1));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < todo.length) await writeOne(todo[next++]);
    })
  );
  return { written, errors, firstErrors };
}

export async function runShopifyCategorySync(opts: {
  apply: boolean;
  maxWrites?: number;
  reservePoints?: number;
  concurrency?: number;
  log?: (m: string) => void;
  /** Called with the plan before any write (e.g. to save a backup of the previous values). */
  onPlan?: (changes: CategoryChange[]) => void;
}): Promise<{ summary: CategorySyncSummary; changes: CategoryChange[] }> {
  const log = opts.log ?? console.info;
  const { changes, summary } = await planCategorySync(log);
  log(`[category-sync] plan ${JSON.stringify({ ...summary, byRule: undefined })}`);
  opts.onPlan?.(changes);
  if (opts.apply && changes.length) {
    const r = await applyCategoryChanges(changes, {
      maxWrites: opts.maxWrites ?? 4000,
      reservePoints: opts.reservePoints ?? 1000,
      concurrency: opts.concurrency,
      log,
    });
    Object.assign(summary, r);
  }
  return { summary, changes };
}

// ---------------------------------------------------------------------------
// Nightly loop (ops worker)
// ---------------------------------------------------------------------------

const STATE_FILE = () => path.join(process.cwd(), ".data", "shopify-category-sync.json");
type LoopState = { lastOkDay?: string; lastTryAt?: string; error?: string | null; summary?: CategorySyncSummary };

const zurich = (d: Date) => ({
  day: d.toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" }),
  hour: Number(d.toLocaleString("en-GB", { timeZone: "Europe/Zurich", hour: "2-digit", hour12: false })),
});

/** Pure: due once a day after `hour` (Zurich); after a failure, retried 3 h later. */
export function categorySyncDue(now: Date, state: LoopState, hour: number): boolean {
  const z = zurich(now);
  if (z.hour < hour || state.lastOkDay === z.day) return false;
  if (state.lastTryAt && now.getTime() - Date.parse(state.lastTryAt) < 3 * 3_600_000) return false;
  return true;
}

export function startShopifyCategorySyncLoop(): void {
  if (process.env.SHOPIFY_CATEGORY_SYNC === "0") {
    console.info("[category-sync] off (SHOPIFY_CATEGORY_SYNC=0)");
    return;
  }
  const hour = Math.min(23, Math.max(0, Number(process.env.SHOPIFY_CATEGORY_SYNC_HOUR ?? 2) || 2));
  const maxWrites = Math.max(0, Number(process.env.SHOPIFY_CATEGORY_SYNC_MAX_WRITES ?? 4000) || 0);
  const reservePoints = Math.max(0, Number(process.env.SHOPIFY_CATEGORY_SYNC_RESERVE ?? 1000) || 0);
  const tick = async () => {
    const file = STATE_FILE();
    try {
      const state: LoopState = await fs.readFile(file, "utf8").then((t) => JSON.parse(t) as LoopState).catch(() => ({}));
      const now = new Date();
      if (!categorySyncDue(now, state, hour)) return;
      state.lastTryAt = now.toISOString();
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(state));
      try {
        const { summary } = await runShopifyCategorySync({ apply: maxWrites > 0, maxWrites, reservePoints });
        console.info("[category-sync] done", JSON.stringify(summary));
        state.lastOkDay = zurich(now).day;
        state.error = null;
        state.summary = summary;
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        console.error("[category-sync] failed", state.error);
      }
      await fs.writeFile(file, JSON.stringify(state));
    } catch (err) {
      console.error("[category-sync] loop", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), 20 * 60_000).unref?.();
    }
  };
  console.info("[category-sync] loop start", { hour, maxWrites, reservePoints });
  setTimeout(() => void tick(), 5 * 60_000).unref?.();
}
