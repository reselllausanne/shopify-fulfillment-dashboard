-- Vinted monitor (page /vinted): saved searches polled through pckt.sh, the listings that pass their filters,
-- and one settings row. New tables only; nothing existing is touched.
CREATE TABLE IF NOT EXISTS "VintedWatch" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" TEXT,
  "query" TEXT NOT NULL,
  "region" TEXT NOT NULL DEFAULT 'FR',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "matchMode" TEXT NOT NULL DEFAULT 'SOME',
  "notify" BOOLEAN NOT NULL DEFAULT false,
  "excludeWords" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "sizes" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "conditions" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "minPrice" DECIMAL(10,2),
  "maxPrice" DECIMAL(10,2),
  "resaleMode" TEXT NOT NULL DEFAULT 'NONE',
  "resalePrice" DECIMAL(10,2),
  "resalePercent" INTEGER NOT NULL DEFAULT 100,
  "minProfit" DECIMAL(10,2),
  "stockxId" TEXT,
  "stockxSlug" TEXT,
  "stockxTitle" TEXT,
  "stockxSku" TEXT,
  "stockxImage" TEXT,
  "refPrices" JSONB,
  "sourceUrl" TEXT,
  "lastItemId" TEXT,
  "lastPolledAt" TIMESTAMP(3),
  "lastOkAt" TIMESTAMP(3),
  "lastError" TEXT,
  "pollCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VintedWatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "VintedWatch_enabled_lastPolledAt_idx" ON "VintedWatch" ("enabled", "lastPolledAt");
ALTER TABLE "VintedWatch" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS "VintedHit" (
  "id" TEXT NOT NULL,
  "watchId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "brand" TEXT,
  "sizeLabel" TEXT,
  "conditionLabel" TEXT,
  "conditionCode" TEXT,
  "price" DECIMAL(10,2) NOT NULL,
  "totalPrice" DECIMAL(10,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'EUR',
  "photoUrl" TEXT,
  "path" TEXT NOT NULL,
  "region" TEXT NOT NULL DEFAULT 'FR',
  "sellerLogin" TEXT,
  "sellerBusiness" BOOLEAN NOT NULL DEFAULT false,
  "refPrice" DECIMAL(10,2),
  "refCurrency" TEXT,
  "refBySize" BOOLEAN NOT NULL DEFAULT false,
  "profit" DECIMAL(10,2),
  "status" TEXT NOT NULL DEFAULT 'NEW',
  "listedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "notifiedAt" TIMESTAMP(3),
  CONSTRAINT "VintedHit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "VintedHit_watchId_fkey" FOREIGN KEY ("watchId") REFERENCES "VintedWatch" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "VintedHit_watchId_itemId_key" ON "VintedHit" ("watchId", "itemId");
CREATE INDEX IF NOT EXISTS "VintedHit_status_firstSeenAt_idx" ON "VintedHit" ("status", "firstSeenAt");
CREATE INDEX IF NOT EXISTS "VintedHit_status_listedAt_idx" ON "VintedHit" ("status", "listedAt");
ALTER TABLE "VintedHit" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS "VintedMonitorSettings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "ntfyTopic" TEXT,
  "resaleMarket" TEXT NOT NULL DEFAULT 'FR',
  "shippingEur" DECIMAL(10,2) NOT NULL DEFAULT 4,
  "pollsDay" TEXT,
  "pollsToday" INTEGER NOT NULL DEFAULT 0,
  "idClock" JSONB,
  "eurChfRate" DECIMAL(10,5),
  "eurChfAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VintedMonitorSettings_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "VintedMonitorSettings" ENABLE ROW LEVEL SECURITY;
