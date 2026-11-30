-- W-49: a level can be marked "full" by hand (no more pair fits physically). Distinct from BLOCKED:
-- it releases itself as soon as a pair leaves the level.
ALTER TABLE "WarehouseLocation"
  ADD COLUMN "manuallyFull" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "fullSetAt" TIMESTAMP(3),
  ADD COLUMN "fullReason" TEXT;
