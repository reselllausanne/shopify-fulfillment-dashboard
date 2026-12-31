-- Théo, 2026-12-26: on rack B2-R01-T03 the families of levels N03 and N04 were swapped.
-- N03 (marked Pokémon) holds clothing, N04 (marked clothing) holds the Pokémon. Swap the marks to
-- match the shelves. Only when both levels still carry the wrong mark (no-op on any other database).
UPDATE "WarehouseLocation" AS l
SET "productFamily" = CASE l."code" WHEN 'CH01-B2-R01-T03-N03' THEN 'APPAREL' ELSE 'POKEMON' END,
    "updatedAt" = now()
WHERE ((l."code" = 'CH01-B2-R01-T03-N03' AND l."productFamily" = 'POKEMON')
    OR (l."code" = 'CH01-B2-R01-T03-N04' AND l."productFamily" = 'APPAREL'))
  AND (SELECT count(*) FROM "WarehouseLocation" x
       WHERE (x."code" = 'CH01-B2-R01-T03-N03' AND x."productFamily" = 'POKEMON')
          OR (x."code" = 'CH01-B2-R01-T03-N04' AND x."productFamily" = 'APPAREL')) = 2;
