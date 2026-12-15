-- Feed-upload price gate (galaxus/exports/stxFeedGate.ts) seq-scanned the whole
-- SupplierVariant heap (~3 GB, 12-60 s) on every feed upload to find ~31k keys.
-- Only ~70k STX rows are priced above 500, so a tiny partial covering index
-- (3.6 MB) answers it with an index-only scan (~80 ms measured on prod).
-- Price updates already set "updatedAt" (indexed), so they were not HOT before.
-- Built on prod with CREATE INDEX CONCURRENTLY on 2026-12-10; this file is a no-op there.
CREATE INDEX IF NOT EXISTS "SupplierVariant_stx_over500_idx"
  ON "SupplierVariant" ("providerKey") INCLUDE (price, "supplierBrand")
  WHERE "providerKey" ILIKE 'STX\_%' AND price > 500;
