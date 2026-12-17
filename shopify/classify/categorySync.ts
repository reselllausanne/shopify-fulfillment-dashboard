/**
 * Keeps every Shopify product in the category StockX says it belongs to, with one
 * spelling per brand (vendor) and the audience (custom.audience: homme / femme /
 * enfant / mixte) that the Homme / Femme / Enfant collections read.
 *
 * Reads the whole store in one bulk export (no rate-limit cost), reads StockX's
 * category path and gender for each product from the DB, and writes only what
 * is wrong. Writes go through the shared Shopify limiter with a large reserve so
 * price syncs keep priority.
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
import { AUDIENCE_KEY, AUDIENCE_NAMESPACE, AUDIENCE_VALUES, audienceFor, canonicalVendor } from "./audienceVendor";

export type CategoryChange = {
  productId: string;
  from: string | null;
  /** Product type before the change (backup). */
  fromType: string;
  category: string | null;
  productType: string | null;
  /** Vendor before the change, and the store's spelling to write (null = keep). */
  fromVendor: string;
  vendor: string | null;
  /** custom.audience before the change, the value to write (null = keep), or clear it. */
  fromAudience: string | null;
  audience: string | null;
  clearAudience: boolean;
  rule: string;
};

export type CategorySyncSummary = {
  shopifyProducts: number;
  classified: number;
  changes: number;
  categoryChanges: number;
  typeChanges: number;
  vendorChanges: number;
  audienceChanges: number;
  written: number;
  errors: number;
  audienceWritten: number;
  audienceErrors: number;
  firstErrors: string[];
  byRule: Record<string, number>;
};

type ShopifyRow = { productType: string; categoryId: string | null; vendor: string; audience: string | null };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readShopifyProducts(log: (m: string) => void): Promise<Map<string, ShopifyRow>> {
  const inner = `{ products { edges { node { id productType vendor category { id } audience: metafield(namespace: "${AUDIENCE_NAMESPACE}", key: "${AUDIENCE_KEY}") { value } } } } }`;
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
        const p = JSON.parse(line) as {
          id: string;
          productType?: string;
          vendor?: string;
          category?: { id: string } | null;
          audience?: { value: string } | null;
        };
        map.set(p.id, {
          productType: p.productType ?? "",
          categoryId: p.category?.id ?? null,
          vendor: p.vendor ?? "",
          audience: p.audience?.value ?? null,
        });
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
  const category = c && !categoryFits(shop.categoryId, c) ? c.target : null;
  const productType = c ? productTypeFix(shop.productType, c, stockx.pt) : null;
  const vendor = canonicalVendor(shop.vendor);
  const want = audienceFor(stockx.cat, stockx.g);
  const audience = want && want !== shop.audience ? want : null;
  // Clear only when StockX gives a department that nobody wears (never on missing data).
  const clearAudience = !want && !!c && shop.audience != null;
  if (!category && !productType && !vendor && !audience && !clearAudience) return null;
  return {
    productId,
    from: shop.categoryId ? shortTaxonomyId(shop.categoryId) : null,
    fromType: shop.productType,
    category,
    productType,
    fromVendor: shop.vendor,
    vendor,
    fromAudience: shop.audience,
    audience,
    clearAudience,
    rule: c?.rule ?? "vendor",
  };
}

/** Pure: products StockX does not know (own items): only the vendor spelling is checked. */
export function planVendorOnly(productId: string, shop: ShopifyRow): CategoryChange | null {
  const vendor = canonicalVendor(shop.vendor);
  if (!vendor) return null;
  return {
    productId,
    from: shop.categoryId ? shortTaxonomyId(shop.categoryId) : null,
    fromType: shop.productType,
    category: null,
    productType: null,
    fromVendor: shop.vendor,
    vendor,
    fromAudience: shop.audience,
    audience: null,
    clearAudience: false,
    rule: "vendor",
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
  for (const [pid, s] of shop) {
    if (seen.has(pid)) continue;
    const change = planVendorOnly(pid, s);
    if (change) changes.push(change);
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
      vendorChanges: changes.filter((c) => c.vendor).length,
      audienceChanges: changes.filter((c) => c.audience || c.clearAudience).length,
      written: 0,
      errors: 0,
      audienceWritten: 0,
      audienceErrors: 0,
      firstErrors: [],
      byRule,
    },
  };
}

