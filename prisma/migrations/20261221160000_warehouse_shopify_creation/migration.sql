-- Warehouse barcodes with no Shopify page: what the automatic creation did (lib/warehouseChannelStock/createMissing.ts).
-- ADDITIVE ONLY, idempotent. Nothing writes it unless WAREHOUSE_SHOPIFY_MIRROR=live and the creation is not switched off.
CREATE TABLE IF NOT EXISTS "WarehouseShopifyCreation" (
  "gtinKey"     TEXT NOT NULL,
  "gtin"        TEXT NOT NULL,
  -- DONE | FAILED | NEEDS_DATA (size, price or picture missing: retried a day later, the data may have come)
  "status"      TEXT NOT NULL,
  -- stockx | stockx-style | existing | data | already
  "via"         TEXT,
  "slug"        TEXT,
  "productId"   TEXT,
  "variantId"   TEXT,
  "detail"      TEXT,
  "attempts"    INTEGER NOT NULL DEFAULT 0,
  "lastTriedAt" TIMESTAMP(3),
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WarehouseShopifyCreation_pkey" PRIMARY KEY ("gtinKey")
);

ALTER TABLE "WarehouseShopifyCreation" ENABLE ROW LEVEL SECURITY;
