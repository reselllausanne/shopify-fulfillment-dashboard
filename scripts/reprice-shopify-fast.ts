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
 * Dry-run by default.
 *   npx tsx scripts/reprice-shopify-fast.ts --limit=200
 *   npx tsx scripts/reprice-shopify-fast.ts --apply
 *   npx tsx scripts/reprice-shopify-fast.ts --apply --verify-bulk
 */
import "dotenv/config";

import { prisma } from "@/app/lib/prisma";
import { formatShopifyApiMetricsLine, shopifyGraphQL } from "@/lib/shopifyAdmin";
import {
  exportVariantSnapshot,
  groupSnapshotByProduct,
  type SnapshotVariantNode,
} from "@/shopify/bulk/variantSnapshot";
import { computeStxSellPrices, pickShopifyVariantBySize } from "@/shopify/stx/syncShopifyStxPrices";
import { lotCountFromHandle, sameLotSize } from "@/shopify/stx/lotHandle";
import { isAdminOnlyShopifyVariant } from "@/shopify/protection/adminOnlyProducts";
import { cleanGtin } from "@/shopify/restock/gtinNormalize";
import { PHYSICAL_LOCATIONS } from "@/shopify/inventory/locationConfig";
import { readLastPushedExpress, sameShopifyPush, shopifyPushMetadata } from "@/shopify/stx/lastPushed";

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
const MAX_PRICE = num("max-price", 5000);
const PROGRESS_EVERY = Math.max(1, Math.floor(num("progress-every", 200)));
/** Parallel Shopify product pipelines (shared rate limiter). Default 1. */
const CONCURRENCY = Math.max(1, Math.min(24, Math.floor(num("concurrency", 1))));
/**
 * Only sizes whose DB row changed after the last Shopify write AND whose formula
 * price differs from that write. Newest changes first, capped by --max-products.
 */
const ONLY_DRIFTED = process.argv.includes("--only-drifted");
const MAX_PRODUCTS = Math.max(1, Math.floor(num("max-products", 1_000_000)));
const DRIFT_WINDOW_HOURS = Math.max(1, num("drift-window-hours", 12));
const VERIFY_BULK = process.argv.includes("--verify-bulk");
const FULL_READ = process.argv.includes("--full-read");
const MODE = VERIFY_BULK ? "verify-bulk" : FULL_READ ? "full-read" : ONLY_DRIFTED ? "drift" : "db-diff";

const VARIANTS_QUERY = /* GraphQL */ `
query FastRepriceProduct($id: ID!, $first: Int!) {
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
      }
    }
  }
}`;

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
};

function toProductGid(id: string): string {
  return id.startsWith("gid://") ? id : `gid://shopify/Product/${id}`;
}

type StampRow = {
  providerKey: string;
  supplierVariantId: string;
  gtin: string;
  variantId: string;
  price: number;
  expressPrice: number | null;
};

