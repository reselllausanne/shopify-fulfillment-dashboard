-- Warehouse stock → Shopify (lib/warehouseChannelStock/shopify.ts). ADDITIVE ONLY, idempotent.
-- Nothing reads or writes the new table until WAREHOUSE_SHOPIFY_MIRROR is set (shadow | live).

-- Who owns the pair that sells next for this barcode: 'OWN' or the depositor key (NER, TONY…). NULL = nothing to sell.
ALTER TABLE "WarehouseChannelStock" ADD COLUMN IF NOT EXISTS "nextOwner" TEXT;

-- One row per barcode the warehouse publishes: the Shopify variant it maps to and what Shopify was last told.
CREATE TABLE IF NOT EXISTS "WarehouseShopifyListing" (
  "gtinKey"         TEXT NOT NULL,
  "gtin"            TEXT NOT NULL,
  "variantId"       TEXT,
  "productId"       TEXT,
  "inventoryItemId" TEXT,
  -- NOT_ON_SHOPIFY | AMBIGUOUS | an error message. NULL once resolved.
  "resolveError"    TEXT,
  "resolvedAt"      TIMESTAMP(3),
  -- What Shopify was last told (NULL qty = never pushed).
  "qty"             INTEGER,
  "priceChf"        DECIMAL(10,2),
  "owner"           TEXT,
  "delivery48h"     BOOLEAN NOT NULL DEFAULT false,
  "pushedAt"        TIMESTAMP(3),
  "lastError"       TEXT,
  "attempts"        INTEGER NOT NULL DEFAULT 0,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WarehouseShopifyListing_pkey" PRIMARY KEY ("gtinKey")
);

CREATE INDEX IF NOT EXISTS "WarehouseShopifyListing_variantId_idx" ON "WarehouseShopifyListing"("variantId");
CREATE INDEX IF NOT EXISTS "WarehouseShopifyListing_productId_idx" ON "WarehouseShopifyListing"("productId");

ALTER TABLE "WarehouseShopifyListing" ENABLE ROW LEVEL SECURITY;
