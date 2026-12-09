-- Order book (carnet de commandes): one row per unit to ship, from every channel, with its history and the
-- codes that find it. ADDITIVE ONLY: three new tables, nothing else touched. Idempotent: safe to run twice.
CREATE TABLE IF NOT EXISTS "OrderBookUnit" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "orderRef" TEXT NOT NULL,
    "orderKey" TEXT NOT NULL,
    "channelOrderId" TEXT,
    "lineRef" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL DEFAULT 0,
    "productName" TEXT NOT NULL,
    "sizeLabel" TEXT,
    "gtin" TEXT,
    "sku" TEXT,
    "imageUrl" TEXT,
    "customerName" TEXT,
    "countryCode" TEXT,
    "express" BOOLEAN NOT NULL DEFAULT false,
    "orderedAt" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'ORDERED',
    "stateAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stateSource" TEXT NOT NULL DEFAULT 'CHANNEL',
    "supplierName" TEXT,
    "supplierRef" TEXT,
    "purchasedAt" TIMESTAMP(3),
    "tracking" TEXT,
    "eta" TIMESTAMP(3),
    "supplyCancelledAt" TIMESTAMP(3),
    "supplySource" TEXT,
    "outTracking" TEXT,
    "note" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderBookUnit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrderBookUnit_state_check" CHECK ("state" IN ('ORDERED','BOUGHT','IN_TRANSIT','ARRIVED','IN_STOCK','PICKED','PACKED','LABELLED','HANDED_OVER','CONFIRMED','DELIVERED','CANCELLED','RETURNED')),
    CONSTRAINT "OrderBookUnit_stateSource_check" CHECK ("stateSource" IN ('CHANNEL','SCAN','OPERATOR','SYSTEM'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "OrderBookUnit_channel_lineRef_unitIndex_key" ON "OrderBookUnit"("channel", "lineRef", "unitIndex");
CREATE INDEX IF NOT EXISTS "OrderBookUnit_state_orderedAt_idx" ON "OrderBookUnit"("state", "orderedAt");
CREATE INDEX IF NOT EXISTS "OrderBookUnit_channel_orderKey_idx" ON "OrderBookUnit"("channel", "orderKey");
CREATE INDEX IF NOT EXISTS "OrderBookUnit_gtin_idx" ON "OrderBookUnit"("gtin");
CREATE INDEX IF NOT EXISTS "OrderBookUnit_lastSeenAt_idx" ON "OrderBookUnit"("lastSeenAt");

CREATE TABLE IF NOT EXISTS "OrderBookEvent" (
    "id" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fromState" TEXT,
    "toState" TEXT,
    "source" TEXT NOT NULL,
    "actor" TEXT,
    "note" TEXT,
    "payload" JSONB,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderBookEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrderBookEvent_kind_check" CHECK ("kind" IN ('STATE','FACT','NOTE')),
    CONSTRAINT "OrderBookEvent_source_check" CHECK ("source" IN ('CHANNEL','SCAN','OPERATOR','SYSTEM')),
    CONSTRAINT "OrderBookEvent_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "OrderBookUnit"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "OrderBookEvent_unitId_at_idx" ON "OrderBookEvent"("unitId", "at");
CREATE INDEX IF NOT EXISTS "OrderBookEvent_at_idx" ON "OrderBookEvent"("at");

CREATE TABLE IF NOT EXISTS "OrderBookCode" (
    "code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderBookCode_pkey" PRIMARY KEY ("code", "unitId"),
    CONSTRAINT "OrderBookCode_kind_check" CHECK ("kind" IN ('ORDER','SUPPLIER','TRACKING','OUT_TRACKING','GTIN')),
    CONSTRAINT "OrderBookCode_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "OrderBookUnit"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "OrderBookCode_unitId_idx" ON "OrderBookCode"("unitId");

-- RLS on, no policy: only the application reads and writes these tables.
ALTER TABLE "OrderBookUnit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OrderBookEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OrderBookCode" ENABLE ROW LEVEL SECURITY;
