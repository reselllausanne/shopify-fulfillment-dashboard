-- Open cartons shared by every packing station (the packing session, until now kept in each browser).
-- ADDITIVE ONLY: two new tables, nothing else touched. Idempotent: safe to run twice.
-- Until this is applied the screens keep their open cartons in the browser, as before (see lib/packing).
--
-- Two kinds of carton, one table ("kind"):
--   BOX    a Galaxus warehouse carton ("boxKey" = the site): pairs of many orders, one open per station and site
--   ORDER  the parcel of one customer order (Shopify, Galaxus direct, Decathlon; "boxKey" = channel:order):
--          one open per order, so on ONE station at a time
-- Every station sees every open carton. The same pair (shelf unit, label barcode, or unit of an order line) can be
-- in ONE open carton across all stations: that is enforced here, by partial unique indexes, not only in the code.
CREATE TABLE IF NOT EXISTS "PackingCarton" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "boxKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'BOX',
    "label" TEXT NOT NULL,
    "orderKey" TEXT,
    "createdByStation" TEXT NOT NULL,
    "createdByLabel" TEXT NOT NULL,
    "updatedByStation" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "PackingCarton_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PackingCarton_kind_check" CHECK ("kind" IN ('BOX', 'ORDER'))
);

-- A station has at most one open BOX per site; an order has at most one open parcel, on any station.
CREATE UNIQUE INDEX IF NOT EXISTS "PackingCarton_open_station_box_key"
    ON "PackingCarton"("channel", "boxKey", "createdByStation") WHERE "closedAt" IS NULL AND "kind" = 'BOX';
CREATE UNIQUE INDEX IF NOT EXISTS "PackingCarton_open_order_key"
    ON "PackingCarton"("channel", "boxKey") WHERE "closedAt" IS NULL AND "kind" = 'ORDER';
CREATE INDEX IF NOT EXISTS "PackingCarton_closedAt_idx" ON "PackingCarton"("closedAt");

CREATE TABLE IF NOT EXISTS "PackingCartonEntry" (
    "id" TEXT NOT NULL,
    "cartonId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "orderKey" TEXT,
    "lineRef" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL DEFAULT 0,
    "unitId" TEXT,
    "labelCode" TEXT,
    "payload" JSONB NOT NULL,
    "addedByStation" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "closeReason" TEXT,

    CONSTRAINT "PackingCartonEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PackingCartonEntry_closeReason_check" CHECK ("closeReason" IS NULL OR "closeReason" IN ('SHIPPED', 'REMOVED')),
    CONSTRAINT "PackingCartonEntry_closed_check" CHECK (("closedAt" IS NULL) = ("closeReason" IS NULL)),
    CONSTRAINT "PackingCartonEntry_cartonId_fkey" FOREIGN KEY ("cartonId") REFERENCES "PackingCarton"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- One open carton per pair, across every station: the unit of an order line, the shelf pair, the label barcode.
CREATE UNIQUE INDEX IF NOT EXISTS "PackingCartonEntry_open_line_unit_key"
    ON "PackingCartonEntry"("channel", "lineRef", "unitIndex") WHERE "closedAt" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "PackingCartonEntry_open_unitId_key"
    ON "PackingCartonEntry"("unitId") WHERE "closedAt" IS NULL AND "unitId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "PackingCartonEntry_open_labelCode_key"
    ON "PackingCartonEntry"("labelCode") WHERE "closedAt" IS NULL AND "labelCode" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "PackingCartonEntry_cartonId_idx" ON "PackingCartonEntry"("cartonId");
CREATE INDEX IF NOT EXISTS "PackingCartonEntry_closedAt_idx" ON "PackingCartonEntry"("closedAt");

-- RLS on, no policy: only the application reads and writes these tables.
ALTER TABLE "PackingCarton" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PackingCartonEntry" ENABLE ROW LEVEL SECURITY;
