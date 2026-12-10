-- Supplier purchase orders (commandes fournisseur): suppliers we order from by hand (the supplier in China on
-- WhatsApp first), their orders, the lines of those orders and the pairs received against them at the warehouse.
-- ADDITIVE ONLY: four new tables, nothing else touched (the links to the order book and to the warehouse pairs are
-- plain columns, no foreign key to an existing table). Idempotent.

CREATE TABLE IF NOT EXISTS "Supplier" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'WHATSAPP',
    "phone" TEXT,
    "email" TEXT,
    "website" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "leadTimeDays" INTEGER,
    "shippingFee" DECIMAL(12,2),
    "notes" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Supplier_channel_check" CHECK ("channel" IN ('WHATSAPP','WEB','EMAIL','CSV')),
    CONSTRAINT "Supplier_leadTimeDays_check" CHECK ("leadTimeDays" IS NULL OR "leadTimeDays" >= 0)
);

CREATE INDEX IF NOT EXISTS "Supplier_active_name_idx" ON "Supplier"("active", "name");

CREATE TABLE IF NOT EXISTS "SupplierPurchaseOrder" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "currency" TEXT NOT NULL,
    "shippingFee" DECIMAL(12,2),
    "supplierRef" TEXT,
    "carrier" TEXT,
    "trackingNumber" TEXT,
    "expectedAt" TIMESTAMP(3),
    "orderedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "shippedAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "notes" TEXT,
    "history" JSONB NOT NULL DEFAULT '[]',
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierPurchaseOrder_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupplierPurchaseOrder_status_check" CHECK ("status" IN ('DRAFT','ORDERED','PAID','SHIPPED','RECEIVED','CANCELLED')),
    CONSTRAINT "SupplierPurchaseOrder_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "SupplierPurchaseOrder_reference_key" ON "SupplierPurchaseOrder"("reference");
CREATE INDEX IF NOT EXISTS "SupplierPurchaseOrder_status_createdAt_idx" ON "SupplierPurchaseOrder"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "SupplierPurchaseOrder_supplierId_createdAt_idx" ON "SupplierPurchaseOrder"("supplierId", "createdAt");
CREATE INDEX IF NOT EXISTS "SupplierPurchaseOrder_trackingNumber_idx" ON "SupplierPurchaseOrder"("trackingNumber");

CREATE TABLE IF NOT EXISTS "SupplierPurchaseOrderLine" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "productName" TEXT NOT NULL,
    "sizeLabel" TEXT,
    "gtin" TEXT,
    "sku" TEXT,
    "imageUrl" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "unitPrice" DECIMAL(12,2),
    "orderBookUnitId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "receivedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierPurchaseOrderLine_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupplierPurchaseOrderLine_status_check" CHECK ("status" IN ('OPEN','RECEIVED','CANCELLED')),
    CONSTRAINT "SupplierPurchaseOrderLine_quantity_check" CHECK ("quantity" > 0),
    CONSTRAINT "SupplierPurchaseOrderLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "SupplierPurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "SupplierPurchaseOrderLine_orderId_lineNo_key" ON "SupplierPurchaseOrderLine"("orderId", "lineNo");
CREATE INDEX IF NOT EXISTS "SupplierPurchaseOrderLine_orderBookUnitId_idx" ON "SupplierPurchaseOrderLine"("orderBookUnitId");
CREATE INDEX IF NOT EXISTS "SupplierPurchaseOrderLine_gtin_idx" ON "SupplierPurchaseOrderLine"("gtin");
-- A pair of a customer order is bought once: one OPEN or RECEIVED line per order-book unit (not in schema.prisma).
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierPurchaseOrderLine_orderBookUnitId_active_key"
    ON "SupplierPurchaseOrderLine"("orderBookUnitId")
    WHERE "orderBookUnitId" IS NOT NULL AND "status" IN ('OPEN','RECEIVED');

-- One pair received at the warehouse against a line (lib/supplierOrders/autoReceive.ts). The pair's warehouse identity
-- is unique: a reception replayed, or the same pair scanned again, never counts twice.
CREATE TABLE IF NOT EXISTS "SupplierPurchaseOrderReceipt" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "lineId" TEXT NOT NULL,
    "warehouseUnitId" TEXT NOT NULL,
    "batchId" TEXT,
    "batchRef" TEXT,
    "receivedBy" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierPurchaseOrderReceipt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupplierPurchaseOrderReceipt_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "SupplierPurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SupplierPurchaseOrderReceipt_lineId_fkey" FOREIGN KEY ("lineId") REFERENCES "SupplierPurchaseOrderLine"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "SupplierPurchaseOrderReceipt_warehouseUnitId_key" ON "SupplierPurchaseOrderReceipt"("warehouseUnitId");
CREATE INDEX IF NOT EXISTS "SupplierPurchaseOrderReceipt_lineId_idx" ON "SupplierPurchaseOrderReceipt"("lineId");
CREATE INDEX IF NOT EXISTS "SupplierPurchaseOrderReceipt_orderId_receivedAt_idx" ON "SupplierPurchaseOrderReceipt"("orderId", "receivedAt");

-- RLS on, no policy: only the application reads and writes these tables.
ALTER TABLE "Supplier" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupplierPurchaseOrder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupplierPurchaseOrderLine" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupplierPurchaseOrderReceipt" ENABLE ROW LEVEL SECURITY;
