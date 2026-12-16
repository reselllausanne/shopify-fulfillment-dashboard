-- Outbound parcels followed at Swiss Post until delivered or returned (lib/outboundTracking).
CREATE TABLE IF NOT EXISTS "outbound_parcel_tracking" (
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "trackingNumber" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "orderName" TEXT NOT NULL,
  "orderRef" TEXT NOT NULL,
  "portalRef" TEXT,
  "shippedAt" TIMESTAMP(3) NOT NULL,
  "status" TEXT,
  "statusTitle" TEXT,
  "lastEventAt" TIMESTAMP(3),
  "checkedAt" TIMESTAMP(3),
  "checks" INTEGER NOT NULL DEFAULT 0,
  "stoppedAt" TIMESTAMP(3),
  "stopReason" TEXT,
  "returnedAt" TIMESTAMP(3),
  "returnFileId" TEXT,
  "savTaskId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "outbound_parcel_tracking_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "outbound_parcel_tracking_key_key" ON "outbound_parcel_tracking"("key");
CREATE INDEX IF NOT EXISTS "outbound_parcel_tracking_stoppedAt_shippedAt_idx" ON "outbound_parcel_tracking"("stoppedAt", "shippedAt");
CREATE INDEX IF NOT EXISTS "outbound_parcel_tracking_status_idx" ON "outbound_parcel_tracking"("status");
