-- SAV: journal of what was done on an order from the SAV order file (cancellation, refund, address change),
-- and the amount an owner agreement covers. ADDITIVE ONLY: one new table "SavAction", one new nullable column
-- on "SavRequest" (created by the previous migration, no data yet). Idempotent: safe to run twice.
CREATE TABLE IF NOT EXISTS "SavAction" (
    "id" TEXT NOT NULL,
    "opKey" TEXT NOT NULL,
    "orderName" TEXT NOT NULL,
    "shopifyOrderId" TEXT NOT NULL,
    "lineId" TEXT,
    "action" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "amount" DECIMAL(12,2),
    "currency" TEXT,
    "note" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "result" JSONB,
    "error" TEXT,
    "by" TEXT NOT NULL,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SavAction_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SavAction_status_check" CHECK ("status" IN ('PENDING','DONE','FAILED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "SavAction_opKey_key" ON "SavAction"("opKey");
CREATE INDEX IF NOT EXISTS "SavAction_orderName_idx" ON "SavAction"("orderName");
-- One action of a kind at a time on the same order line: two people cannot refund the same thing together.
CREATE UNIQUE INDEX IF NOT EXISTS "SavAction_one_pending_idx" ON "SavAction"("shopifyOrderId", "action", COALESCE("lineId", '')) WHERE "status" = 'PENDING';

ALTER TABLE "SavRequest" ADD COLUMN IF NOT EXISTS "amount" DECIMAL(12,2);

-- RLS on, no policy: only the application reads and writes this table.
ALTER TABLE "SavAction" ENABLE ROW LEVEL SECURITY;
