-- Stale-run sweeps and "is a run open?" checks filter on "finishedAt" IS NULL on every poll
-- (three UPDATEs + three SELECTs, ~226k calls each since 2026-11-12). No index covered it:
-- 748 199 sequential scans, 37 billion tuples read on a 55k-row table. Open runs are a
-- handful of rows, so the partial index stays a few kB.
-- Prod: built with CREATE INDEX CONCURRENTLY over a direct connection; this is a no-op there.
CREATE INDEX IF NOT EXISTS "GalaxusFeedRun_open_idx"
  ON "GalaxusFeedRun" ("scope", "startedAt")
  WHERE "finishedAt" IS NULL;