/** Runs `fn` over `items` with a few calls in flight. */
async function inLanes<T>(items: T[], lanes: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const n = Math.max(1, Math.min(8, lanes));
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) await fn(items[next++]);
    })
  );
}

const productWrites = (changes: CategoryChange[]) => changes.filter((c) => c.category || c.productType || c.vendor);

export async function applyCategoryChanges(
  changes: CategoryChange[],
  opts: { maxWrites: number; reservePoints: number; concurrency?: number; log?: (m: string) => void }
): Promise<{ written: number; errors: number; firstErrors: string[] }> {
  const log = opts.log ?? console.info;
  const todo = productWrites(changes).slice(0, opts.maxWrites);
  let written = 0;
  let errors = 0;
  const firstErrors: string[] = [];
  // Each write takes ~1 s of Shopify time and costs 10 points: a few in parallel stay far under the
  // 100 points/s refill, and every call still waits for the reserve kept for price syncs.
  await inLanes(todo, opts.concurrency ?? 1, async (c) => {
    const product: Record<string, string> = { id: c.productId };
    if (c.category) product.category = `${TAXONOMY_GID_PREFIX}${c.category}`;
    if (c.productType) product.productType = c.productType;
    if (c.vendor) product.vendor = c.vendor;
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
  });
  return { written, errors, firstErrors };
}

/**
 * The custom.audience definition, created on first use with "smart collection condition" on so the
 * Homme / Femme / Enfant collections can read it. Returns its id.
 */
export async function ensureAudienceDefinition(): Promise<string> {
  const found = await shopifyGraphQL<{ metafieldDefinitions: { nodes: Array<{ id: string }> } }>(
    `query($ns: String!, $key: String!) { metafieldDefinitions(first: 1, ownerType: PRODUCT, namespace: $ns, key: $key) { nodes { id } } }`,
    { ns: AUDIENCE_NAMESPACE, key: AUDIENCE_KEY }
  );
  const existing = found.data?.metafieldDefinitions?.nodes?.[0]?.id;
  if (existing) return existing;
  const created = await shopifyGraphQL<{
    metafieldDefinitionCreate: { createdDefinition: { id: string } | null; userErrors: Array<{ message: string }> };
  }>(
    `mutation($definition: MetafieldDefinitionInput!) { metafieldDefinitionCreate(definition: $definition) { createdDefinition { id } userErrors { field message code } } }`,
    {
      definition: {
        name: "Public",
        namespace: AUDIENCE_NAMESPACE,
        key: AUDIENCE_KEY,
        description: "Homme, femme, enfant ou mixte, d'après StockX. Écrit chaque nuit ; lu par les collections Homme / Femme / Enfant.",
        type: "single_line_text_field",
        ownerType: "PRODUCT",
        validations: [{ name: "choices", value: JSON.stringify(AUDIENCE_VALUES) }],
        capabilities: { smartCollectionCondition: { enabled: true } },
      },
    }
  );
  const id = created.data?.metafieldDefinitionCreate?.createdDefinition?.id;
  if (!id) {
    const ue = created.data?.metafieldDefinitionCreate?.userErrors ?? [];
    throw new Error(`audience definition not created: ${ue.map((e) => e.message).join("; ") || JSON.stringify(created.errors ?? [])}`);
  }
  return id;
}

