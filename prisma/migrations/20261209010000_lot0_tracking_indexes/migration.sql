-- Lot 0: a scanned parcel number is looked up by equality on these columns from the shipping screens.
-- ADDITIVE ONLY: indexes, no data change. Idempotent: safe to run twice.
-- Not CONCURRENTLY: Prisma runs a migration inside a transaction, where CONCURRENTLY is refused (seen on the
-- local stock database on 2026-12-10). These tables hold a few thousand rows: the build takes well under a second.
CREATE INDEX IF NOT EXISTS "OrderMatch_stockxAwb_idx" ON "OrderMatch"("stockxAwb");
CREATE INDEX IF NOT EXISTS "GalaxusStockxMatch_stockxAwb_idx" ON "GalaxusStockxMatch"("stockxAwb");
CREATE INDEX IF NOT EXISTS "DecathlonStockxMatch_stockxAwb_idx" ON "DecathlonStockxMatch"("stockxAwb");
CREATE INDEX IF NOT EXISTS "Shipment_trackingNumber_idx" ON "Shipment"("trackingNumber");
CREATE INDEX IF NOT EXISTS "DecathlonShipment_trackingNumber_idx" ON "DecathlonShipment"("trackingNumber");
