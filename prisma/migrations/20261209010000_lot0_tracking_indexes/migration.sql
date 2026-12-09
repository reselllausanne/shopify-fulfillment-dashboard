-- Lot 0: a scanned parcel number is looked up by equality on these columns from the shipping screens.
-- ADDITIVE ONLY: indexes, no data change. CONCURRENTLY: no write lock on the tables while they build.
-- Idempotent: safe to run twice.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "OrderMatch_stockxAwb_idx" ON "OrderMatch"("stockxAwb");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "GalaxusStockxMatch_stockxAwb_idx" ON "GalaxusStockxMatch"("stockxAwb");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "DecathlonStockxMatch_stockxAwb_idx" ON "DecathlonStockxMatch"("stockxAwb");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Shipment_trackingNumber_idx" ON "Shipment"("trackingNumber");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "DecathlonShipment_trackingNumber_idx" ON "DecathlonShipment"("trackingNumber");
