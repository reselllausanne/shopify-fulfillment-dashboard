-- Lot 2 (sales link): order lines the channels serve from the warehouse stock.
-- ADDITIVE ONLY: one new table "WarehouseSaleLine". No existing table is altered. Idempotent: safe to run twice.
-- The warehouse learns about a line from the channel side (lib/warehouseOrders), keeps what it was told
-- (opaque channel / order / line references) and remembers whether the pair that left has been named.
CREATE TABLE IF NOT EXISTS "WarehouseSaleLine" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "orderRef" TEXT NOT NULL,
    "orderKey" TEXT,
    "lineRef" TEXT NOT NULL,
    "gtin" TEXT,
    "productName" TEXT NOT NULL,
    "sizeLabel" TEXT,
    "customerName" TEXT,
    "express" BOOLEAN,
    "orderDate" TIMESTAMP(3),
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "openQuantity" INTEGER NOT NULL DEFAULT 1,
    "state" TEXT NOT NULL DEFAULT 'OPEN',
    "stateNote" TEXT,
    "dismissedAt" TIMESTAMP(3),
    "dismissReason" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WarehouseSaleLine_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WarehouseSaleLine_state_check" CHECK ("state" IN ('OPEN','SHIPPED','CANCELLED','CLOSED')),
    CONSTRAINT "WarehouseSaleLine_quantity_check" CHECK ("quantity" >= 1 AND "openQuantity" >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "WarehouseSaleLine_channel_lineRef_key" ON "WarehouseSaleLine"("channel", "lineRef");
CREATE INDEX IF NOT EXISTS "WarehouseSaleLine_state_lastSeenAt_idx" ON "WarehouseSaleLine"("state", "lastSeenAt");
CREATE INDEX IF NOT EXISTS "WarehouseSaleAllocation_channel_lineRef_idx" ON "WarehouseSaleAllocation"("channel", "lineRef");

-- Same exposure rule as every Warehouse* table: RLS on, no policy (the application owns the table).
ALTER TABLE "WarehouseSaleLine" ENABLE ROW LEVEL SECURITY;
