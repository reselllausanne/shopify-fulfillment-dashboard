/**
 * FAST one-shot Shopify reprice — product-batched.
 *
 * The per-GTIN sync (`reprice-shopify-stock.ts` / the worker) issues ~5-6
 * Shopify calls per variant. Shopify serves this shop's Admin API at a fixed
 * request ceiling, so draining ~474k in-stock STX variants that way takes days.
 *
 * This walks the catalogue grouped by Shopify PRODUCT and issues ONE
 * `productVariantsBulkUpdate` for every in-stock size at once (a shoe = ~12
 * sizes in a single mutation), plus one batched `metafieldsSet` for express.
 * That cuts total requests ~10x. Prices come from `computeStxSellPrices` — the
 * exact locked formula SSE ingest and the nightly worker use, so this can never
 * diverge from steady-state pricing.
 *
 * It is idempotent: it stamps `ChannelListingState.lastPushedPrice` /
 * `lastSyncedAt` just like the sync path, so the worker's 48h skip and diff-skip
 * treat these variants as fresh and never re-walk them.
 *
 * Modes (API budget: every product read costs ~50-300 points of a 100 pts/s bucket):
 *   default        DB diff first: only sizes whose formula price differs from
 *                  `ChannelListingState.lastPushedPrice` are read + pushed.
 *   --verify-bulk  Full verification: one bulk export of every variant, compared
 *                  locally (catches prices/express overwritten outside this
 *                  script); only real diffs are pushed, no per-product reads.
 *   --full-read    Legacy: read every product of the shard (no DB diff).
 *
 * Includes PENDING_GTIN (no barcode) rows via VariantMapping + size match.
 *
 * Bulk feed (2026-12, same model as the Galaxus feed):
 *   --bulk-push      Writes are collected into JSONL and sent as Shopify bulk operations
 *                    (bulkOperationRunMutation: productVariantsBulkUpdate, metafieldsSet,
 *                    metafieldsDelete, inventorySetQuantities), outside the per-call quota.
 *                    Rows are stamped only for lines Shopify accepted.
 *   --no-read        Sizes whose last stamp knows the Shopify variant id are pushed from the DB
 *                    alone (no product read). Rows never stamped, or whose product holds physical
 *                    stock, still read the product (capped by --max-reads). The nightly
 *                    --verify-bulk pass re-reads everything through one bulk export.
 *   --include-sold-out  Drift mode also walks sizes that fell to StockX stock 0: their express
 *                    option is removed and the Website-stock location is set to 0.
 *
 * Dry-run by default.
 *   npx tsx scripts/reprice-shopify-fast.ts --limit=200
 *   npx tsx scripts/reprice-shopify-fast.ts --apply
 *   npx tsx scripts/reprice-shopify-fast.ts --apply --verify-bulk
 *   npx tsx scripts/reprice-shopify-fast.ts --apply --only-drifted --include-sold-out --no-read --bulk-push
 */
import "dotenv/config";

import { prisma } from "@/app/lib/prisma";
import { formatShopifyApiMetricsLine, shopifyGraphQL } from "@/lib/shopifyAdmin";
import {
  exportVariantSnapshot,
  groupSnapshotByProduct,
  type SnapshotVariantNode,
} from "@/shopify/bulk/variantSnapshot";
import { chunkJsonlLines, runBulkMutation, type BulkMutationRun } from "@/shopify/bulk/bulkMutation";
import { computeStxSellPrices, pickShopifyVariantBySize, sizeLabelKey, sizesContradict, stockxSizeName } from "@/shopify/stx/syncShopifyStxPrices";
import { lotCountFromHandle, sameLotSize } from "@/shopify/stx/lotHandle";
import { buildBarcodeOwners, sizeMatchAllowed } from "@/shopify/stx/sharedPages";
import { isAdminOnlyShopifyVariant } from "@/shopify/protection/adminOnlyProducts";
import { cleanGtin } from "@/shopify/restock/gtinNormalize";
import { ONLINE_LOCATION, PHYSICAL_LOCATIONS } from "@/shopify/inventory/locationConfig";
import { readLastPushedExpress, sameShopifyPush, shopifyPushMetadata } from "@/shopify/stx/lastPushed";
import { linkSizes, type PageSize } from "@/shopify/stx/unbarcodedSweep";
import { goneVariants, readGaps, writeGaps } from "@/shopify/stx/pageGaps";
import { planWebStockSweep } from "@/shopify/stx/webStockSweepPlan";

/** Zero-padding-tolerant GTIN key (UPC-A vs EAN-13 vs GTIN-14). */
function gtinKey(value: string | null | undefined): string {
  return cleanGtin(String(value ?? "")).replace(/^0+/, "");
}

