-- KickDBProduct is looked up by style id with Prisma `mode: "insensitive"` filters, which compile to
--   WHERE "styleId" ILIKE $1 AND "urlKey" IS NOT NULL ORDER BY "updatedAt" DESC LIMIT 1
-- both for exact style ids (`equals`) and for parts of multi-colour-way ids (`contains` -> '%part%').
-- With no index on "styleId" every call is a sequential scan of the table (307 MB heap, ~250 ms):
-- 243 578 calls / 60 870 s between 2026-11-12 and 2026-12-10, 78 % of them returning no row.
--
-- A trigram GIN index serves ILIKE with and without wildcards, so no query changes and the results
-- stay identical. ADDITIVE ONLY, idempotent. pg_trgm is already installed (schema public).
--
-- Not CONCURRENTLY: Prisma runs a migration inside a transaction, where CONCURRENTLY is refused.
-- 253k short strings: the build takes a few seconds and blocks writes to KickDBProduct meanwhile.
-- To avoid even that, create it first by hand over a direct connection with
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS ...; this statement is then a no-op.
-- Not modelled in schema.prisma (operator class), like SupplierVariant_search_doc_trgm_idx.
-- No-op in production (already installed); lets a fresh database run this migration.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "KickDBProduct_styleId_trgm_idx"
  ON "KickDBProduct" USING gin ("styleId" gin_trgm_ops);
