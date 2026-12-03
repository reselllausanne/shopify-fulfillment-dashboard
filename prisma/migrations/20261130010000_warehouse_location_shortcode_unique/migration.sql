-- Two live locations of one site must never share the short code a human reads and types (A-01-01-1).
-- Retired locations keep their short code (history) and are excluded so a retired address does not block anything.
CREATE UNIQUE INDEX "WarehouseLocation_siteId_shortCode_live_key" ON "WarehouseLocation" ("siteId", "shortCode") WHERE "status" <> 'RETIRED';
