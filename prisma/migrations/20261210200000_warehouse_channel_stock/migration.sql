-- Warehouse stock as a sales channel may show it, per barcode (lib/warehouseChannelStock).
-- ADDITIVE ONLY: two new tables, nothing else touched. Idempotent: safe to run twice.
-- Nothing reads or writes them until WAREHOUSE_GALAXUS_MIRROR is set (shadow | live).
CREATE TABLE IF NOT EXISTS "WarehouseChannelStock" (
  "gtinKey"     TEXT NOT NULL,
  "gtin"        TEXT NOT NULL,
  "name"        TEXT NOT NULL DEFAULT '',
  "sizeLabel"   TEXT,
  "onHand"      INTEGER NOT NULL DEFAULT 0,
  "held"        INTEGER NOT NULL DEFAULT 0,
  "qty"         INTEGER NOT NULL DEFAULT 0,
  "ownQty"      INTEGER NOT NULL DEFAULT 0,
  "partnerQty"  INTEGER NOT NULL DEFAULT 0,
  "priceChf"    DECIMAL(10,2),
  "priceSource" TEXT NOT NULL DEFAULT 'CATALOG',
  "pendingPush" TEXT,
  "changedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WarehouseChannelStock_pkey" PRIMARY KEY ("gtinKey"),
  CONSTRAINT "WarehouseChannelStock_counts_check" CHECK ("onHand" >= 0 AND "held" >= 0 AND "qty" >= 0 AND "qty" <= "onHand"),
  CONSTRAINT "WarehouseChannelStock_pendingPush_check" CHECK ("pendingPush" IS NULL OR "pendingPush" IN ('STOCK', 'OFFER'))
);

CREATE INDEX IF NOT EXISTS "WarehouseChannelStock_qty_idx" ON "WarehouseChannelStock"("qty");
CREATE INDEX IF NOT EXISTS "WarehouseChannelStock_pendingPush_idx" ON "WarehouseChannelStock"("pendingPush") WHERE "pendingPush" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "WarehouseChannelStockMeta" (
  "id"        TEXT NOT NULL DEFAULT 'default',
  "lastRunAt" TIMESTAMP(3),
  "lastOkAt"  TIMESTAMP(3),
  "lastError" TEXT,
  "report"    JSONB,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WarehouseChannelStockMeta_pkey" PRIMARY KEY ("id")
);

-- RLS on, no policy: only the application reads and writes these tables.
ALTER TABLE "WarehouseChannelStock" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WarehouseChannelStockMeta" ENABLE ROW LEVEL SECURITY;
