-- W-51: small box for kids = TD (toddler) and PS (preschool) only. GS (grade school, 3.5Y-7Y = EU 35.5-40) has a normal box,
-- so GS / Y / K / KIDS / JR leave the marks of the shipped rule. "C" stays (10C = toddler/preschool child size).
-- Only shipped rows (stable `seedKey`) that still hold their original values are rewritten: a row the user edited
-- (label, marks, bound, priority, format, brand/name/size criteria, site) is never touched.
UPDATE "WarehouseBoxRule"
SET "label" = 'Petite pointure enfant (TD / PS / C)', "sizeTokens" = 'TD,PS,C', "updatedAt" = now()
WHERE "seedKey" = 'kids-label'
  AND "label" = 'Pointure enfant (PS/TD/GS/C/K/Y…)'
  AND "sizeTokens" = 'PS,TD,GS,C,K,Y,KIDS,JR'
  AND "priority" = 10 AND "profile" = 'SMALL'
  AND "siteId" IS NULL AND "brandContains" IS NULL AND "nameContains" IS NULL
  AND "sizeEuMin" IS NULL AND "sizeEuMax" IS NULL;

UPDATE "WarehouseBoxRule"
SET "label" = 'Pointure ≤ 35 (TD / PS)', "updatedAt" = now()
WHERE "seedKey" = 'eu-le-35'
  AND "label" = 'Pointure ≤ 35'
  AND "sizeEuMax" = 35 AND "sizeEuMin" IS NULL AND "sizeTokens" IS NULL
  AND "priority" = 20 AND "profile" = 'SMALL'
  AND "siteId" IS NULL AND "brandContains" IS NULL AND "nameContains" IS NULL;
