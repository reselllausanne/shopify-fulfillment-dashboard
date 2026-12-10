-- A depositor announces a shipment (what he sends, how). The warehouse opens a reception from it.
CREATE TABLE "WarehouseInboundShipment" (
  "id" TEXT NOT NULL,
  "partnerId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "carrier" TEXT,
  "trackingNumber" TEXT,
  "shipDate" DATE,
  "note" TEXT,
  "status" TEXT NOT NULL DEFAULT 'ANNOUNCED',
  "batchId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WarehouseInboundShipment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WarehouseInboundShipment_reference_key" ON "WarehouseInboundShipment" ("reference");
CREATE INDEX "WarehouseInboundShipment_partnerId_createdAt_idx" ON "WarehouseInboundShipment" ("partnerId", "createdAt");
CREATE INDEX "WarehouseInboundShipment_siteId_status_idx" ON "WarehouseInboundShipment" ("siteId", "status");
ALTER TABLE "WarehouseInboundShipment" ADD CONSTRAINT "WarehouseInboundShipment_status_check" CHECK ("status" IN ('ANNOUNCED','RECEIVING','CANCELLED'));

CREATE TABLE "WarehouseInboundLine" (
  "id" TEXT NOT NULL,
  "shipmentId" TEXT NOT NULL,
  "lineNo" INTEGER NOT NULL,
  "itemId" TEXT,
  "gtin" TEXT,
  "description" TEXT,
  "sizeLabel" TEXT,
  "imageUrl" TEXT,
  "qty" INTEGER NOT NULL,
  CONSTRAINT "WarehouseInboundLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WarehouseInboundLine_shipmentId_lineNo_key" ON "WarehouseInboundLine" ("shipmentId", "lineNo");
ALTER TABLE "WarehouseInboundLine" ADD CONSTRAINT "WarehouseInboundLine_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "WarehouseInboundShipment"("id") ON DELETE CASCADE;
ALTER TABLE "WarehouseInboundLine" ADD CONSTRAINT "WarehouseInboundLine_qty_check" CHECK ("qty" > 0 AND "qty" <= 1000);
ALTER TABLE "WarehouseInboundLine" ADD CONSTRAINT "WarehouseInboundLine_what_check" CHECK ("gtin" IS NOT NULL OR "itemId" IS NOT NULL OR "description" IS NOT NULL);
