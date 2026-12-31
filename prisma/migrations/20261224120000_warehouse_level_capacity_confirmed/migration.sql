-- Rule of 2026-12-24 (Théo): closing a count is not « the shelf is full ». Only a person saying so is.
-- A shoe level whose size was never given by a person is taken as big as the biggest shoe level of its row
-- (lib/warehouse/levelRoom.ts).

ALTER TABLE "WarehouseLocation" ADD COLUMN "capacityConfirmed" BOOLEAN NOT NULL DEFAULT false;

-- A size given by a person: the last « Pas de place ici », « Signalé plein » or « Plein » on the level,
-- not undone by a « Libérer » since.
WITH ev AS (
  SELECT o."createdAt", o."result"->>'fullLocationCode' AS code, true AS is_full
  FROM "WarehouseOperation" o
  WHERE o."kind" = 'PUTAWAY_NO_ROOM' AND o."status" = 'DONE' AND o."result"->>'fullLocationCode' IS NOT NULL
  UNION ALL
  SELECT o."createdAt", c.code, coalesce((o."result"->>'manuallyFull')::boolean, false) AS is_full
  FROM "WarehouseOperation" o
  CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(o."result"->'locationCodes') = 'array' THEN o."result"->'locationCodes' ELSE '[]'::jsonb END) AS c(code)
  WHERE o."kind" = 'LEVEL_SET_FULL' AND o."status" = 'DONE'
  UNION ALL
  SELECT o."createdAt", o."result"->>'locationCode', true AS is_full
  FROM "WarehouseOperation" o
  WHERE o."kind" = 'LEVEL_FULL' AND o."status" = 'DONE' AND o."result"->>'locationCode' IS NOT NULL
), last AS (
  SELECT DISTINCT ON (code) code, is_full FROM ev ORDER BY code, "createdAt" DESC
)
UPDATE "WarehouseLocation" l SET "capacityConfirmed" = true
FROM last
WHERE last.is_full AND l."kind" = 'LEVEL' AND l."capacity" IS NOT NULL AND (l."shortCode" = last.code OR l."code" = last.code);

-- Shoe levels marked full only because their count was closed (« Comptage terminé »): the mark goes.
-- Pulls / Pokémon / boxes levels keep theirs (marked on purpose).
UPDATE "WarehouseLocation"
SET "manuallyFull" = false, "fullSetAt" = NULL, "fullReason" = NULL, "updatedAt" = now()
WHERE "kind" = 'LEVEL' AND "productFamily" = 'SHOES' AND "manuallyFull" = true
  AND "fullReason" = 'Comptage terminé' AND "capacityConfirmed" = false;
