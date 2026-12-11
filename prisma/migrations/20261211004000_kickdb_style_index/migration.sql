-- Order-line photos (lib/orderbook/images.ts) look a model up by its style code: WHERE "styleId" IN (...).
-- KickDBProduct had no index on "styleId", so every lookup read the whole table.
-- ADDITIVE ONLY: one plain btree index on one column, no data change. Idempotent: safe to run twice.
-- Not CONCURRENTLY: Prisma runs a migration inside a transaction, where CONCURRENTLY is refused. To avoid the short
-- write lock, create it first by hand over a direct connection (port 5432):
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "KickDBProduct_styleId_idx" ON "KickDBProduct"("styleId");
-- this statement is then a no-op.
CREATE INDEX IF NOT EXISTS "KickDBProduct_styleId_idx" ON "KickDBProduct"("styleId");
