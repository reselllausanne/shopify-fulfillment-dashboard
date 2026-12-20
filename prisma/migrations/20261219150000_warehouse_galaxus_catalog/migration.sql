-- Warehouse stock → Galaxus catalogue (lib/warehouseCatalog): one status row per barcode on the shelf, and the
-- data found online for articles the catalogue does not know. Additive only.
CREATE TABLE IF NOT EXISTS "WarehouseGalaxusStatus" (
  "gtinKey"        TEXT PRIMARY KEY,
  "gtin"           TEXT NOT NULL,
  "name"           TEXT NOT NULL DEFAULT '',
  "owners"         TEXT NOT NULL DEFAULT '',
  "pairs"          INTEGER NOT NULL DEFAULT 0,
  "sellableQty"    INTEGER NOT NULL DEFAULT 0,
  "state"          TEXT NOT NULL,
  "reason"         TEXT,
  "detail"         TEXT,
  "liveKey"        TEXT,
  "whsKey"         TEXT,
  "masterSeenAt"   TIMESTAMP(3),
  "productSentAt"  TIMESTAMP(3),
  "stateSince"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "checkedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "WarehouseGalaxusStatus_state_idx" ON "WarehouseGalaxusStatus" ("state");
CREATE INDEX IF NOT EXISTS "WarehouseGalaxusStatus_whsKey_idx" ON "WarehouseGalaxusStatus" ("whsKey");
ALTER TABLE "WarehouseGalaxusStatus" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS "WarehouseCatalogEnrichment" (
  "gtinKey"      TEXT PRIMARY KEY,
  "status"       TEXT NOT NULL,
  "brand"        TEXT,
  "name"         TEXT,
  "images"       JSONB,
  "sources"      TEXT,
  "attempts"     INTEGER NOT NULL DEFAULT 0,
  "lastTriedAt"  TIMESTAMP(3),
  "error"        TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE "WarehouseCatalogEnrichment" ENABLE ROW LEVEL SECURITY;
