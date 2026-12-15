-- The feed load counts both snapshot tables and counts keys per prefix on every push. Those
-- are index-only scans, but the visibility map was stale (default threshold = 20 % dead rows
-- on 1.75M-row tables), so each one fetched most heap pages: COUNT(*) 5 s, prefix count 8 s.
-- With a 2 % threshold the map stays current: measured after a VACUUM on 2026-12-10,
-- COUNT(*) 0.22 s and prefix count 1.1 s. Applied on prod the same day; idempotent.
ALTER TABLE "GalaxusFeedStockSnapshot" SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.05
);
ALTER TABLE "GalaxusFeedOfferSnapshot" SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.05
);
