-- SAV: a question the customer-service person asks the owner about one order ("may I cancel this bought
-- pair?"), and the owner's answer. ADDITIVE ONLY: one new table "SavRequest". Idempotent: safe to run twice.
CREATE TABLE IF NOT EXISTS "SavRequest" (
    "id" TEXT NOT NULL,
    "orderName" TEXT NOT NULL,
    "lineId" TEXT,
    "action" TEXT,
    "text" TEXT NOT NULL,
    "urgent" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "answer" TEXT,
    "askedBy" TEXT NOT NULL,
    "answeredBy" TEXT,
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SavRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SavRequest_status_check" CHECK ("status" IN ('OPEN','APPROVED','REFUSED','WITHDRAWN'))
);

CREATE INDEX IF NOT EXISTS "SavRequest_status_createdAt_idx" ON "SavRequest"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "SavRequest_orderName_idx" ON "SavRequest"("orderName");

-- RLS on, no policy: only the application reads and writes this table.
ALTER TABLE "SavRequest" ENABLE ROW LEVEL SECURITY;
