-- A piece of work waiting for the customer-service person (a returned pair scanned: decide the refund).
CREATE TABLE IF NOT EXISTS "SavTask" (
  "id"        TEXT NOT NULL,
  "kind"      TEXT NOT NULL,
  "orderName" TEXT NOT NULL,
  "channel"   TEXT,
  "orderRef"  TEXT,
  "unitId"    TEXT,
  "lineId"    TEXT,
  "title"     TEXT NOT NULL,
  "details"   JSONB,
  "status"    TEXT NOT NULL DEFAULT 'OPEN',
  "decision"  TEXT,
  "decidedBy" TEXT,
  "decidedAt" TIMESTAMP(3),
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SavTask_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "SavTask_status_createdAt_idx" ON "SavTask"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "SavTask_orderName_idx" ON "SavTask"("orderName");
CREATE INDEX IF NOT EXISTS "SavTask_unitId_idx" ON "SavTask"("unitId");