function num(name: string, fallback: number): number {
  const raw = process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const APPLY = process.argv.includes("--apply");
const ONLY_UNPRICED = process.argv.includes("--only-unpriced");
/** Only variants currently in stock on Shopify (ChannelListingState.lastPushedStock > 0). */
const ONLY_CLS_STOCK = process.argv.includes("--only-cls-stock");
const LIMIT = num("limit", 1000);
const SHARDS = Math.max(1, Math.floor(num("shards", 1)));
const SHARD = Math.min(SHARDS - 1, Math.floor(num("shard", 0)));
const SKIP_FRESH_HOURS = num("skip-fresh-hours", 24);
const MAX_PRICE = num("max-price", 20_000);
const PROGRESS_EVERY = Math.max(1, Math.floor(num("progress-every", 200)));
/** Parallel Shopify product pipelines (shared rate limiter). Default 1. */
const CONCURRENCY = Math.max(1, Math.min(24, Math.floor(num("concurrency", 1))));
/**
 * Only sizes whose DB row changed after the last Shopify write AND whose formula
 * price differs from that write. Newest changes first, capped by --max-products.
 */
const ONLY_DRIFTED = process.argv.includes("--only-drifted");
const MAX_PRODUCTS = Math.max(1, Math.floor(num("max-products", 1_000_000)));
const ONLY_PRODUCT = process.argv.find((a) => a.startsWith("--product="))?.split("=")[1]?.trim() ?? "";
const DRIFT_WINDOW_HOURS = Math.max(1, num("drift-window-hours", 12));
const VERIFY_BULK = process.argv.includes("--verify-bulk");
const FULL_READ = process.argv.includes("--full-read");
const MODE = VERIFY_BULK ? "verify-bulk" : FULL_READ ? "full-read" : ONLY_DRIFTED ? "drift" : "db-diff";
/** Send writes as Shopify bulk operations instead of one mutation per product. */
const BULK_PUSH = process.argv.includes("--bulk-push");
/** Push from the last stamp (variant id known) without reading the product. */
const NO_READ = !VERIFY_BULK && process.argv.includes("--no-read");
/** Product reads allowed per run in --no-read mode (rows never stamped). */
const MAX_READS = Math.max(0, Math.floor(num("max-reads", 300)));
/** Drift mode: also sizes that fell to stock 0 (express removal + Website stock 0). */
/** Sizes sent and not yet recorded: a deploy in between left the site and our record apart, without anybody knowing. */
const IN_FLIGHT_PATH = process.env.SHOPIFY_IN_FLIGHT_PATH ?? ".data/shopify-in-flight.json";
/** Sizes a former pass was sending when it was cut: what their page shows is not known, everything is sent again. */
let unsure = new Set<string>();
/** Every record is checked against the size it names, also those of sizes sold out: once, when the pairing rule changes. */
const ALL_LINKS = process.argv.includes("--all-links");
const PAGE_GAPS_PATH = process.env.SHOPIFY_PAGE_GAPS_PATH ?? ".data/shopify-page-gaps.json";
/** Most express options the verify sweep may remove in one pass (safety cap). */
const EXPRESS_SWEEP_MAX = Math.max(0, num("express-sweep-max", 15000));
/** Most Website-stock zeroings the verify sweep sends in one pass; the rest goes out the next pass. */
const WEB_STOCK_SWEEP_MAX = Math.max(0, num("web-stock-sweep-max", 45_000));
/** Above this share of the in-stock catalogue the sweep list is treated as a broken query: nothing sent. */
const WEB_STOCK_SWEEP_MAX_SHARE = Math.min(1, num("web-stock-sweep-max-share", 0.05));
const INCLUDE_SOLD_OUT = ONLY_DRIFTED && process.argv.includes("--include-sold-out");
/** Website-stock location written by the bulk feed (1 with an ask, 0 without). */
const ONLINE_LOCATION_ID = ONLINE_LOCATION.id;
/** Drift ids per catalogue-join statement (keeps each statement well under the timeout). */
const DRIFT_ID_BATCH = Math.max(1000, Math.floor(num("drift-batch", 15_000)));

const VARIANTS_QUERY = /* GraphQL */ `
query FastRepriceProduct($id: ID!, $first: Int!, $loc: ID!) {
  product(id: $id) {
    id
    handle
    variants(first: $first) {
      pageInfo { hasNextPage }
      nodes {
        id
        title
        barcode
        price
        priceLocked: metafield(namespace: "custom", key: "price_locked") { value }
        usSize: metafield(namespace: "custom", key: "us_size") { value }
        expressPrice: metafield(namespace: "custom", key: "express_price") { value }
        inventoryItem {
          id
          inventoryLevel(locationId: $loc) { quantities(names: ["available"]) { quantity } }
        }
      }
    }
  }
}`;

/** Website-stock write (API 2026-07: changeFromQuantity mandatory, null = no compare). */
const STOCK_SET = /* GraphQL */ `
mutation FastRepriceStock($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    userErrors { field message }
  }
}`;

// Bulk feed mutations: one JSONL line = the variables of one call (see shopify/bulk/bulkMutation.ts).
const BULK_FEED_PRICE_MUTATION = /* GraphQL */ `
mutation call($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id }
    userErrors { field message }
  }
}`;
const BULK_FEED_META_SET_MUTATION = /* GraphQL */ `
mutation call($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { id }
    userErrors { field message }
  }
}`;
const BULK_FEED_META_DELETE_MUTATION = /* GraphQL */ `
mutation call($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    deletedMetafields { ownerId key }
    userErrors { field message }
  }
}`;
const BULK_FEED_STOCK_MUTATION = STOCK_SET;

function liveExpressAmount(raw: string | null | undefined): number | null {
  if (!raw) return null;
  try {
    const n = Number((JSON.parse(raw) as { amount?: string }).amount);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

const METAFIELDS_DELETE = /* GraphQL */ `
mutation FastRepriceMetaDelete($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    userErrors { message }
  }
}`;

const BULK_UPDATE = /* GraphQL */ `
mutation FastRepriceBulk($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    userErrors { field message }
  }
}`;

const METAFIELDS_SET = /* GraphQL */ `
mutation FastRepriceMeta($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    userErrors { message }
  }
}`;

type Row = {
  supplierVariantId: string;
  providerKey: string | null;
  gtin: string | null;
  ean: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  sizeRaw: string | null;
  deliveryType: string | null;
  price: number | null;
  standardBuyPrice: number | null;
  expressBuyPrice: number | null;
  supplierProductName: string | null;
  supplierBrand: string | null;
  shopifyProductId: string;
  productHandle: string | null;
  lastPushedPrice: number | null;
  lastPushedMeta: unknown;
  /** Last stamp: Shopify ids known from an earlier read (null = never pushed). */
  externalVariantId: string | null;
  externalInventoryItemId: string | null;
  /** StockX stock of the size (0 = sold out on StockX; only with --include-sold-out). */
  stock: number | null;
};

function toProductGid(id: string): string {
  return id.startsWith("gid://") ? id : `gid://shopify/Product/${id}`;
}

type StampRow = {
  providerKey: string;
  supplierVariantId: string;
  gtin: string;
  variantId: string;
  /** null = sold out: price untouched, express removed, Website stock 0. */
  price: number | null;
  expressPrice: number | null;
  /** Kept when known so later passes can write Website stock without a read. */
  inventoryItemId?: string | null;
  /** Shopify price_locked seen on the last read: --no-read passes skip the size. */
  locked?: boolean;
  /** Website-stock quantity written or seen (undefined = unknown this pass); kept as metadata webStock. */
  stock?: number | null;
};

/**
 * Metadata kept on ChannelListingState for the --no-read passes. The Website stock we wrote lives
 * here as `webStock`: `lastPushedStock` is owned by the location-mirror trigger and cannot be set.
 */
function readStampMeta(meta: unknown): { locked: boolean; webStock: number | null } {
  const m = meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
  const ws = Number(m.webStock);
  return { locked: m.locked === true, webStock: m.webStock == null || !Number.isFinite(ws) ? null : ws };
}

/**
 * When this run read the DB. Stamps carry it as lastSyncedAt, not the write time: a row the
 * DB changed after the read (a verify pass takes hours) then still counts as drifted.
 */
let RUN_READ_AT = new Date();

/**
 * The key of a size's listing record. A size without barcode has no provider key: it was never recorded, so the
 * short passes did not see it and its stock was never taken off (2026-12-30, #8265). Its StockX id does the job.
 */
function stampKey(row: { providerKey: string | null; supplierVariantId: string }): string {
  return row.providerKey ?? row.supplierVariantId;
}

type PageStamp = StampRow & { productGid: string };
const STAMP_BATCH = 1000;

/** One statement per batch: row-by-row upserts made a full pass take days. */
async function stampListingState(rows: PageStamp[]): Promise<void> {
  if (rows.length === 0) return;
  const unique = Array.from(new Map(rows.map((r) => [r.providerKey, r])).values());
  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ChannelListingState" AS c
         ("id", "channel", "providerKey", "supplierVariantId", "gtin", "externalVariantId",
          "externalProductId", "externalInventoryItemId", "externalLocationId", "lastPushedPrice",
          "lastPushedStock", "metadataJson", "lastSyncedAt", "lastError", "createdAt", "updatedAt")
       SELECT gen_random_uuid()::text, 'SHOPIFY', v.pk, v.sv, v.gtin, v.vid, v.pid, v.inv,
              CASE WHEN v.stock IS NULL THEN NULL ELSE $10::text END, v.price, NULL,
              jsonb_build_object('expressPrice', v.express, 'locked', v.locked)
                || CASE WHEN v.stock IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('webStock', v.stock) END,
              $12::timestamptz, NULL, now(), now()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::numeric[], $7::numeric[],
                   $8::text[], $9::boolean[], $11::int[], $6::text[])
            AS v(pk, sv, gtin, vid, price, express, inv, locked, stock, pid)
       ON CONFLICT ("channel", "providerKey") DO UPDATE SET
         "supplierVariantId" = EXCLUDED."supplierVariantId",
         "gtin" = EXCLUDED."gtin",
         "externalVariantId" = EXCLUDED."externalVariantId",
         "externalProductId" = EXCLUDED."externalProductId",
         "externalInventoryItemId" = COALESCE(EXCLUDED."externalInventoryItemId", c."externalInventoryItemId"),
         "externalLocationId" = COALESCE(EXCLUDED."externalLocationId", c."externalLocationId"),
         "lastPushedPrice" = COALESCE(EXCLUDED."lastPushedPrice", c."lastPushedPrice"),
         "metadataJson" = COALESCE(c."metadataJson", '{}'::jsonb) || EXCLUDED."metadataJson",
         "lastSyncedAt" = EXCLUDED."lastSyncedAt",
         "lastError" = NULL,
         "updatedAt" = EXCLUDED."updatedAt"`,
      unique.map((r) => r.providerKey),
      unique.map((r) => r.supplierVariantId),
      unique.map((r) => r.gtin),
      unique.map((r) => r.variantId),
      unique.map((r) => r.price),
      unique.map((r) => r.productGid),
      unique.map((r) => r.expressPrice),
      unique.map((r) => r.inventoryItemId ?? null),
      unique.map((r) => r.locked === true),
      ONLINE_LOCATION_ID,
      unique.map((r) => (r.stock === undefined ? null : r.stock)),
      RUN_READ_AT
    );
  } catch (err) {
    // best-effort bookkeeping: the next pass re-reads these rows
    console.error(`  stamp failed (${unique.length} sizes, ${unique[0]!.productGid}…):`, err instanceof Error ? err.message.slice(-200) : err);
  }
}

function isPriceDrifted(r: Row): boolean {
  if (INCLUDE_SOLD_OUT && (r.stock ?? 0) <= 0) {
    // Sold out on StockX: worth a pass only when our last write left an express option or
    // Website stock on Shopify. Never-stamped sizes wait for the nightly bulk verify.
    if (r.lastPushedPrice == null || !r.externalVariantId) return false;
    if (unsure.has(r.supplierVariantId)) return true;
    const lastExpress = readLastPushedExpress(r.lastPushedMeta);
    return lastExpress === undefined || lastExpress !== null || (readStampMeta(r.lastPushedMeta).webStock ?? 0) > 0;
  }
  const computed = computeStxSellPrices({
    stxRow: {
      deliveryType: r.deliveryType,
      price: r.price,
      standardBuyPrice: r.standardBuyPrice,
      expressBuyPrice: r.expressBuyPrice,
      supplierProductName: r.supplierProductName,
      supplierBrand: r.supplierBrand,
    },
    productHandle: r.productHandle,
  });
  if (computed.normalSell == null) return false;
  if (unsure.has(r.supplierVariantId)) return true;
  // Back in stock at the price the page already shows: still to be put on sale again.
  if (readStampMeta(r.lastPushedMeta).webStock === 0) return true;
  return !sameShopifyPush(
    { price: r.lastPushedPrice, express: readLastPushedExpress(r.lastPushedMeta) },
    computed
  );
}

function truthy(v: string | null | undefined): boolean {
  return String(v ?? "").trim().toLowerCase() === "true";
}

async function main() {
  console.log(
    `${APPLY ? "APPLY" : "DRY-RUN"} | mode=${MODE} | shard ${SHARD}/${SHARDS} | skip-fresh=${VERIFY_BULK ? 0 : SKIP_FRESH_HOURS}h | only-unpriced=${ONLY_UNPRICED} | only-drifted=${ONLY_DRIFTED} | only-cls-stock=${ONLY_CLS_STOCK} | concurrency=${CONCURRENCY} | max-price=${MAX_PRICE} | limit=${LIMIT}`
  );
  const startedAt = Date.now();
  RUN_READ_AT = new Date(startedAt);

  const shardClause =
    SHARDS > 1
      ? `AND (abs(hashtextextended(sss."shopifyProductId", 0)) % ${SHARDS}) = ${SHARD}`
      : "";
  // --product=<shopify product id or gid>: one product only (checks, repairs).
  const productClause = ONLY_PRODUCT
    ? `AND sss."shopifyProductId" IN ('${ONLY_PRODUCT.replace(/[^0-9]/g, "")}', 'gid://shopify/Product/${ONLY_PRODUCT.replace(/[^0-9]/g, "")}')`
    : "";
  const skipFreshClause = SKIP_FRESH_HOURS && !VERIFY_BULK
    ? `AND (cls."lastSyncedAt" IS NULL OR cls."lastSyncedAt" < NOW() - INTERVAL '${Math.round(SKIP_FRESH_HOURS)} hours')`
    : "";
  const onlyUnpricedClause = ONLY_UNPRICED ? `AND cls."lastPushedPrice" IS NULL` : "";
  // Drift: pick recently changed sizes on the SupplierVariant.updatedAt index first, then
  // join only those ids. Filtering inside the catalogue join scans every size and times out
  // when the DB is IO-bound. Older drift is covered by the full shard passes.
  // Half an hour of changes per statement: 135 000 changes in one read outran the pool's 2 minutes, and no price or
  // stock left for the shop for over two hours on 2026-12-30.
  const driftIds: string[] = [];
  if (ONLY_DRIFTED) {
    const slices = Math.round(DRIFT_WINDOW_HOURS) * 2;
    for (let i = slices; i > 0; i -= 1) {
      const got = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '300s'`);
          return tx.$queryRawUnsafe<Array<{ id: string }>>(`
          SELECT "supplierVariantId" AS id FROM "SupplierVariant"
          WHERE "updatedAt" > $1::timestamptz AT TIME ZONE 'UTC'
            ${i > 1 ? `AND "updatedAt" <= $2::timestamptz AT TIME ZONE 'UTC'` : "AND $2::timestamptz IS NOT NULL"}
            ${INCLUDE_SOLD_OUT ? "" : "AND stock > 0"}
            AND "supplierVariantId" LIKE 'stx_%'
            AND "manualLock" IS DISTINCT FROM TRUE`, new Date(startedAt - i * 1_800_000), new Date(startedAt - (i - 1) * 1_800_000));
        },
        { timeout: 330_000, maxWait: 30_000 }
      );
      for (const r of got) driftIds.push(r.id);
    }
  }
  if (ONLY_DRIFTED && BULK_PUSH && APPLY) {
    unsure = new Set(readGaps(IN_FLIGHT_PATH).keys());
    if (unsure.size > 0) {
      const list = [...unsure];
      for (let i = 0; i < list.length; i += 5000)
        await prisma.$executeRawUnsafe(`UPDATE "ChannelListingState" SET "lastSyncedAt" = NULL WHERE "channel" = 'SHOPIFY' AND "supplierVariantId" = ANY($1::text[])`, list.slice(i, i + 5000));
      const already = new Set(driftIds);
      for (const id of list) if (!already.has(id)) driftIds.push(id);
      console.log(`Pass cut while sending: ${unsure.size} sizes sent again`);
    }
  }
  if (ONLY_DRIFTED) console.log(`Drift candidates (changed < ${Math.round(DRIFT_WINDOW_HOURS)}h): ${driftIds.length}`);
  if (ONLY_DRIFTED && driftIds.length === 0) return;
  const driftParams = ONLY_DRIFTED ? [driftIds] : [];
  const onlyDriftedClause = ONLY_DRIFTED
    ? `AND sv."supplierVariantId" = ANY($1::text[])
       AND (cls."lastSyncedAt" IS NULL OR sv."updatedAt" > cls."lastSyncedAt")`
    : "";
  // Full passes read the whole catalogue; the DB can need more than 5 min when busy.
  const statementTimeout = ONLY_DRIFTED ? "300s" : "900s";
  const txOptions = { timeout: ONLY_DRIFTED ? 330_000 : 930_000, maxWait: 30_000 };
  // Drift passes are Shopify-rate-bound (~5 000 products per 50 min run) and smaller than
  // the backlog (36-78k drifted sizes on 2026-12-06). Newest-first re-pushed the same head
  // every run and starved the rest until it fell out of the window; least-recently-synced
  // first rotates through everything (a pushed size moves to the back via lastSyncedAt).
  const orderBy = ONLY_DRIFTED ? `cls."lastSyncedAt" ASC NULLS FIRST, sv."updatedAt" DESC` : `sss."shopifyProductId"`;

  const baseLimit = Math.max(1, Math.floor(LIMIT));
  /** The catalogue join for one batch of drift ids (or the whole shard when not drifting). */
  async function loadChunk(params: unknown[], limit: number): Promise<Row[]> {
  // Pooled 2min statement_timeout cancels the catalogue join when the DB is busy.
  const gtinRows = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${statementTimeout}'`);
      return tx.$queryRawUnsafe<Row[]>(`
    SELECT sv."supplierVariantId",
           sv."providerKey",
           sv."gtin",
           kv."ean" AS "ean",
           kv."sizeEu" AS "sizeEu",
           kv."sizeUs" AS "sizeUs",
           sv."sizeRaw" AS "sizeRaw",
           sv."deliveryType",
           sv."price"::float AS price,
           sv."standardBuyPrice"::float AS "standardBuyPrice",
           sv."expressBuyPrice"::float AS "expressBuyPrice",
           sv."supplierProductName",
           sv."supplierBrand",
           sss."shopifyProductId",
           p."urlKey" AS "productHandle",
           cls."lastPushedPrice"::float AS "lastPushedPrice",
           cls."metadataJson" AS "lastPushedMeta",
           cls."externalVariantId" AS "externalVariantId",
           cls."externalInventoryItemId" AS "externalInventoryItemId",
           sv.stock AS stock
    FROM "SupplierVariant" sv
    JOIN "KickDBVariant" kv
      ON kv."gtin" = sv."gtin" OR kv."ean" = sv."gtin"
    JOIN "KickDBProduct" p ON p."id" = kv."productId"
    JOIN "ShopifySyncState" sss
      ON sss."kickdbProductId" = p."kickdbProductId"
    LEFT JOIN "ChannelListingState" cls
      ON cls."channel" = 'SHOPIFY' AND cls."providerKey" = sv."providerKey"
    WHERE ${INCLUDE_SOLD_OUT ? "TRUE" : "sv.stock > 0"}
      AND sv."manualLock" IS DISTINCT FROM TRUE
      AND sv."supplierVariantId" LIKE 'stx_%'
      AND sv."gtin" IS NOT NULL
      AND COALESCE(sv."standardBuyPrice", sv.price) > 0
      AND sss."syncStatus" = 'synced'
      AND sss."shopifyProductId" IS NOT NULL
      ${ONLY_CLS_STOCK ? `AND cls."lastPushedStock" > 0` : ""}
      ${shardClause}
      ${productClause}
      ${skipFreshClause}
      ${onlyUnpricedClause}
      ${onlyDriftedClause}
    ORDER BY ${orderBy}
    LIMIT ${limit}
  `, ...params);
    },
    txOptions
  );

  const pendingSkipFresh = SKIP_FRESH_HOURS && !VERIFY_BULK
    ? `AND (cls."lastSyncedAt" IS NULL OR cls."lastSyncedAt" < NOW() - INTERVAL '${Math.round(SKIP_FRESH_HOURS)} hours')`
    : "";
  const pendingOnlyUnpriced = ONLY_UNPRICED
    ? `AND cls."lastPushedPrice" IS NULL`
    : "";
  const pendingOnlyDrifted = onlyDriftedClause;
  // ~240k no-GTIN Shopify sizes: the unwindowed scan takes ~150s, past the pooled 2min timeout.
  const noGtinRows = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${statementTimeout}'`);
      return tx.$queryRawUnsafe<Row[]>(`
    SELECT sv."supplierVariantId",
           sv."providerKey",
           sv."gtin",
           kv."ean" AS "ean",
           kv."sizeEu" AS "sizeEu",
           kv."sizeUs" AS "sizeUs",
           sv."sizeRaw" AS "sizeRaw",
           sv."deliveryType",
           sv."price"::float AS price,
           sv."standardBuyPrice"::float AS "standardBuyPrice",
           sv."expressBuyPrice"::float AS "expressBuyPrice",
           sv."supplierProductName",
           sv."supplierBrand",
           sss."shopifyProductId",
           p."urlKey" AS "productHandle",
           cls."lastPushedPrice"::float AS "lastPushedPrice",
           cls."metadataJson" AS "lastPushedMeta",
           cls."externalVariantId" AS "externalVariantId",
           cls."externalInventoryItemId" AS "externalInventoryItemId",
           sv.stock AS stock
    FROM "SupplierVariant" sv
    INNER JOIN "VariantMapping" m ON m."supplierVariantId" = sv."supplierVariantId"
    INNER JOIN "KickDBVariant" kv ON kv."id" = m."kickdbVariantId"
    INNER JOIN "KickDBProduct" p ON p."id" = kv."productId"
    INNER JOIN "ShopifySyncState" sss ON sss."kickdbProductId" = p."kickdbProductId"
    LEFT JOIN "ChannelListingState" cls
      ON cls."channel" = 'SHOPIFY' AND cls."providerKey" = COALESCE(sv."providerKey", sv."supplierVariantId")
    WHERE ${INCLUDE_SOLD_OUT ? "TRUE" : "sv.stock > 0"}
      AND sv."manualLock" IS DISTINCT FROM TRUE
      AND sv."supplierVariantId" LIKE 'stx_%'
      -- No barcode, OR a barcode the catalogue size does not carry (first query cannot see those):
      -- 2026-12-18 an adidas size priced 139 sold for 207 because it fell in neither query.
      AND (sv."gtin" IS NULL OR (kv."gtin" IS DISTINCT FROM sv."gtin" AND kv."ean" IS DISTINCT FROM sv."gtin"))
      AND COALESCE(sv."standardBuyPrice", sv.price) > 0
      AND sss."syncStatus" = 'synced'
      AND sss."shopifyProductId" IS NOT NULL
      ${ONLY_CLS_STOCK ? `AND cls."lastPushedStock" > 0` : ""}
      ${shardClause}
      ${productClause}
      ${pendingSkipFresh}
      ${pendingOnlyUnpriced}
      ${pendingOnlyDrifted}
    ORDER BY
      CASE
        WHEN sv."supplierProductName" ~* '(pokemon|pokémon|tcg|trading card|booster box|booster pack|elite trainer)'
        THEN 0 ELSE 1
      END,
      sv.stock DESC,
      sss."shopifyProductId"
    LIMIT ${limit}
  `, ...params);
    },
    txOptions
  );
  return [...gtinRows, ...noGtinRows];
  }

  // Drift ids go through the join in batches: one statement over 90k ids outlives the timeout.
  const idBatches: Array<string[] | null> = ONLY_DRIFTED
    ? Array.from({ length: Math.ceil(driftIds.length / DRIFT_ID_BATCH) }, (_, i) =>
        driftIds.slice(i * DRIFT_ID_BATCH, (i + 1) * DRIFT_ID_BATCH)
      )
    : [null];
  void driftParams;
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const ids of idBatches) {
    const remaining = baseLimit - rows.length;
    if (remaining <= 0) break;
    const tBatch = Date.now();
    const got = await loadChunk(ids ? [ids] : [], remaining);
    if (ids && idBatches.length > 1) {
      console.log(`  drift batch ${ids.length} ids → ${got.length} rows in ${Math.round((Date.now() - tBatch) / 1000)}s`);
    }
    for (const r of got) {
      if (seen.has(r.supplierVariantId)) continue;
      seen.add(r.supplierVariantId);
      rows.push(r);
      if (rows.length >= baseLimit) break;
    }
  }

  // Sizes whose formula price equals our last push are skipped without a Shopify
  // read; external overwrites of those are caught by the --verify-bulk pass.
  const dbDiff = MODE === "db-diff" || MODE === "drift";
  const gaps = readGaps(PAGE_GAPS_PATH);
  const drifted = dbDiff ? rows.filter(isPriceDrifted) : rows;
  // A size its page does not have: nothing to write, and no reason to read the page again.
  const loaded = NO_READ ? drifted.filter((r) => r.externalVariantId || !gaps.has(r.supplierVariantId)) : drifted;
  const neverPushed = loaded.filter((r) => r.lastPushedPrice == null).length;

  // Group rows by Shopify product. Barcode map for primary match; full list for
  // size-EU fallback when Shopify has the size but an empty/wrong barcode.
  const byProduct = new Map<string, { byBarcode: Map<string, Row>; rows: Row[] }>();
  const seenSv = new Set<string>();
  for (const r of loaded) {
    if (seenSv.has(r.supplierVariantId)) continue;
    seenSv.add(r.supplierVariantId);
    const pid = String(r.shopifyProductId);
    let bucket = byProduct.get(pid);
    if (!bucket) {
      if (byProduct.size >= MAX_PRODUCTS) continue;
      bucket = { byBarcode: new Map(), rows: [] };
      byProduct.set(pid, bucket);
    }
    bucket.rows.push(r);
    for (const k of [gtinKey(r.gtin), gtinKey(r.ean)].filter(Boolean)) {
      bucket.byBarcode.set(k, r);
    }
  }

  console.log(
    `Rows: ${rows.length}${dbDiff ? ` | drifted: ${loaded.length} (never pushed: ${neverPushed}, not on their page: ${drifted.length - loaded.length})` : ""} | products: ${byProduct.size}`
  );
  if (byProduct.size === 0) {
    console.log(formatShopifyApiMetricsLine(`SHOPIFY_API][${MODE}`));
    return;
  }

  let snapshotNodes: Map<string, SnapshotVariantNode[]> | null = null;
  if (VERIFY_BULK) {
    const t0 = Date.now();
    // Website-stock level included: gives inventoryItemId + online quantity for the bulk feed.
    const snapshot = await exportVariantSnapshot({
      locationId: ONLINE_LOCATION_ID,
      metafieldKeys: ["price_locked", "us_size", "express_price", "express_available", "delivery_48h"],
    });
    snapshotNodes = groupSnapshotByProduct(snapshot);
    console.log(
      `Bulk snapshot: variants=${snapshot.size} products=${snapshotNodes.size} in ${Math.round((Date.now() - t0) / 1000)}s`
    );
    snapshot.clear();
  }
  /** Shopify variants a DB row was paired with this run, and that row (the verify sweep leaves them alone). */
  const pairedVariantIds = new Map<string, string>();
  let productsMissingInSnapshot = 0;
  let verifiedStampSkipped = 0;

  let productsDone = 0;
  let variantsPushed = 0;
  let variantsUnchanged = 0;
  let variantsLocked = 0;
  let variantsNoMatch = 0;
  let variantsMatchedBySize = 0;
  let variantsCeiling = 0;
  let variantsAdminOnly = 0;
  let expressRemoved = 0;
  let stockWrites = 0;
  let productErrors = 0;
  let productsFromStamp = 0;
  let productsDeferredNoRead = 0;
  /** Pages out of reads whose recorded sizes went out all the same. */
  let productsPartly = 0;
  const gapsFound: string[] = [];
  /** Records that point to a size their page no longer has, or to another size. */
  const goneRecords: Array<{ supplierVariantId: string | null; variantId: string }> = [];
  let readsUsed = 0;

  // Sizes without an express ask first: a wrong express option costs the most.
  const withoutExpress = (b: { rows: Row[] }) => b.rows.filter((r) => r.expressBuyPrice == null).length;
  // Short passes read a limited number of pages: drawn at random, so that none is always the last.
  const productEntries = NO_READ
    ? Array.from(byProduct.entries(), (e) => ({ e, k: Math.random() })).sort((a, b) => a.k - b.k).map((x) => x.e)
    : Array.from(byProduct.entries()).sort((a, b) => withoutExpress(b[1]) - withoutExpress(a[1]));
  // Physically held variants keep their express option. Loaded once, not per product.
  const physicalVariantIds = new Set(
    (
      await prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT DISTINCT "shopifyVariantId" AS id FROM "ShopifyVariantLocationStock"
         WHERE "sourceType" = 'physical' AND "available" > 0 AND "locationId" = ANY($1::text[])`,
        PHYSICAL_LOCATIONS.map((l) => l.id)
      )
    ).map((r) => r.id)
  );
  // Shopify pages that several catalogue products of different lot sizes point to (a single and its
  // "4x Lot"). A size of such a page is never priced from its stamp: the page is read so the lot-size
  // guard below sees its real handle. 2026-12-23: a 4x Lot page sold at the single's 155 instead of 362,
  // the drift pass pushed the single's stamp onto it between two nightly checks.
  const sharedPages = await prisma.$queryRawUnsafe<Array<{ id: string; handles: string[]; products: string[] }>>(
    `SELECT "shopifyProductId" AS id, array_agg(DISTINCT "shopifyHandle") AS handles,
            array_agg(DISTINCT "kickdbProductId") AS products
       FROM "ShopifySyncState"
      WHERE "syncStatus" = 'synced' AND "shopifyProductId" IS NOT NULL
      GROUP BY 1
     HAVING count(DISTINCT "kickdbProductId") > 1`
  );
  const mixedLotProducts = new Set(
    sharedPages
      .filter((r) => new Set((r.handles ?? []).filter(Boolean).map((h) => lotCountFromHandle(h))).size > 1)
      .map((r) => toProductGid(r.id))
  );
  // Pages that two StockX products point to (men's and women's version): never priced from the stamp,
  // which may sit on the other product's size, and never matched by size number onto its barcode.
  const sharedProducts = new Set(sharedPages.map((r) => toProductGid(r.id)));
  const barcodeOwners = buildBarcodeOwners(
    sharedPages.length === 0
      ? []
      : await prisma.$queryRawUnsafe<Array<{ slug: string | null; gtin: string | null; ean: string | null }>>(
          `SELECT p."urlKey" AS slug, v."gtin", v."ean"
             FROM "KickDBProduct" p
             JOIN "KickDBVariant" v ON v."productId" = p."id"
            WHERE p."kickdbProductId" = ANY($1::text[]) AND (v."gtin" IS NOT NULL OR v."ean" IS NOT NULL)`,
          sharedPages.flatMap((r) => r.products)
        ),
    gtinKey
  );
  let nextIdx = 0;

  // ---- Bulk feed: writes are collected here and sent as bulk operations after the walk. ----
  type BulkOp = "price" | "metaSet" | "metaDelete" | "stock";
  type PendingStamp = { stamp: StampRow; productGid: string; refs: Array<{ op: BulkOp; index: number }> };
  const bulkLines: Record<BulkOp, Record<string, unknown>[]> = { price: [], metaSet: [], metaDelete: [], stock: [] };
  const pendingStamps: PendingStamp[] = [];
  /** Sizes the full check takes off the site: their record says 0 once Shopify accepted it. */
  const sweptLines: Array<{ variantId: string; index: number }> = [];
  const bulkPushed: Record<BulkOp, number> = { price: 0, metaSet: 0, metaDelete: 0, stock: 0 };

  function stockLine(inventoryItemId: string, quantity: number): Record<string, unknown> {
    return {
      input: {
        name: "available",
        reason: "correction",
        quantities: [{ inventoryItemId, locationId: ONLINE_LOCATION_ID, quantity, changeFromQuantity: null }],
      },
      idempotencyKey: `bulk-feed:${inventoryItemId}:${quantity}:${startedAt}`,
    };
  }

  type VariantNode = {
    id: string;
    title: string | null;
    barcode: string | null;
    price: string | null;
    priceLocked: { value: string | null } | null;
    usSize: { value: string | null } | null;
    expressPrice: { value: string | null } | null;
    inventoryItemId?: string | null;
    /** Website-stock quantity; null = not stocked at that location / unknown. */
    onlineAvailable?: number | null;
  };

  /** A node rebuilt from the last stamp: what Shopify showed after our last write. */
  function nodeFromStamp(row: Row): VariantNode {
    const lastExpress = readLastPushedExpress(row.lastPushedMeta);
    if (unsure.has(row.supplierVariantId)) {
      // Nothing of the page is known: every value is made to look wrong, so that every value is written.
      return {
        id: String(row.externalVariantId), title: null, barcode: row.gtin, price: null, priceLocked: null, usSize: null,
        expressPrice: { value: "{}" }, inventoryItemId: row.externalInventoryItemId,
        onlineAvailable: row.externalInventoryItemId ? ((row.stock ?? 0) > 0 ? 0 : 1) : null,
      };
    }
    return {
      id: String(row.externalVariantId),
      title: null,
      barcode: row.gtin,
      price: row.lastPushedPrice != null ? row.lastPushedPrice.toFixed(2) : null,
      priceLocked: null,
      usSize: null,
      expressPrice:
        lastExpress != null ? { value: JSON.stringify({ amount: lastExpress.toFixed(2), currency_code: "CHF" }) } : null,
      inventoryItemId: row.externalInventoryItemId,
      onlineAvailable: row.externalInventoryItemId ? readStampMeta(row.lastPushedMeta).webStock : null,
    };
  }

  function canPushFromStamp(productGid: string, bucket: { rows: Row[] }): boolean {
    if (!NO_READ) return false;
    // A page shared by a single and a lot: only its real handle says which rows may price it.
    if (mixedLotProducts.has(productGid) || sharedProducts.has(productGid)) return false;
    if (bucket.rows.some((r) => lotCountFromHandle(r.productHandle) > 1)) return false;
    // Two sizes stamped on one Shopify variant: Shopify refuses the whole product
    // ("Duplicated input value"), so read it and let the barcode say which one is right.
    const sizeOfVariant = new Map<string, string>();
    for (const r of bucket.rows) {
      if (!r.externalVariantId) return false;
      const other = sizeOfVariant.get(r.externalVariantId);
      if (other && other !== r.supplierVariantId) return false;
      sizeOfVariant.set(r.externalVariantId, r.supplierVariantId);
    }
    return bucket.rows.every(
      (r) =>
        r.externalVariantId &&
        r.lastPushedPrice != null &&
        !readStampMeta(r.lastPushedMeta).locked &&
        !physicalVariantIds.has(r.externalVariantId)
    );
  }

  /** Out of reads: the recorded sizes of the page can still follow StockX, only the others wait. */
  function keepRecordedRows(productGid: string, bucket: { byBarcode: Map<string, Row>; rows: Row[] }): boolean {
    const recorded = bucket.rows.filter(
      (r) =>
        r.externalVariantId &&
        r.lastPushedPrice != null &&
        !readStampMeta(r.lastPushedMeta).locked &&
        !physicalVariantIds.has(r.externalVariantId)
    );
    if (recorded.length === 0 || !canPushFromStamp(productGid, { rows: recorded })) return false;
    bucket.rows = recorded;
    return true;
  }

  /** Sizes already right on the site: recorded by the thousand, a product at a time took hours. */
  let verifiedBuffer: PageStamp[] = [];
  async function stampVerified(rows: StampRow[], productGid: string, flush = false): Promise<void> {
    for (const r of rows) verifiedBuffer.push({ ...r, productGid });
    if (verifiedBuffer.length === 0 || (verifiedBuffer.length < STAMP_BATCH && !flush)) return;
    const batch = verifiedBuffer;
    verifiedBuffer = [];
    await stampListingState(batch);
  }

  async function processOne(rawProductId: string, bucket: { byBarcode: Map<string, Row>; rows: Row[] }) {
    const productGid = toProductGid(rawProductId);
    let productData: {
      product: {
        id: string;
        handle?: string | null;
        variants: { pageInfo: { hasNextPage: boolean }; nodes: VariantNode[] };
      } | null;
    };
    // Pairings fixed by the stamp (no barcode/size matching needed).
    let stampPairings: Array<{ row: Row; node: VariantNode }> | null = null;
    if (snapshotNodes) {
      const fromSnapshot = snapshotNodes.get(productGid);
      if (!fromSnapshot) {
        productsMissingInSnapshot += 1;
        return;
      }
      productData = { product: { id: productGid, variants: { pageInfo: { hasNextPage: false }, nodes: fromSnapshot } } };
    } else if (
      canPushFromStamp(productGid, bucket) ||
      (NO_READ && readsUsed >= MAX_READS && keepRecordedRows(productGid, bucket) && (productsPartly += 1) > 0)
    ) {
      productsFromStamp += 1;
      // The catalogue join can return one size twice: send each variant once.
      const oncePerVariant = [...new Map(bucket.rows.map((r) => [r.externalVariantId, r])).values()];
      stampPairings = oncePerVariant.map((row) => ({ row, node: nodeFromStamp(row) }));
      productData = {
        product: { id: productGid, variants: { pageInfo: { hasNextPage: false }, nodes: stampPairings.map((p) => p.node) } },
      };
    } else {
      if (NO_READ && readsUsed >= MAX_READS) {
        productsDeferredNoRead += 1;
        return;
      }
      readsUsed += 1;
      try {
        // Shopify throttles on *requested* cost (scales with `first`); most
        // products have < 40 sizes, so ask small and refetch only when truncated.
        let res = await shopifyGraphQL<typeof productData>(VARIANTS_QUERY, {
          id: productGid,
          first: 80,
          loc: ONLINE_LOCATION_ID,
        });
        if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
        if (res.data?.product?.variants?.pageInfo?.hasNextPage) {
          res = await shopifyGraphQL<typeof productData>(VARIANTS_QUERY, {
            id: productGid,
            first: 250,
            loc: ONLINE_LOCATION_ID,
          });
          if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
        }
        productData = res.data;
        for (const node of productData?.product?.variants?.nodes ?? []) {
          const raw = node as VariantNode & {
            inventoryItem?: { id: string; inventoryLevel: { quantities: Array<{ quantity: number }> } | null } | null;
          };
          node.inventoryItemId = raw.inventoryItem?.id ?? null;
          node.onlineAvailable = raw.inventoryItem?.inventoryLevel
            ? Number(raw.inventoryItem.inventoryLevel.quantities?.[0]?.quantity ?? 0)
            : null;
        }
      } catch (err) {
        productErrors += 1;
        console.error(`  product ${productGid} query failed:`, err instanceof Error ? err.message : err);
        return;
      }
    }

    const nodes = productData?.product?.variants?.nodes ?? [];

    let lotGuardSkipped = false;
    // Several KickDB slugs (single, 2x-lot, 4x-lot…) can share one Shopify product.
    // Only price rows whose slug has the same lot size as the Shopify product handle,
    // else the single's price lands on the lot (order #7821: 207 instead of 583).
    const lotSizes = new Set(bucket.rows.map((r) => lotCountFromHandle(r.productHandle)));
    // A bucket holding only the single still needs the check when the page is shared with a lot.
    if (
      !stampPairings &&
      (lotSizes.size > 1 ||
        mixedLotProducts.has(productGid) ||
        bucket.rows.some((r) => lotCountFromHandle(r.productHandle) > 1))
    ) {
      let shopHandle = productData?.product?.handle ?? null;
      if (!shopHandle) {
        try {
          const h = await shopifyGraphQL<{ product: { handle: string | null } | null }>(
            `query($id: ID!){ product(id:$id){ handle } }`,
            { id: productGid }
          );
          shopHandle = h.data?.product?.handle ?? null;
        } catch {
          shopHandle = null;
        }
      }
      if (!shopHandle) return; // cannot prove lot size → never guess
      const before = bucket.rows.length;
      bucket.rows = bucket.rows.filter((r) => sameLotSize(r.productHandle, shopHandle));
      for (const [k, r] of Array.from(bucket.byBarcode.entries())) {
        if (!sameLotSize(r.productHandle, shopHandle)) bucket.byBarcode.delete(k);
      }
      if (bucket.rows.length < before) {
        console.log(`  lot-size guard: ${productGid} ${shopHandle} skipped ${before - bucket.rows.length} mismatched row(s)`);
        lotGuardSkipped = true;
      }
    }
    const bulkVariants: Array<{ id: string; price: string }> = [];
    const metafields: Array<{
      ownerId: string;
      namespace: string;
      key: string;
      type: string;
      value: string;
    }> = [];
    const stamped: StampRow[] = [];
    // Live price already correct: stamp too, so a restarted pass (deploy) skips
    // them via --skip-fresh-hours instead of re-walking from zero.
    const verified: StampRow[] = [];
    const expressDeletes: Array<{ ownerId: string; namespace: string; key: string }> = [];
    const stockUpdates: Array<{ inventoryItemId: string; quantity: number }> = [];
    const matchedSv = new Set<string>();
    const claimedVariantIds = new Set<string>();

    const pairings: Array<{ row: Row; node: VariantNode; via: "barcode" | "size" | "stamp" }> = [];
    if (stampPairings) {
      for (const p of stampPairings) {
        matchedSv.add(p.row.supplierVariantId);
        pairings.push({ ...p, via: "stamp" });
      }
    } else {
      // Pass 1: the size itself, as StockX names it. The barcode used to come first, and one moved by StockX to the next
      // size (or never cleaned on our page) gave a size the price of its neighbour. Pages of two StockX products hold
      // the same names twice: there the barcode speaks first.
      if (!sharedProducts.has(productGid)) {
        for (const row of bucket.rows) {
          const hit = pickShopifyVariantBySize(nodes, row.sizeEu, row.sizeUs ?? row.sizeRaw);
          if (!hit || claimedVariantIds.has(hit.id)) continue;
          matchedSv.add(row.supplierVariantId);
          claimedVariantIds.add(hit.id);
          pairings.push({ row, node: hit, via: "size" });
          if (gtinKey(hit.barcode) !== gtinKey(row.gtin)) variantsMatchedBySize += 1;
        }
      }

      // Pass 2: barcode match.
      for (const node of nodes) {
        const barcode = gtinKey(node.barcode);
        if (!barcode || claimedVariantIds.has(node.id)) continue;
        const row = bucket.byBarcode.get(barcode);
        if (!row) continue;
        if (matchedSv.has(row.supplierVariantId)) continue;
        if (!sharedProducts.has(productGid) && sizesContradict(stockxSizeName(row), node.title)) continue;
        matchedSv.add(row.supplierVariantId);
        claimedVariantIds.add(node.id);
        pairings.push({ row, node, via: "barcode" });
      }

      // Pass 3: pages of two products, sizes no barcode ties.
      const unmatchedRows = bucket.rows.filter((r) => !matchedSv.has(r.supplierVariantId));
      const freeNodes = nodes.filter((n) => !claimedVariantIds.has(n.id));
      for (const row of unmatchedRows) {
        const candidates = sharedProducts.has(productGid)
          ? freeNodes.filter((n) => sizeMatchAllowed(gtinKey(n.barcode), row.productHandle, barcodeOwners))
          : freeNodes;
        const hit = pickShopifyVariantBySize(candidates, row.sizeEu, row.sizeUs ?? row.sizeRaw);
        if (!hit) continue;
        matchedSv.add(row.supplierVariantId);
        claimedVariantIds.add(hit.id);
        // Remove claimed node from free pool for subsequent size matches.
        const idx = freeNodes.findIndex((n) => n.id === hit.id);
        if (idx >= 0) freeNodes.splice(idx, 1);
        pairings.push({ row, node: hit, via: "size" });
        variantsMatchedBySize += 1; // single-threaded interleaving OK for +=
      }
    }

    for (const p of pairings) pairedVariantIds.set(p.node.id, p.row.supplierVariantId);
    for (const { row, node } of pairings) {
      const physical = physicalVariantIds.has(node.id);
      // Website-stock inventory item is only kept when the variant is stocked at that location.
      const inventoryItemId = node.onlineAvailable != null ? (node.inventoryItemId ?? null) : null;
      if (truthy(node.priceLocked?.value)) {
        variantsLocked += 1;
        // Remember the lock so --no-read passes leave the size alone until the next read.
        if (row.lastPushedPrice != null) {
          verified.push({
            providerKey: stampKey(row),
            supplierVariantId: row.supplierVariantId,
            gtin: String(row.gtin ?? ""),
            variantId: node.id,
            price: null,
            expressPrice: readLastPushedExpress(row.lastPushedMeta) ?? null,
            inventoryItemId,
            locked: true,
          });
        }
        continue;
      }
      if (isAdminOnlyShopifyVariant(node.id, productGid)) {
        variantsAdminOnly += 1;
        continue;
      }

      // Sold out on StockX: no price change (the ask is gone), express off, Website stock 0.
      if (INCLUDE_SOLD_OUT && (row.stock ?? 0) <= 0) {
        if (physical) continue; // own pairs: the warehouse rules decide
        const hasExpress = node.expressPrice?.value != null;
        const stockToZero = inventoryItemId != null && (node.onlineAvailable ?? 0) > 0;
        if (!hasExpress && !stockToZero) {
          variantsUnchanged += 1;
          verified.push({
            providerKey: stampKey(row),
            supplierVariantId: row.supplierVariantId,
            gtin: String(row.gtin ?? ""),
            variantId: node.id,
            price: null,
            expressPrice: null,
            inventoryItemId,
            stock: inventoryItemId ? 0 : undefined,
          });
          continue;
        }
        if (hasExpress) {
          expressDeletes.push({ ownerId: node.id, namespace: "custom", key: "express_price" });
          metafields.push({ ownerId: node.id, namespace: "custom", key: "express_available", type: "boolean", value: "false" });
        }
        if (stockToZero) stockUpdates.push({ inventoryItemId: inventoryItemId!, quantity: 0 });
        stamped.push({
          providerKey: stampKey(row),
          supplierVariantId: row.supplierVariantId,
          gtin: String(row.gtin ?? ""),
          variantId: node.id,
          price: null,
          expressPrice: null,
          inventoryItemId,
          stock: stockToZero ? 0 : undefined,
        });
        continue;
      }

      const { normalSell, expressSell } = computeStxSellPrices({
        stxRow: {
          deliveryType: row.deliveryType,
          price: row.price,
          standardBuyPrice: row.standardBuyPrice,
          expressBuyPrice: row.expressBuyPrice,
          supplierProductName: row.supplierProductName,
          supplierBrand: row.supplierBrand,
        },
        productHandle: row.productHandle,
      });
      if (normalSell == null) continue;
      if (normalSell > MAX_PRICE) {
        // Above the ceiling the page kept its old, lower price and stayed on sale: a sale at a loss.
        variantsCeiling += 1;
        if (!physical && inventoryItemId != null && (node.onlineAvailable ?? 0) > 0) {
          stockUpdates.push({ inventoryItemId, quantity: 0 });
          stamped.push({ providerKey: stampKey(row), supplierVariantId: row.supplierVariantId, gtin: String(row.gtin ?? ""), variantId: node.id, price: null, expressPrice: liveExpressAmount(node.expressPrice?.value) ?? null, inventoryItemId, stock: 0 });
        }
        continue;
      }
      // Compare against the live Shopify price, not our last push: another writer
      // (legacy SSE consumer) may have overwritten it since.
      const livePrice = node.price != null ? Number(node.price) : null;
      const liveExpress = liveExpressAmount(node.expressPrice?.value);
      const removeExpress = expressSell == null && node.expressPrice?.value != null && !physical;
      const expressCurrent =
        expressSell == null
          ? !removeExpress
          : liveExpress != null && Math.abs(liveExpress - expressSell) < 0.005;
      // Website stock: 1 while StockX has an ask (own pairs never touched here).
      const stockToOne = inventoryItemId != null && !physical && (node.onlineAvailable ?? 0) <= 0;
      if (
        livePrice != null &&
        Number.isFinite(livePrice) &&
        Math.abs(livePrice - normalSell) < 0.005 &&
        expressCurrent &&
        !stockToOne
      ) {
        variantsUnchanged += 1;
        // Bulk verify walks the whole catalogue: only rewrite rows whose DB view is stale.
        const dbAlreadyCurrent =
          sameShopifyPush(
            { price: row.lastPushedPrice, express: readLastPushedExpress(row.lastPushedMeta) },
            { normalSell, expressSell }
          ) &&
          row.externalVariantId === node.id &&
          (inventoryItemId == null || row.externalInventoryItemId === inventoryItemId);
        if (VERIFY_BULK && dbAlreadyCurrent) {
          verifiedStampSkipped += 1;
        } else {
          verified.push({
            providerKey: stampKey(row),
            supplierVariantId: row.supplierVariantId,
            gtin: String(row.gtin ?? ""),
            variantId: node.id,
            price: normalSell,
            expressPrice: expressSell,
            inventoryItemId,
            stock: inventoryItemId ? node.onlineAvailable : undefined,
          });
        }
        continue;
      }

      if (livePrice == null || !Number.isFinite(livePrice) || Math.abs(livePrice - normalSell) >= 0.005) {
        bulkVariants.push({ id: node.id, price: normalSell.toFixed(2) });
      }
      if (expressSell != null && !expressCurrent) {
        metafields.push({
          ownerId: node.id,
          namespace: "custom",
          key: "express_price",
          type: "money",
          value: JSON.stringify({ amount: expressSell.toFixed(2), currency_code: "CHF" }),
        });
        metafields.push({ ownerId: node.id, namespace: "custom", key: "express_available", type: "boolean", value: "true" });
      } else if (removeExpress) {
        expressDeletes.push({ ownerId: node.id, namespace: "custom", key: "express_price" });
        // The Python consumer used to flip this flag with the price; it no longer writes prices.
        metafields.push({ ownerId: node.id, namespace: "custom", key: "express_available", type: "boolean", value: "false" });
      }
      if (stockToOne) stockUpdates.push({ inventoryItemId: inventoryItemId!, quantity: 1 });
      stamped.push({
        providerKey: stampKey(row),
        supplierVariantId: row.supplierVariantId,
        gtin: String(row.gtin ?? ""),
        variantId: node.id,
        price: normalSell,
        expressPrice: expressSell,
        inventoryItemId,
        stock: stockToOne ? 1 : inventoryItemId ? node.onlineAvailable : undefined,
      });
    }

    const wholePage = !stampPairings && !lotGuardSkipped && productData?.product?.variants?.pageInfo?.hasNextPage === false;
    for (const r of bucket.rows) {
      if (matchedSv.has(r.supplierVariantId)) continue;
      variantsNoMatch += 1;
      if (!wholePage) continue;
      gapsFound.push(r.supplierVariantId);
      // Neither by name nor by barcode: the record holds another size (the 42 for a 42 2/3), or one that is gone.
      if (r.externalVariantId) goneRecords.push({ supplierVariantId: r.supplierVariantId, variantId: r.externalVariantId });
    }

    // Sizes the guard left without any row of their own lot size: nothing backs them, so they leave the
    // site (2026-12-23: Spider-Man Prerelease 4x Lot sellable at the single's 177 while the lot was sold out).
    if (lotGuardSkipped) {
      for (const node of nodes) {
        if (claimedVariantIds.has(node.id) || pairedVariantIds.has(node.id)) continue;
        if (physicalVariantIds.has(node.id) || truthy(node.priceLocked?.value) || isAdminOnlyShopifyVariant(node.id, productGid)) continue;
        if (!node.inventoryItemId || node.onlineAvailable == null || node.onlineAvailable <= 0) continue;
        stockUpdates.push({ inventoryItemId: node.inventoryItemId, quantity: 0 });
        if (ONLY_PRODUCT) console.log(`  [size] ${node.title ?? node.id} no row of this lot size -> Website stock 0`);
      }
    }

    if (ONLY_PRODUCT) {
      // --product: say what each size does (checks and repairs of one product).
      for (const { row, node, via } of pairings) {
        const sell = computeStxSellPrices({
          stxRow: { deliveryType: row.deliveryType, price: row.price, standardBuyPrice: row.standardBuyPrice, expressBuyPrice: row.expressBuyPrice, supplierProductName: row.supplierProductName, supplierBrand: row.supplierBrand },
          productHandle: row.productHandle,
        });
        console.log(`  [size] ${String(row.sizeEu ?? row.sizeRaw).padEnd(8)} via ${via.padEnd(7)} shopify ${node.price ?? "?"} -> ${sell.normalSell ?? "?"}  (StockX ${row.standardBuyPrice ?? row.price}, stock ${row.stock})`);
      }
      for (const r of bucket.rows) {
        if (!matchedSv.has(r.supplierVariantId)) console.log(`  [size] ${String(r.sizeEu ?? r.sizeRaw).padEnd(8)} NO MATCH on the Shopify product (StockX ${r.standardBuyPrice ?? r.price}, stock ${r.stock})`);
      }
    }

    if (APPLY) await stampVerified(verified, productGid);

    const nothingToWrite =
      bulkVariants.length === 0 && metafields.length === 0 && expressDeletes.length === 0 && stockUpdates.length === 0;
    if (nothingToWrite) {
      productsDone += 1;
      return;
    }

    if (!APPLY) {
      expressRemoved += expressDeletes.length;
      variantsPushed += bulkVariants.length;
      stockWrites += stockUpdates.length;
      productsDone += 1;
      if (productsDone % PROGRESS_EVERY === 0) {
        console.log(
          `  [dry] ${productsDone} products, would push ${variantsPushed} variants, remove ${expressRemoved} express, ${stockWrites} stock writes (size-fallback ${variantsMatchedBySize}, from-stamp ${productsFromStamp})`
        );
      }
      return;
    }

    if (BULK_PUSH) {
      // Every write of this product is queued; the stamp waits for Shopify's per-line answer.
      const refs: Array<{ op: BulkOp; index: number }> = [];
      if (bulkVariants.length > 0) {
        refs.push({ op: "price", index: bulkLines.price.length });
        bulkLines.price.push({ productId: productGid, variants: bulkVariants });
      }
      for (let i = 0; i < metafields.length; i += 25) {
        refs.push({ op: "metaSet", index: bulkLines.metaSet.length });
        bulkLines.metaSet.push({ metafields: metafields.slice(i, i + 25) });
      }
      for (let i = 0; i < expressDeletes.length; i += 25) {
        refs.push({ op: "metaDelete", index: bulkLines.metaDelete.length });
        bulkLines.metaDelete.push({ metafields: expressDeletes.slice(i, i + 25) });
      }
      for (const s of stockUpdates) {
        refs.push({ op: "stock", index: bulkLines.stock.length });
        bulkLines.stock.push(stockLine(s.inventoryItemId, s.quantity));
      }
      for (const stamp of stamped) pendingStamps.push({ stamp, productGid, refs });
      expressRemoved += expressDeletes.length;
      variantsPushed += bulkVariants.length;
      stockWrites += stockUpdates.length;
      productsDone += 1;
      if (productsDone % PROGRESS_EVERY === 0) {
        console.log(
          `  [bulk] ${productsDone}/${byProduct.size} products queued | ${bulkLines.price.length} price lines | ${bulkLines.metaSet.length} metafield lines | ${bulkLines.metaDelete.length} delete lines | ${bulkLines.stock.length} stock lines`
        );
      }
      return;
    }

    if (bulkVariants.length > 0) {
      try {
        const upd = await shopifyGraphQL<{
          productVariantsBulkUpdate: { userErrors: Array<{ message: string }> };
        }>(BULK_UPDATE, { productId: productGid, variants: bulkVariants });
        const ue = [
          ...(upd.errors ?? []).map((e) => e.message),
          ...(upd.data?.productVariantsBulkUpdate?.userErrors ?? []).map((e) => e.message),
        ];
        if (ue.length) throw new Error(ue.join("; "));
      } catch (err) {
        productErrors += 1;
        console.error(`  product ${productGid} bulk update failed:`, err instanceof Error ? err.message : err);
        return;
      }
    }

    // A failed express write must not be stamped as done, or it is never retried.
    try {
      for (let i = 0; i < metafields.length; i += 25) {
        const res = await shopifyGraphQL<{ metafieldsSet: { userErrors: Array<{ message: string }> } }>(
          METAFIELDS_SET,
          { metafields: metafields.slice(i, i + 25) }
        );
        const errs = [...(res.errors ?? []), ...(res.data?.metafieldsSet?.userErrors ?? [])];
        if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
      }
      for (let i = 0; i < expressDeletes.length; i += 25) {
        const slice = expressDeletes.slice(i, i + 25);
        const res = await shopifyGraphQL<{ metafieldsDelete: { userErrors: Array<{ message: string }> } }>(
          METAFIELDS_DELETE,
          { metafields: slice }
        );
        const errs = [...(res.errors ?? []), ...(res.data?.metafieldsDelete?.userErrors ?? [])];
        if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
        expressRemoved += slice.length;
      }
      for (const s of stockUpdates) {
        const line = stockLine(s.inventoryItemId, s.quantity);
        const res = await shopifyGraphQL<{ inventorySetQuantities: { userErrors: Array<{ message: string }> } }>(
          STOCK_SET,
          line
        );
        const errs = [...(res.errors ?? []), ...(res.data?.inventorySetQuantities?.userErrors ?? [])];
        if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
        stockWrites += 1;
      }
    } catch (err) {
      productErrors += 1;
      console.error(`  product ${productGid} express/stock write failed:`, err instanceof Error ? err.message : err);
      return;
    }

    await stampListingState(stamped.map((r) => ({ ...r, productGid })));

    variantsPushed += bulkVariants.length;
    productsDone += 1;
    if (productsDone % PROGRESS_EVERY === 0) {
      console.log(
        `  ${productsDone}/${byProduct.size} products | pushed ${variantsPushed} variants | size-fallback ${variantsMatchedBySize} | unchanged ${variantsUnchanged} | express removed ${expressRemoved} | errors ${productErrors}`
      );
    }
  }

  async function worker() {
    for (;;) {
      const i = nextIdx++;
      if (i >= productEntries.length) return;
      const [rawProductId, bucket] = productEntries[i]!;
      await processOne(rawProductId, bucket);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, productEntries.length || 1) }, () => worker()));
  if (APPLY) await stampVerified([], "", true);

  /**
   * Fallback while the app has no bulk-operation access: each line is already the variables of
   * one call, so the same lines go out one call each (shared rate limiter, a few in flight).
   */
  let bulkAccessDenied = false;
  async function runLinesDirect(
    mutation: string,
    lines: Record<string, unknown>[],
    offset: number,
    ok: Set<number>,
    errors: Map<number, string>
  ): Promise<void> {
    let next = 0;
    const field = mutation.match(/\{\s*(\w+)\(/)?.[1] ?? "";
    async function one() {
      for (;;) {
        const i = next++;
        if (i >= lines.length) return;
        try {
          const res = await shopifyGraphQL<Record<string, { userErrors?: Array<{ message: string }> }>>(mutation, lines[i]!);
          const errs = [...(res.errors ?? []), ...(res.data?.[field]?.userErrors ?? [])];
          if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
          ok.add(offset + i);
        } catch (err) {
          errors.set(offset + i, err instanceof Error ? err.message : String(err));
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, lines.length || 1) }, () => one()));
  }

  /** Sends one operation's lines (split under 100 MB) and returns ok/failed per line index. */
  async function runBulkOp(op: BulkOp, mutation: string): Promise<{ ok: Set<number>; errors: Map<number, string> }> {
    const ok = new Set<number>();
    const errors = new Map<number, string>();
    const lines = bulkLines[op];
    if (lines.length === 0) return { ok, errors };
    const t0 = Date.now();
    for (const chunk of chunkJsonlLines(lines, { maxLines: 200_000 })) {
      let run: BulkMutationRun;
      try {
        if (bulkAccessDenied) throw new Error("Access denied for bulkOperationRunMutation (seen earlier this run)");
        run = await runBulkMutation({ mutation, lines: chunk.lines, label: `resell-feed-${op}-${MODE}` });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/access denied/i.test(msg)) {
          if (!bulkAccessDenied) console.error(`  [bulk ${op}] ${msg.slice(0, 140)} → sending the lines one call each`);
          bulkAccessDenied = true;
          await runLinesDirect(mutation, chunk.lines, chunk.offset, ok, errors);
          continue;
        }
        for (let i = 0; i < chunk.lines.length; i += 1) errors.set(chunk.offset + i, msg);
        console.error(`  [bulk ${op}] operation failed: ${msg}`);
        continue;
      }
      for (const r of run.results) {
        const idx = chunk.offset + r.lineNumber;
        if (r.errors.length === 0) ok.add(idx);
        else errors.set(idx, r.errors.join("; "));
      }
      console.log(
        `  [bulk ${op}] ${run.status} op=${run.operationId} lines=${run.lines} ok=${run.ok} failed=${run.failed} in ${Math.round(run.durationMs / 1000)}s`
      );
    }
    bulkPushed[op] = ok.size;
    if (errors.size > 0) {
      const sample = Array.from(errors.values()).slice(0, 5);
      console.error(`  [bulk ${op}] ${errors.size} line(s) refused, e.g. ${JSON.stringify(sample)}`);
    }
    console.log(`  [bulk ${op}] done in ${Math.round((Date.now() - t0) / 1000)}s`);
    return { ok, errors };
  }

  if (VERIFY_BULK && BULK_PUSH && snapshotNodes && SHARDS === 1) {
    await sweepUnbackedExpress(snapshotNodes);
    await linkAndSweep(snapshotNodes);
  }

  /**
   * The sizes no in-stock StockX row was paired with this run. Three answers, and nothing is left to a guess:
   * - recorded: its StockX size is known; sold out there, it leaves the site;
   * - never recorded: paired now by its name, or by its barcode, and recorded, sold out or not (unbarcodedSweep.ts);
   * - StockX has no such size: it leaves the site.
   * Own pairs (delivery_48h), price locks, admin-only products and sizes paired this run are kept.
   */
  async function linkAndSweep(byProductNodes: Map<string, SnapshotVariantNode[]>): Promise<void> {
    const candidates = new Map<string, { node: SnapshotVariantNode; page: string }>();
    let onSale = 0;
    for (const [productGid, nodes] of byProductNodes) {
      for (const node of nodes) {
        if ((node.onlineAvailable ?? 0) > 0) onSale += 1;
        if (!node.inventoryItemId || truthy(node.delivery48h?.value)) continue;
        if (pairedVariantIds.has(node.id) || physicalVariantIds.has(node.id)) continue;
        if (truthy(node.priceLocked?.value) || isAdminOnlyShopifyVariant(node.id, productGid)) continue;
        candidates.set(node.id, { node, page: productGid });
      }
    }
    const isOnSale = (id: string) => (candidates.get(id)!.node.onlineAvailable ?? 0) > 0;
    const ids = [...candidates.keys()];
    const drop = new Set<string>();
    const known = new Set<string>();
    // A record is believed when it names the same size as the page, or carries its barcode and does not name another.
    const sameSize = (node: SnapshotVariantNode, raw: string | null, gtin: string | null): boolean =>
      !raw ||
      sizeLabelKey(raw) === sizeLabelKey(node.title) ||
      (!/^(?:EU|US W|W) ?\d/i.test(raw) && sizeLabelKey(raw) === sizeLabelKey(node.usSize?.value)) ||
      (gtinKey(gtin) !== "" && gtinKey(gtin) === gtinKey(node.barcode) && !sizesContradict(raw, node.title));

    // Sizes recorded for two StockX sizes: each one's price went out in turn (18 sizes of 1,000 on 2026-12-30). Read once,
    // when the rule that pairs them changes: 1 million records, and the rule itself makes no new one.
    const doubles = ALL_LINKS ? await sizesRecordedTwice() : [];
    const wanted = new Set(doubles);
    const nodeById = new Map<string, SnapshotVariantNode>();
    for (const nodes of byProductNodes.values()) for (const n of nodes) if (wanted.has(n.id)) nodeById.set(n.id, n);
    for (let i = 0; i < doubles.length; i += 5000) {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string; sv: string; raw: string | null; gtin: string | null }>>(
        `SELECT c."externalVariantId" AS id, sv."supplierVariantId" AS sv, sv."sizeRaw" AS raw, sv."gtin" AS gtin
           FROM "ChannelListingState" c JOIN "SupplierVariant" sv ON sv."supplierVariantId" = c."supplierVariantId"
          WHERE c."channel" = 'SHOPIFY' AND c."externalVariantId" = ANY($1::text[]) AND sv."supplierVariantId" LIKE 'stx_%'`,
        doubles.slice(i, i + 5000)
      );
      for (const r of rows) {
        const node = nodeById.get(r.id);
        const owner = pairedVariantIds.get(r.id);
        if (!node || (owner ? owner === r.sv : sameSize(node, r.raw, r.gtin))) continue;
        goneRecords.push({ supplierVariantId: r.sv, variantId: r.id });
      }
    }
    const doubled = goneRecords.length;

    for (let i = 0; i < ids.length; i += 5000) {
      // Two keys: a barcode's, or the StockX id of a size without one.
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string; sv: string; raw: string | null; gtin: string | null; keep: boolean }>>(
        `SELECT cls."externalVariantId" AS id, COALESCE(k."supplierVariantId", i."supplierVariantId") AS sv,
                COALESCE(k."sizeRaw", i."sizeRaw") AS raw, COALESCE(k."gtin", i."gtin") AS gtin,
                (COALESCE(k.stock, i.stock, 0) > 0 OR COALESCE(k."manualLock", i."manualLock") IS TRUE
                 OR COALESCE(k."supplierVariantId", i."supplierVariantId") NOT LIKE 'stx_%') AS keep
           FROM "ChannelListingState" cls
           LEFT JOIN "SupplierVariant" k ON k."providerKey" = cls."providerKey"
           LEFT JOIN "SupplierVariant" i ON i."supplierVariantId" = cls."providerKey"
          WHERE cls."channel" = 'SHOPIFY' AND cls."externalVariantId" = ANY($1::text[])
            AND (k."id" IS NOT NULL OR i."id" IS NOT NULL)`,
        ids.slice(i, i + 5000)
      );
      const kept = new Set<string>();
      for (const r of rows) {
        const ours = !r.sv.startsWith("stx_");
        if (!ours && !sameSize(candidates.get(r.id)!.node, r.raw, r.gtin)) {
          goneRecords.push({ supplierVariantId: r.sv, variantId: r.id });
          continue;
        }
        known.add(r.id);
        if (r.keep) kept.add(r.id);
      }
      for (const r of rows) if (known.has(r.id) && !kept.has(r.id) && isOnSale(r.id)) drop.add(r.id);
    }
    console.log(`  [size links] ${doubles.length} sizes with two records, ${goneRecords.length} wrong records to clear (${goneRecords.length - doubled} on sizes not in stock)`);
    const fresh = await pairNewSizes(byProductNodes, new Map(ids.filter((id) => !known.has(id)).map((id) => [id, candidates.get(id)!.page])));
    for (const id of [...fresh.soldOut, ...fresh.unbacked]) if (isOnSale(id)) drop.add(id);

    const plan = planWebStockSweep({ drop: drop.size, candidates: onSale, max: WEB_STOCK_SWEEP_MAX, maxShare: WEB_STOCK_SWEEP_MAX_SHARE });
    if (plan.blocked) {
      console.error(
        `  [web stock sweep] ${drop.size} of ${onSale} sizes on sale (> ${WEB_STOCK_SWEEP_MAX_SHARE * 100} %): looks like a broken query or a StockX feed outage, nothing sent`
      );
    } else {
      console.log(
        `  [web stock sweep] ${drop.size} of ${onSale} sizes on sale that StockX does not sell` +
          (plan.deferred > 0 ? `: ${plan.send} sent now (cap ${WEB_STOCK_SWEEP_MAX}), ${plan.deferred} next pass` : "")
      );
    }
    const sent = new Set([...drop].slice(0, plan.send));
    if (!APPLY) return;
    for (const id of sent) {
      const item = candidates.get(id)!.node.inventoryItemId!;
      sweptLines.push({ variantId: id, index: bulkLines.stock.length });
      bulkLines.stock.push(stockLine(item, 0));
    }
    stockWrites += sent.size;
    // What the page shows today: a later pass compares against it without reading the page.
    const stamps: PageStamp[] = [];
    for (const [id, size] of fresh.links) {
      const { node, page } = candidates.get(id)!;
      const price = Number(node.price);
      stamps.push({
        providerKey: size.providerKey ?? size.supplierVariantId!,
        supplierVariantId: size.supplierVariantId!,
        gtin: size.gtin ?? "",
        variantId: id,
        price: node.price != null && Number.isFinite(price) ? price : null,
        expressPrice: liveExpressAmount(node.expressPrice?.value) ?? null,
        inventoryItemId: node.onlineAvailable != null ? node.inventoryItemId : null,
        stock: node.onlineAvailable ?? undefined,
        productGid: page,
      });
    }
    for (let i = 0; i < stamps.length; i += STAMP_BATCH) await stampListingState(stamps.slice(i, i + STAMP_BATCH));
    console.log(`  [size links] ${known.size} already recorded, ${stamps.length} recorded now`);
  }

  /** Walks the index a piece at a time: one statement over the million records outlives its timeout. */
  async function sizesRecordedTwice(): Promise<string[]> {
    const PIECE = 20_000;
    const out = new Set<string>();
    let after = "";
    let last = "";
    for (;;) {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "externalVariantId" AS id FROM "ChannelListingState" WHERE "externalVariantId" >= $1 ORDER BY "externalVariantId" LIMIT ${PIECE}`,
        after
      );
      // Each piece starts again with the last size of the one before: its own records are counted afresh.
      last = "";
      for (const r of rows) {
        if (r.id === last) out.add(r.id);
        last = r.id;
      }
      if (rows.length < PIECE || last === after) return [...out];
      after = last;
    }
  }

  /** Pairs sizes never recorded with the StockX sizes of their page, else with the owner of their barcode. */
  async function pairNewSizes(
    byProductNodes: Map<string, SnapshotVariantNode[]>,
    pageOfSize: Map<string, string>
  ): Promise<{ links: Map<string, PageSize>; soldOut: Set<string>; unbacked: Set<string> }> {
    const out = { links: new Map<string, PageSize>(), soldOut: new Set<string>(), unbacked: new Set<string>() };
    if (pageOfSize.size === 0) return out;
    const pages = new Map<string, Set<string>>();
    for (const [id, page] of pageOfSize) pages.set(page, (pages.get(page) ?? new Set()).add(id));
    const synced = await prisma.$queryRawUnsafe<Array<{ page: string; product: string }>>(
      `SELECT "shopifyProductId" AS page, "kickdbProductId" AS product FROM "ShopifySyncState"
        WHERE "syncStatus" = 'synced' AND "shopifyProductId" IS NOT NULL`
    );
    const pageOf = new Map(synced.filter((l) => pages.has(toProductGid(l.page))).map((l) => [l.product, toProductGid(l.page)]));
    const products = [...pageOf.keys()];
    const sizesOf = new Map<string, PageSize[]>();
    const COLUMNS = `sv."supplierVariantId", sv."providerKey", sv."gtin", sv.stock`;
    for (let i = 0; i < products.length; i += 1000) {
      const rows = await prisma.$queryRawUnsafe<Array<PageSize & { product: string }>>(
        `SELECT p."kickdbProductId" AS product, p."urlKey" AS slug, kv."sizeEu", COALESCE(kv."sizeUs", sv."sizeRaw") AS "sizeUs", ${COLUMNS},
                (COALESCE(sv."manualLock", false) OR EXISTS (
                   SELECT 1 FROM "VariantMapping" m
                     JOIN "SupplierVariant" o ON o."supplierVariantId" = m."supplierVariantId"
                    WHERE m."kickdbVariantId" = kv."id" AND o.stock > 0
                      AND o."supplierVariantId" <> 'stx_' || kv."kickdbVariantId")) AS keep
           FROM "KickDBProduct" p
           JOIN "KickDBVariant" kv ON kv."productId" = p."id"
           LEFT JOIN "SupplierVariant" sv ON sv."supplierVariantId" = 'stx_' || kv."kickdbVariantId"
          WHERE p."kickdbProductId" = ANY($1::text[])`,
        products.slice(i, i + 1000)
      );
      for (const { product, ...size } of rows) {
        const page = pageOf.get(product)!;
        const list = sizesOf.get(page);
        if (list) list.push(size);
        else sizesOf.set(page, [size]);
      }
    }
    let unknown = 0;
    const byBarcode = new Map<string, string[]>();
    const titleOf = new Map<string, string | null>();
    for (const [page, mine] of pages) {
      const nodes = byProductNodes.get(page) ?? [];
      const r = linkSizes(nodes, mine, sizesOf.get(page) ?? [], (n, size) =>
        !sharedProducts.has(page) || sizeMatchAllowed(gtinKey(n.barcode), size.slug, barcodeOwners)
      );
      for (const [id, size] of r.links) out.links.set(id, size);
      for (const id of r.soldOut) out.soldOut.add(id);
      unknown += r.unknown;
      for (const id of r.unbacked) {
        out.unbacked.add(id);
        const node = nodes.find((n) => n.id === id);
        titleOf.set(id, node?.title ?? null);
        const code = gtinKey(node?.barcode);
        if (code) byBarcode.set(code, [...(byBarcode.get(code) ?? []), id]);
      }
    }
    // A size of the men's version on the women's page: its barcode says which StockX size it is.
    const codes = [...byBarcode.keys()];
    for (let i = 0; i < codes.length; i += 2000) {
      const part = codes.slice(i, i + 2000);
      const rows = await prisma.$queryRawUnsafe<Array<PageSize>>(
        `SELECT NULL AS slug, NULL AS "sizeEu", sv."sizeRaw" AS "sizeUs", ${COLUMNS}, COALESCE(sv."manualLock", false) AS keep
           FROM "SupplierVariant" sv
          WHERE sv."gtin" = ANY($1::text[]) AND sv."supplierVariantId" LIKE 'stx_%'`,
        // Every way the same code is written, so that the index on the barcode is used.
        [...new Set(part.flatMap((c) => [c, ...[12, 13, 14].map((n) => c.padStart(n, "0"))]))]
      );
      for (const size of rows) {
        const sizes = (byBarcode.get(gtinKey(size.gtin)) ?? []).filter((id) => !sizesContradict(size.sizeUs, titleOf.get(id)));
        for (const id of sizes) {
          out.unbacked.delete(id);
          if (sizes.length === 1) out.links.set(id, size);
          if (!size.keep && (size.stock ?? 0) <= 0) out.soldOut.add(id);
        }
      }
    }
    console.log(
      `  [size links] ${pageOfSize.size} sizes never recorded: ${out.links.size} paired, ${out.soldOut.size} sold out, ${out.unbacked.size} StockX does not have, ${unknown} on pages without readable StockX sizes (left)`
    );
    return out;
  }

  /**
   * Express left on sizes no DB row backs anymore: StockX sold out (verify reads in-stock rows
   * only), product not linked, or a stale stamp. On 2026-12-12, 3 500 sizes showed Express with
   * no pre-verified StockX ask. Kept: own pairs, price locks, admin-only products, manual locks,
   * non-StockX rows, and any size whose DB row still has an expedited ask in stock.
   */
  async function sweepUnbackedExpress(byProductNodes: Map<string, SnapshotVariantNode[]>): Promise<void> {
    const candidates: string[] = [];
    for (const [productGid, nodes] of byProductNodes) {
      for (const node of nodes) {
        // The site and the cart only sell Express when express_available is "true".
        if (node.expressPrice?.value == null || !truthy(node.expressAvailable?.value)) continue;
        if (truthy(node.delivery48h?.value)) continue; // own pair: warehouse rules decide
        if (pairedVariantIds.has(node.id) || physicalVariantIds.has(node.id)) continue;
        if (truthy(node.priceLocked?.value) || isAdminOnlyShopifyVariant(node.id, productGid)) continue;
        candidates.push(node.id);
      }
    }
    // Only the candidates are looked up: the unrestricted join outruns the statement timeout.
    const allowed = new Set<string>();
    for (let i = 0; i < candidates.length; i += 5000) {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT DISTINCT cls."externalVariantId" AS id
           FROM "ChannelListingState" cls
           JOIN "SupplierVariant" sv ON sv."providerKey" = cls."providerKey"
          WHERE cls."channel" = 'SHOPIFY' AND cls."externalVariantId" = ANY($1::text[])
            AND ((sv."expressBuyPrice" IS NOT NULL AND sv.stock > 0)
                 OR sv."manualLock" IS TRUE
                 OR sv."supplierVariantId" NOT LIKE 'stx_%')`,
        candidates.slice(i, i + 5000)
      );
      for (const r of rows) allowed.add(r.id);
    }
    const drop = candidates.filter((id) => !allowed.has(id)).map((id) => ({ id }));
    // A broken allow-list must not wipe the catalogue's express options in one night.
    if (drop.length > EXPRESS_SWEEP_MAX) {
      console.error(`  [express sweep] ${drop.length} sizes > cap ${EXPRESS_SWEEP_MAX}: skipped, check the allow-list`);
      return;
    }
    console.log(`  [express sweep] ${drop.length} sizes show Express without a backing expedited ask`);
    if (!APPLY) return;
    for (let i = 0; i < drop.length; i += 25) {
      const slice = drop.slice(i, i + 25);
      bulkLines.metaDelete.push({
        metafields: slice.map((d) => ({ ownerId: d.id, namespace: "custom", key: "express_price" })),
      });
      bulkLines.metaSet.push({
        metafields: slice.map((d) => ({
          ownerId: d.id,
          namespace: "custom",
          key: "express_available",
          type: "boolean",
          value: "false",
        })),
      });
    }
    expressRemoved += drop.length;
  }

  if (APPLY && BULK_PUSH) {
    const totalLines = Object.values(bulkLines).reduce((a, l) => a + l.length, 0);
    console.log(
      `Bulk feed: ${totalLines} lines (price ${bulkLines.price.length}, metafields ${bulkLines.metaSet.length}, deletes ${bulkLines.metaDelete.length}, stock ${bulkLines.stock.length}) for ${pendingStamps.length} sizes`
    );
    const sending = new Map(readGaps(IN_FLIGHT_PATH));
    for (const p of pendingStamps) sending.set(p.stamp.supplierVariantId, startedAt);
    writeGaps(IN_FLIGHT_PATH, sending);
    // Four operations at once (Shopify allows five per shop); each waits for its own slot.
    const [price, metaSet, metaDelete, stock] = await Promise.all([
      runBulkOp("price", BULK_FEED_PRICE_MUTATION),
      runBulkOp("metaSet", BULK_FEED_META_SET_MUTATION),
      runBulkOp("metaDelete", BULK_FEED_META_DELETE_MUTATION),
      runBulkOp("stock", BULK_FEED_STOCK_MUTATION),
    ]);
    const outcome: Record<BulkOp, { ok: Set<number>; errors: Map<number, string> }> = { price, metaSet, metaDelete, stock };
    // Stamp a size only when every line it depends on was accepted; the rest is retried next pass.
    const accepted: PageStamp[] = [];
    let stampsRefused = 0;
    for (const p of pendingStamps) {
      if (p.refs.every((ref) => outcome[ref.op].ok.has(ref.index))) accepted.push({ ...p.stamp, productGid: p.productGid });
      else stampsRefused += 1;
    }
    for (let i = 0; i < accepted.length; i += STAMP_BATCH) await stampListingState(accepted.slice(i, i + STAMP_BATCH));
    // Without this the record still said 1, and a size back at StockX was never put on sale again before the night.
    const off = sweptLines.filter((l) => stock.ok.has(l.index)).map((l) => l.variantId);
    for (let i = 0; i < off.length; i += 5000) {
      await prisma.$executeRawUnsafe(
        `UPDATE "ChannelListingState" SET "metadataJson" = COALESCE("metadataJson", '{}'::jsonb) || '{"webStock":0}'::jsonb
          WHERE "channel" = 'SHOPIFY' AND "externalVariantId" = ANY($1::text[])`,
        off.slice(i, i + 5000)
      );
    }
    writeGaps(IN_FLIGHT_PATH, new Map());
    for (const [index, error] of price.errors) {
      const line = bulkLines.price[index] as { variants?: Array<{ id: string }> } | undefined;
      for (const variantId of goneVariants(line, error)) goneRecords.push({ supplierVariantId: null, variantId });
    }
    const refused = Object.values(outcome).reduce((a, o) => a + o.errors.size, 0);
    productErrors += refused;
    console.log(
      `Bulk feed result: price ${bulkPushed.price}, metafields ${bulkPushed.metaSet}, deletes ${bulkPushed.metaDelete}, stock ${bulkPushed.stock} lines accepted | ${refused} refused | sizes stamped ${pendingStamps.length - stampsRefused}, not stamped ${stampsRefused}`
    );
  }

  if (APPLY) {
    // The full check has looked at every page: its answer replaces the former one.
    const next = VERIFY_BULK && SHARDS === 1 ? new Map<string, number>() : gaps;
    for (const id of gapsFound) next.set(id, startedAt);
    writeGaps(PAGE_GAPS_PATH, next);
    if (goneRecords.length > 0) {
      // Left alone, the record sent the same deleted size at every pass and Shopify refused the prices of its whole page.
      const cleared = await prisma.$executeRawUnsafe(
        `UPDATE "ChannelListingState" c
            SET "externalVariantId" = NULL, "externalInventoryItemId" = NULL, "lastPushedPrice" = NULL,
                "metadataJson" = COALESCE(c."metadataJson", '{}'::jsonb) - 'webStock', "lastError" = 'size no longer on its page', "updatedAt" = now()
           FROM unnest($1::text[], $2::text[]) AS g(sv, vid)
          WHERE c."channel" = 'SHOPIFY' AND c."externalVariantId" = g.vid AND (g.sv IS NULL OR c."supplierVariantId" = g.sv)`,
        goneRecords.map((g) => g.supplierVariantId),
        goneRecords.map((g) => g.variantId)
      );
      console.log(`  [size links] ${cleared} records pointed to a size their page no longer has: cleared`);
    }
  }

  console.log(
    `\nRESUME shard ${SHARD}/${SHARDS}: products=${productsDone} pushedVariants=${variantsPushed} matchedBySize=${variantsMatchedBySize} unchanged=${variantsUnchanged} locked=${variantsLocked} adminOnly=${variantsAdminOnly} expressRemoved=${expressRemoved} stockWrites=${stockWrites} ceiling=${variantsCeiling} noMatch=${variantsNoMatch} productErrors=${productErrors}${
      VERIFY_BULK ? ` missingInSnapshot=${productsMissingInSnapshot} verifiedStampSkipped=${verifiedStampSkipped}` : ""
    }${NO_READ ? ` fromStamp=${productsFromStamp} reads=${readsUsed}/${MAX_READS} deferred=${productsDeferredNoRead} partly=${productsPartly}` : ""} mode=${MODE} bulk=${BULK_PUSH} durationSec=${Math.round((Date.now() - startedAt) / 1000)}`
  );
  console.log(formatShopifyApiMetricsLine(`SHOPIFY_API][${MODE}`));
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    console.error(err);
    await prisma.$disconnect();
    process.exit(1);
  });
