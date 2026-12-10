-- Price observations: every price seen for an article (Google Shopping, shop pages read by "Où acheter",
-- prices noted in a physical store, partner / supplier CSV lines), kept and reused.
-- ADDITIVE ONLY: one new table "PriceObservation", no foreign key, no existing table touched.
-- Idempotent: safe to run twice.
CREATE TABLE IF NOT EXISTS "PriceObservation" (
    "id" TEXT NOT NULL,
    "gtin" TEXT,
    "sku" TEXT,
    "size" TEXT,
    "title" TEXT,
    "sourceKind" TEXT NOT NULL,
    "sourceName" TEXT NOT NULL,
    "url" TEXT,
    "price" DECIMAL(10,2),
    "currency" TEXT,
    "inStock" BOOLEAN,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "observedBy" TEXT,
    "notes" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PriceObservation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PriceObservation_sourceKind_check" CHECK ("sourceKind" IN ('google_shopping','shop_page','store_manual','supplier_csv')),
    CONSTRAINT "PriceObservation_price_check" CHECK ("price" IS NULL OR "price" >= 0)
);

-- Price history of a barcode, and the fresh "Où acheter" answer read before a paid search.
CREATE INDEX IF NOT EXISTS "PriceObservation_gtin_observedAt_idx" ON "PriceObservation"("gtin", "observedAt");
-- Today's store captures; the searches made without a barcode.
CREATE INDEX IF NOT EXISTS "PriceObservation_sourceKind_observedAt_idx" ON "PriceObservation"("sourceKind", "observedAt");

-- RLS on, no policy: only the application reads and writes this table.
ALTER TABLE "PriceObservation" ENABLE ROW LEVEL SECURITY;
