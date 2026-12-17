-- Box label: N identical pieces received under one QR (BOX-<site>-<8 hex>). Additive only.
CREATE TABLE IF NOT EXISTS "WarehouseCase" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "originBatchId" TEXT,
    "initialQty" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WarehouseCase_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WarehouseCase_qty_check" CHECK ("initialQty" BETWEEN 2 AND 200)
);
CREATE UNIQUE INDEX IF NOT EXISTS "WarehouseCase_code_key" ON "WarehouseCase"("code");
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "WarehouseSite"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "WarehouseItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_originBatchId_fkey" FOREIGN KEY ("originBatchId") REFERENCES "WarehouseBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "WarehouseUnit" ADD COLUMN IF NOT EXISTS "caseId" TEXT;
ALTER TABLE "WarehouseUnit" ADD CONSTRAINT "WarehouseUnit_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "WarehouseCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "WarehouseUnit_caseId_presence_currentLocationId_idx" ON "WarehouseUnit"("caseId", "presence", "currentLocationId");