/** custom.audience values, 25 per call (Shopify's cap for metafieldsSet / metafieldsDelete). */
export async function applyAudienceChanges(
  changes: CategoryChange[],
  opts: { maxWrites: number; reservePoints: number; concurrency?: number; log?: (m: string) => void }
): Promise<{ audienceWritten: number; audienceErrors: number; firstErrors: string[] }> {
  const log = opts.log ?? console.info;
  const firstErrors: string[] = [];
  const todo = changes.filter((c) => c.audience || c.clearAudience).slice(0, opts.maxWrites);
  if (!todo.length) return { audienceWritten: 0, audienceErrors: 0, firstErrors };
  await ensureAudienceDefinition();
  const sets = todo.filter((c) => c.audience);
  const clears = todo.filter((c) => !c.audience && c.clearAudience);
  const chunks: Array<{ kind: "set" | "clear"; items: CategoryChange[] }> = [];
  for (let i = 0; i < sets.length; i += 25) chunks.push({ kind: "set", items: sets.slice(i, i + 25) });
  for (let i = 0; i < clears.length; i += 25) chunks.push({ kind: "clear", items: clears.slice(i, i + 25) });
  let audienceWritten = 0;
  let audienceErrors = 0;
  let calls = 0;
  await inLanes(chunks, opts.concurrency ?? 1, async ({ kind, items }) => {
    try {
      const r =
        kind === "set"
          ? await shopifyGraphQL<{ metafieldsSet: { userErrors: Array<{ message: string }> } }>(
              `mutation($metafields: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $metafields) { userErrors { field message code } } }`,
              {
                metafields: items.map((c) => ({
                  ownerId: c.productId,
                  namespace: AUDIENCE_NAMESPACE,
                  key: AUDIENCE_KEY,
                  type: "single_line_text_field",
                  value: c.audience,
                })),
              },
              { reservePoints: opts.reservePoints, estimatedQueryCost: 10, bypassQueue: true }
            )
          : await shopifyGraphQL<{ metafieldsDelete: { userErrors: Array<{ message: string }> } }>(
              `mutation($metafields: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $metafields) { userErrors { field message } } }`,
              { metafields: items.map((c) => ({ ownerId: c.productId, namespace: AUDIENCE_NAMESPACE, key: AUDIENCE_KEY })) },
              { reservePoints: opts.reservePoints, estimatedQueryCost: 10, bypassQueue: true }
            );
      const data = r.data as Record<string, { userErrors?: Array<{ message: string }> }> | undefined;
      const ue = data?.[kind === "set" ? "metafieldsSet" : "metafieldsDelete"]?.userErrors ?? [];
      if (r.errors?.length || ue.length) {
        // metafieldsSet is all-or-nothing: the whole chunk failed.
        audienceErrors += items.length;
        if (firstErrors.length < 5) firstErrors.push(`audience ${kind}: ${(ue.length ? ue : r.errors ?? []).map((e) => e.message).join("; ")}`);
      } else {
        audienceWritten += items.length;
      }
    } catch (err) {
      audienceErrors += items.length;
      if (firstErrors.length < 5) firstErrors.push(`audience ${kind}: ${err instanceof Error ? err.message : String(err)}`);
    }
    calls += 1;
    if (calls % 200 === 0) log(`[category-sync] audience ${audienceWritten + audienceErrors}/${todo.length} (errors ${audienceErrors})`);
  });
  return { audienceWritten, audienceErrors, firstErrors };
}

export async function runShopifyCategorySync(opts: {
  apply: boolean;
  maxWrites?: number;
  reservePoints?: number;
  /** Max custom.audience values written per run (25 per call). */
  maxAudienceWrites?: number;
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
    const a = await applyAudienceChanges(changes, {
      maxWrites: opts.maxAudienceWrites ?? 25000,
      reservePoints: opts.reservePoints ?? 1000,
      concurrency: opts.concurrency,
      log,
    });
    Object.assign(summary, r, {
      audienceWritten: a.audienceWritten,
      audienceErrors: a.audienceErrors,
      firstErrors: [...r.firstErrors, ...a.firstErrors].slice(0, 8),
    });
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
  const maxAudienceWrites = Math.max(0, Number(process.env.SHOPIFY_CATEGORY_SYNC_MAX_AUDIENCE ?? 25000) || 0);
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
        const { summary } = await runShopifyCategorySync({ apply: maxWrites > 0, maxWrites, reservePoints, maxAudienceWrites });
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
  console.info("[category-sync] loop start", { hour, maxWrites, reservePoints, maxAudienceWrites });
  setTimeout(() => void tick(), 5 * 60_000).unref?.();
}
