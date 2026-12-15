-- "VariantMapping_export_cursor_idx" (20260312193000) was 949 MB with 0 scans since at least
-- 2026-11-12. No query can use it: it is ordered ("updatedAt" DESC, id DESC) while the export
-- pages by id, and its partial predicate is not implied by the export filter
-- (`... OR "supplierKey" = 'trm'`). It was pure write cost: every VariantMapping update
-- changes "updatedAt", so each one wrote a new entry here and could never be a HOT update
-- (3.9M updates, 0 HOT). Recreate with the definition in 20260312193000 if ever needed.
-- Prod: dropped with DROP INDEX CONCURRENTLY on 2026-12-10; this is a no-op there.
DROP INDEX IF EXISTS "VariantMapping_export_cursor_idx";
