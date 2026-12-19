-- A box of identical pieces is a place of its own: it stands on one position, has one owner, and keeps its place
-- while it exists, even empty (it is permanent, its content changes). The pieces inside it take no place of their own.
-- Additive: new columns on "WarehouseCase", one append-only journal, backfill from the pieces already recorded.

ALTER TABLE "WarehouseCase" ADD COLUMN IF NOT EXISTS "locationId" TEXT;
ALTER TABLE "WarehouseCase" ADD COLUMN IF NOT EXISTS "ownerKind" TEXT NOT NULL DEFAULT 'OWN';
ALTER TABLE "WarehouseCase" ADD COLUMN IF NOT EXISTS "ownerPartnerId" TEXT;
ALTER TABLE "WarehouseCase" ADD COLUMN IF NOT EXISTS "agreementId" TEXT;
ALTER TABLE "WarehouseCase" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "WarehouseCase" ADD COLUMN IF NOT EXISTS "retiredAt" TIMESTAMP(3);
ALTER TABLE "WarehouseCase" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Owner: the one of its first piece (a box is received under one owner).
UPDATE "WarehouseCase" c
SET "ownerKind" = u."ownerKind", "ownerPartnerId" = u."ownerPartnerId", "agreementId" = u."agreementId"
FROM (
  SELECT DISTINCT ON ("caseId") "caseId", "ownerKind", "ownerPartnerId", "agreementId"
  FROM "WarehouseUnit" WHERE "caseId" IS NOT NULL
  ORDER BY "caseId", "receivedAt", "id"
) u
WHERE u."caseId" = c."id";

-- Place: where most of its pieces in stock stand. A box with no piece in stock keeps no place (scanned onto one later).
UPDATE "WarehouseCase" c
SET "locationId" = p."locationId"
FROM (
  SELECT DISTINCT ON ("caseId") "caseId", "currentLocationId" AS "locationId"
  FROM "WarehouseUnit"
  WHERE "caseId" IS NOT NULL AND "presence" = 'PRESENT' AND "currentLocationId" IS NOT NULL
  GROUP BY "caseId", "currentLocationId"
  ORDER BY "caseId", count(*) DESC, "currentLocationId"
) p
WHERE p."caseId" = c."id" AND c."locationId" IS NULL;

-- A box may be set up empty on its place and filled afterwards.
ALTER TABLE "WarehouseCase" DROP CONSTRAINT IF EXISTS "WarehouseCase_qty_check";
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_qty_check" CHECK ("initialQty" BETWEEN 0 AND 200);
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_status_check" CHECK ("status" IN ('ACTIVE', 'RETIRED'));
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_owner_check"
  CHECK ("ownerKind" IN ('OWN', 'PARTNER', 'UNKNOWN') AND (("ownerKind" = 'PARTNER') = ("ownerPartnerId" IS NOT NULL)));
-- A retired box stands nowhere.
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_retired_place_check" CHECK ("status" = 'ACTIVE' OR "locationId" IS NULL);
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "WarehouseLocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_ownerPartnerId_fkey" FOREIGN KEY ("ownerPartnerId") REFERENCES "Partner"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "WarehouseCase_locationId_idx" ON "WarehouseCase"("locationId");
CREATE INDEX IF NOT EXISTS "WarehouseCase_siteId_status_idx" ON "WarehouseCase"("siteId", "status");

-- What happened to a box, in its own words: created, filled, emptied, counted, moved, relabelled, retired.
-- The pieces keep their own movements; this journal is the box's story (quantities before / after).
CREATE TABLE IF NOT EXISTS "WarehouseCaseEvent" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "delta" INTEGER NOT NULL DEFAULT 0,
    "quantityAfter" INTEGER NOT NULL,
    "fromLocationId" TEXT,
    "toLocationId" TEXT,
    "reason" TEXT,
    "note" TEXT,
    "details" JSONB,
    "batchId" TEXT,
    "opKey" TEXT,
    "operatorId" TEXT,
    "actorRole" TEXT NOT NULL,
    "stationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WarehouseCaseEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WarehouseCaseEvent_type_check" CHECK ("type" IN ('CREATE', 'ADD', 'REMOVE', 'COUNT', 'MOVE', 'PRINT', 'RETIRE'))
);
ALTER TABLE "WarehouseCaseEvent" ADD CONSTRAINT "WarehouseCaseEvent_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "WarehouseCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "WarehouseCaseEvent_caseId_createdAt_idx" ON "WarehouseCaseEvent"("caseId", "createdAt");

CREATE OR REPLACE FUNCTION "warehouse_case_event_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'WarehouseCaseEvent is append-only (% on %)', TG_OP, OLD."id"
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
DROP TRIGGER IF EXISTS "trg_warehouse_case_event_append_only" ON "WarehouseCaseEvent";
CREATE TRIGGER "trg_warehouse_case_event_append_only"
  BEFORE UPDATE OR DELETE ON "WarehouseCaseEvent"
  FOR EACH ROW EXECUTE FUNCTION "warehouse_case_event_append_only"();