/** One statement per product: row-by-row upserts made a full pass take days. */
async function stampListingState(rows: StampRow[], productGid: string): Promise<void> {
  if (rows.length === 0) return;
  const unique = Array.from(new Map(rows.map((r) => [r.providerKey, r])).values());
  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ChannelListingState" AS c
         ("id", "channel", "providerKey", "supplierVariantId", "gtin", "externalVariantId",
          "externalProductId", "lastPushedPrice", "metadataJson", "lastSyncedAt", "lastError",
          "createdAt", "updatedAt")
       SELECT gen_random_uuid()::text, 'SHOPIFY', v.pk, v.sv, v.gtin, v.vid, $6::text, v.price,
              jsonb_build_object('expressPrice', v.express), now(), NULL, now(), now()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::numeric[], $7::numeric[])
            AS v(pk, sv, gtin, vid, price, express)
       ON CONFLICT ("channel", "providerKey") DO UPDATE SET
         "supplierVariantId" = EXCLUDED."supplierVariantId",
         "gtin" = EXCLUDED."gtin",
         "externalVariantId" = EXCLUDED."externalVariantId",
         "externalProductId" = EXCLUDED."externalProductId",
         "lastPushedPrice" = EXCLUDED."lastPushedPrice",
         "metadataJson" = EXCLUDED."metadataJson",
         "lastSyncedAt" = EXCLUDED."lastSyncedAt",
         "lastError" = NULL,
         "updatedAt" = EXCLUDED."updatedAt"`,
      unique.map((r) => r.providerKey),
      unique.map((r) => r.supplierVariantId),
      unique.map((r) => r.gtin),
      unique.map((r) => r.variantId),
      unique.map((r) => r.price),
      productGid,
      unique.map((r) => r.expressPrice)
    );
  } catch (err) {
    // best-effort bookkeeping: the next pass re-reads these rows
    console.error(`  stamp failed ${productGid}:`, err instanceof Error ? err.message.slice(-200) : err);
  }
}

function isPriceDrifted(r: Row): boolean {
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

  const shardClause =
    SHARDS > 1
      ? `AND (abs(hashtextextended(sss."shopifyProductId", 0)) % ${SHARDS}) = ${SHARD}`
      : "";
  const skipFreshClause = SKIP_FRESH_HOURS && !VERIFY_BULK
    ? `AND (cls."lastSyncedAt" IS NULL OR cls."lastSyncedAt" < NOW() - INTERVAL '${Math.round(SKIP_FRESH_HOURS)} hours')`
    : "";
  const onlyUnpricedClause = ONLY_UNPRICED ? `AND cls."lastPushedPrice" IS NULL` : "";
  // Drift: pick recently changed sizes on the SupplierVariant.updatedAt index first, then
  // join only those ids. Filtering inside the catalogue join scans every size and times out
  // when the DB is IO-bound. Older drift is covered by the full shard passes.
  const driftIds = ONLY_DRIFTED
    ? (
        await prisma.$queryRawUnsafe<Array<{ id: string }>>(`
          SELECT "supplierVariantId" AS id FROM "SupplierVariant"
          WHERE "updatedAt" > NOW() - INTERVAL '${Math.round(DRIFT_WINDOW_HOURS)} hours'
            AND stock > 0
            AND "supplierVariantId" LIKE 'stx_%'
            AND "manualLock" IS DISTINCT FROM TRUE`)
      ).map((r) => r.id)
    : [];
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
           cls."metadataJson" AS "lastPushedMeta"
    FROM "SupplierVariant" sv
    JOIN "KickDBVariant" kv
      ON kv."gtin" = sv."gtin" OR kv."ean" = sv."gtin"
    JOIN "KickDBProduct" p ON p."id" = kv."productId"
    JOIN "ShopifySyncState" sss
      ON sss."kickdbProductId" = p."kickdbProductId"
    LEFT JOIN "ChannelListingState" cls
      ON cls."channel" = 'SHOPIFY' AND cls."providerKey" = sv."providerKey"
    WHERE sv.stock > 0
      AND sv."manualLock" IS DISTINCT FROM TRUE
      AND sv."supplierVariantId" LIKE 'stx_%'
      AND sv."gtin" IS NOT NULL
      AND COALESCE(sv."standardBuyPrice", sv.price) > 0
      AND sss."syncStatus" = 'synced'
      AND sss."shopifyProductId" IS NOT NULL
      ${ONLY_CLS_STOCK ? `AND cls."lastPushedStock" > 0` : ""}
      ${shardClause}
      ${skipFreshClause}
      ${onlyUnpricedClause}
      ${onlyDriftedClause}
    ORDER BY ${orderBy}
    LIMIT ${baseLimit}
  `, ...driftParams);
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
           cls."metadataJson" AS "lastPushedMeta"
    FROM "SupplierVariant" sv
    INNER JOIN "VariantMapping" m ON m."supplierVariantId" = sv."supplierVariantId"
    INNER JOIN "KickDBVariant" kv ON kv."id" = m."kickdbVariantId"
    INNER JOIN "KickDBProduct" p ON p."id" = kv."productId"
    INNER JOIN "ShopifySyncState" sss ON sss."kickdbProductId" = p."kickdbProductId"
    LEFT JOIN "ChannelListingState" cls
      ON cls."channel" = 'SHOPIFY' AND cls."supplierVariantId" = sv."supplierVariantId"
    WHERE sv.stock > 0
      AND sv."manualLock" IS DISTINCT FROM TRUE
      AND sv."supplierVariantId" LIKE 'stx_%'
      AND sv."gtin" IS NULL
      AND COALESCE(sv."standardBuyPrice", sv.price) > 0
      AND sss."syncStatus" = 'synced'
      AND sss."shopifyProductId" IS NOT NULL
      ${ONLY_CLS_STOCK ? `AND cls."lastPushedStock" > 0` : ""}
      ${shardClause}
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
    LIMIT ${baseLimit}
  `, ...driftParams);
    },
    txOptions
  );

  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const r of [...gtinRows, ...noGtinRows]) {
    if (seen.has(r.supplierVariantId)) continue;
    seen.add(r.supplierVariantId);
    rows.push(r);
    if (rows.length >= baseLimit) break;
  }

  // Sizes whose formula price equals our last push are skipped without a Shopify
  // read; external overwrites of those are caught by the --verify-bulk pass.
  const dbDiff = MODE === "db-diff" || MODE === "drift";
  const loaded = dbDiff ? rows.filter(isPriceDrifted) : rows;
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
    `Rows: ${rows.length}${dbDiff ? ` | drifted: ${loaded.length} (never pushed: ${neverPushed})` : ""} | products: ${byProduct.size}`
  );
  if (byProduct.size === 0) {
    console.log(formatShopifyApiMetricsLine(`SHOPIFY_API][${MODE}`));
    return;
  }

  let snapshotNodes: Map<string, SnapshotVariantNode[]> | null = null;
  if (VERIFY_BULK) {
    const t0 = Date.now();
    const snapshot = await exportVariantSnapshot({ metafieldKeys: ["price_locked", "us_size", "express_price"] });
    snapshotNodes = groupSnapshotByProduct(snapshot);
    console.log(
      `Bulk snapshot: variants=${snapshot.size} products=${snapshotNodes.size} in ${Math.round((Date.now() - t0) / 1000)}s`
    );
    snapshot.clear();
  }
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
  let productErrors = 0;

  // Sizes without an express ask first: a wrong express option costs the most.
  const withoutExpress = (b: { rows: Row[] }) => b.rows.filter((r) => r.expressBuyPrice == null).length;
  const productEntries = Array.from(byProduct.entries()).sort(
    (a, b) => withoutExpress(b[1]) - withoutExpress(a[1])
  );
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
  let nextIdx = 0;

  async function processOne(rawProductId: string, bucket: { byBarcode: Map<string, Row>; rows: Row[] }) {
    const productGid = toProductGid(rawProductId);
    let productData: {
      product: {
        id: string;
        handle?: string | null;
        variants: {
          pageInfo: { hasNextPage: boolean };
          nodes: Array<{
            id: string;
            title: string | null;
            barcode: string | null;
            price: string | null;
            priceLocked: { value: string | null } | null;
            usSize: { value: string | null } | null;
            expressPrice: { value: string | null } | null;
          }>;
        };
      } | null;
    };
    if (snapshotNodes) {
      const fromSnapshot = snapshotNodes.get(productGid);
      if (!fromSnapshot) {
        productsMissingInSnapshot += 1;
        return;
      }
      productData = { product: { id: productGid, variants: { pageInfo: { hasNextPage: false }, nodes: fromSnapshot } } };
    } else {
      try {
        // Shopify throttles on *requested* cost (scales with `first`); most
        // products have < 40 sizes, so ask small and refetch only when truncated.
        let res = await shopifyGraphQL<typeof productData>(VARIANTS_QUERY, {
          id: productGid,
          first: 80,
        });
        if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
        if (res.data?.product?.variants?.pageInfo?.hasNextPage) {
          res = await shopifyGraphQL<typeof productData>(VARIANTS_QUERY, {
            id: productGid,
            first: 250,
          });
          if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
        }
        productData = res.data;
      } catch (err) {
        productErrors += 1;
        console.error(`  product ${productGid} query failed:`, err instanceof Error ? err.message : err);
        return;
      }
    }

    const nodes = productData?.product?.variants?.nodes ?? [];

    // Several KickDB slugs (single, 2x-lot, 4x-lot…) can share one Shopify product.
    // Only price rows whose slug has the same lot size as the Shopify product handle,
    // else the single's price lands on the lot (order #7821: 207 instead of 583).
    const lotSizes = new Set(bucket.rows.map((r) => lotCountFromHandle(r.productHandle)));
    if (lotSizes.size > 1 || bucket.rows.some((r) => lotCountFromHandle(r.productHandle) > 1)) {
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
    const matchedSv = new Set<string>();
    const claimedVariantIds = new Set<string>();

    // Pass 1: barcode match (preferred when present and unique).
    const pairings: Array<{ row: Row; node: (typeof nodes)[number]; via: "barcode" | "size" }> = [];
    for (const node of nodes) {
      const barcode = gtinKey(node.barcode);
      if (!barcode) continue;
      const row = bucket.byBarcode.get(barcode);
      if (!row) continue;
      if (matchedSv.has(row.supplierVariantId)) continue;
      matchedSv.add(row.supplierVariantId);
      claimedVariantIds.add(node.id);
      pairings.push({ row, node, via: "barcode" });
    }

    // Pass 2: size EU/US fallback for leftover DB rows (empty/wrong Shopify barcode).
    const unmatchedRows = bucket.rows.filter((r) => !matchedSv.has(r.supplierVariantId));
    const freeNodes = nodes.filter((n) => !claimedVariantIds.has(n.id));
    for (const row of unmatchedRows) {
      const sizeEu = row.sizeEu ?? row.sizeRaw;
      const hit = pickShopifyVariantBySize(freeNodes, sizeEu, row.sizeUs);
      if (!hit) continue;
      matchedSv.add(row.supplierVariantId);
      claimedVariantIds.add(hit.id);
      // Remove claimed node from free pool for subsequent size matches.
      const idx = freeNodes.findIndex((n) => n.id === hit.id);
      if (idx >= 0) freeNodes.splice(idx, 1);
      pairings.push({ row, node: hit, via: "size" });
      variantsMatchedBySize += 1; // single-threaded interleaving OK for +=
    }

    for (const { row, node, via } of pairings) {
      if (truthy(node.priceLocked?.value)) {
        variantsLocked += 1;
        continue;
      }
      if (isAdminOnlyShopifyVariant(node.id, productGid)) {
        variantsAdminOnly += 1;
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
        variantsCeiling += 1;
        continue;
      }
      // Compare against the live Shopify price, not our last push: another writer
      // (legacy SSE consumer) may have overwritten it since.
      const livePrice = node.price != null ? Number(node.price) : null;
      const liveExpress = liveExpressAmount(node.expressPrice?.value);
      const removeExpress =
        expressSell == null && node.expressPrice?.value != null && !physicalVariantIds.has(node.id);
      const expressCurrent =
        expressSell == null
          ? !removeExpress
          : liveExpress != null && Math.abs(liveExpress - expressSell) < 0.005;
      if (
        livePrice != null &&
        Number.isFinite(livePrice) &&
        Math.abs(livePrice - normalSell) < 0.005 &&
        expressCurrent
      ) {
        variantsUnchanged += 1;
        // Bulk verify walks the whole catalogue: only rewrite rows whose DB view is stale.
        const dbAlreadyCurrent = sameShopifyPush(
          { price: row.lastPushedPrice, express: readLastPushedExpress(row.lastPushedMeta) },
          { normalSell, expressSell }
        );
        if (VERIFY_BULK && dbAlreadyCurrent) {
          verifiedStampSkipped += 1;
        } else if (row.providerKey) {
          verified.push({
            providerKey: row.providerKey,
            supplierVariantId: row.supplierVariantId,
            gtin: String(row.gtin ?? ""),
            variantId: node.id,
            price: normalSell,
            expressPrice: expressSell,
          });
        }
        continue;
      }

      bulkVariants.push({ id: node.id, price: normalSell.toFixed(2) });
      if (expressSell != null) {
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
      if (row.providerKey) {
        stamped.push({
          providerKey: row.providerKey,
          supplierVariantId: row.supplierVariantId,
          gtin: String(row.gtin ?? ""),
          variantId: node.id,
          price: normalSell,
          expressPrice: expressSell,
        });
      }
      void via; // counted above for size; barcode is default
    }

    for (const r of bucket.rows) if (!matchedSv.has(r.supplierVariantId)) variantsNoMatch += 1;

    if (APPLY) await stampListingState(verified, productGid);

    if (bulkVariants.length === 0) {
      productsDone += 1;
      return;
    }

    if (!APPLY) {
      expressRemoved += expressDeletes.length;
      variantsPushed += bulkVariants.length;
      productsDone += 1;
      if (productsDone % PROGRESS_EVERY === 0) {
        console.log(
          `  [dry] ${productsDone} products, would push ${variantsPushed} variants (size-fallback ${variantsMatchedBySize})`
        );
      }
      return;
    }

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
    } catch (err) {
      productErrors += 1;
      console.error(`  product ${productGid} express write failed:`, err instanceof Error ? err.message : err);
      return;
    }

    await stampListingState(stamped, productGid);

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

  console.log(
    `\nRESUME shard ${SHARD}/${SHARDS}: products=${productsDone} pushedVariants=${variantsPushed} matchedBySize=${variantsMatchedBySize} unchanged=${variantsUnchanged} locked=${variantsLocked} adminOnly=${variantsAdminOnly} expressRemoved=${expressRemoved} ceiling=${variantsCeiling} noMatch=${variantsNoMatch} productErrors=${productErrors}${
      VERIFY_BULK ? ` missingInSnapshot=${productsMissingInSnapshot} verifiedStampSkipped=${verifiedStampSkipped}` : ""
    } mode=${MODE} durationSec=${Math.round((Date.now() - startedAt) / 1000)}`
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
