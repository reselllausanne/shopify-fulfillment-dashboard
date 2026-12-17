-- Departure scan: when a parcel went into the carrier's bag, by whom, and when the carrier first scanned it.
ALTER TABLE "outbound_parcel_tracking"
  ADD COLUMN IF NOT EXISTS "handedOverAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "handedOverBy" TEXT,
  ADD COLUMN IF NOT EXISTS "handedOverStation" TEXT,
  ADD COLUMN IF NOT EXISTS "firstCarrierScanAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "notPostedTaskId" TEXT;

CREATE INDEX IF NOT EXISTS "outbound_parcel_tracking_handedOverAt_idx" ON "outbound_parcel_tracking"("handedOverAt");
