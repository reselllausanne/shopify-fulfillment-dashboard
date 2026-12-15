-- Order and parcel lookups that filter on a column with no index, so every call reads the whole table.
-- ADDITIVE ONLY: four plain btree indexes, no data change, nothing dropped or altered. Idempotent: safe to run twice.
-- Not CONCURRENTLY: Prisma runs a migration inside a transaction, where CONCURRENTLY is refused. These tables are
-- small (thousands of rows, see 20261209010000_lot0_tracking_indexes): each build takes well under a second, and
-- writes to the table wait for it meanwhile (reads do not). To avoid even that, create them first by hand over a
-- direct connection (port 5432) with CREATE INDEX CONCURRENTLY IF NOT EXISTS ...; these statements are then no-ops.

-- OrderMatch = one row per Shopify order line, linked to its supply (StockX buy, own stock).
-- Exact, case-sensitive order-name lookups (Prisma `equals` / `in`, no `mode: "insensitive"`):
--   WHERE "shopifyOrderName" IN (...) AND "shopifyCustomerEmail" IS NOT NULL ORDER BY "shopifyCreatedAt" DESC LIMIT 1
--     lib/sav/gorgiasLinks.ts (Gorgias ticket link of each open SAV task, on every SAV tasks / today load)
--   WHERE "shopifyOrderId" IN (...) OR "shopifyOrderName" IN (...)
--     lib/sav/orderFile.ts (SAV order file), buyer queues (lib/stockxAutoCheckout/*, lib/stockxBuyer/shopifyQueue.ts),
--     shopify/returns/applyReturnToOrderMatch.ts, app/api/orders/unmatched
-- "shopifyOrderId" is already indexed: with both sides indexed, the OR becomes a BitmapOr instead of a table scan.
CREATE INDEX IF NOT EXISTS "OrderMatch_shopifyOrderName_idx" ON "public"."OrderMatch"("shopifyOrderName");

-- Date windows and ordering on the Shopify order date:
--   WHERE "shopifyCreatedAt" >= $1 AND "shopifyCreatedAt" <= $2
--     app/api/tv/feed/route.ts, app/lib/tvMonthTotals.ts (TV screen), metrics and cash-flow routes
--   WHERE "shopifyCreatedAt" >= $1 OR "stockxPurchaseDate" >= $1   (stockxPurchaseDate already indexed)
--     lib/ops/opsTasks.ts (ops tasks)
--   WHERE ... AND "shopifyCreatedAt" >= now() - 2 months ORDER BY "shopifyCreatedAt" DESC LIMIT n
--     lib/scanInStockQueue.ts, app/api/scan-awb/* (scan queue, typeahead, GTIN fallback)
-- The existing OrderMatch_shopifySku_shopifySizeEU_shopifyCreatedAt_idx leads with "shopifySku": it cannot serve these.
CREATE INDEX IF NOT EXISTS "OrderMatch_shopifyCreatedAt_idx" ON "public"."OrderMatch"("shopifyCreatedAt");

-- Shipment = one row per Galaxus parcel (direct or warehouse delivery); DecathlonShipment = one row per Decathlon parcel.
--   WHERE "trackingNumber" IS NOT NULL AND "shippedAt" >= $1 ORDER BY "shippedAt" DESC LIMIT 2000
--     lost-parcel watch, twice a day (lib/lostParcel/parcels.ts, PR #644)
--   also galaxus/warehouse/delrRetry.ts (ORDER BY "shippedAt") and galaxus/partners/decathlonShippedMetrics.ts
CREATE INDEX IF NOT EXISTS "Shipment_shippedAt_idx" ON "public"."Shipment"("shippedAt");
CREATE INDEX IF NOT EXISTS "DecathlonShipment_shippedAt_idx" ON "public"."DecathlonShipment"("shippedAt");
