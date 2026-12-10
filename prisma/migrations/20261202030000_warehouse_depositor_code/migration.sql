-- W-52: 3-letter depositor code printed on pair labels.
-- ADDITIVE ONLY: one new table "WarehouseDepositorCode" (the warehouse module writes only Warehouse* tables, so the code
-- does not live as a column of "Partner"; "Partner" is not altered). Unique across ALL partners, active or not.
-- Idempotent: safe to run twice, the backfill only fills partners that have no code yet.
CREATE TABLE IF NOT EXISTS "WarehouseDepositorCode" (
    "partnerId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WarehouseDepositorCode_pkey" PRIMARY KEY ("partnerId"),
    CONSTRAINT "WarehouseDepositorCode_code_format" CHECK ("code" ~ '^[A-Z]{3}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS "WarehouseDepositorCode_code_key" ON "WarehouseDepositorCode"("code");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'WarehouseDepositorCode_partnerId_fkey') THEN
    ALTER TABLE "WarehouseDepositorCode" ADD CONSTRAINT "WarehouseDepositorCode_partnerId_fkey"
      FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill. Same algorithm as lib/warehouse/depositorCodes.ts (suggestDepositorCode): letters A-Z of the partner key
-- (completed with the name when shorter than 3, padded with X); candidates in order: first 3 letters, first 2 letters +
-- A..Z, first letter + AA..ZZ, then AAA..ZZZ; first one not taken and not reserved (STX = own stock, NER = supplier).
-- Oldest partner first (createdAt, id): collisions resolve the same way on every database.
DO $$
DECLARE
  p RECORD;
  l TEXT;
  n INT;
  c TEXT;
  done BOOLEAN;
  rc INT;
BEGIN
  FOR p IN
    SELECT "id", "key", "name" FROM "Partner"
    WHERE NOT EXISTS (SELECT 1 FROM "WarehouseDepositorCode" w WHERE w."partnerId" = "Partner"."id")
    ORDER BY "createdAt", "id"
  LOOP
    l := regexp_replace(upper(translate(coalesce(p."key", ''),
           'àáâãäåçèéêëìíîïñòóôõöùúûüýÿÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝ', 'aaaaaaceeeeiiiinooooouuuuyyAAAAAACEEEEIIIINOOOOOUUUUY')), '[^A-Z]', '', 'g');
    IF length(l) < 3 THEN
      l := l || regexp_replace(upper(translate(coalesce(p."name", ''),
           'àáâãäåçèéêëìíîïñòóôõöùúûüýÿÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝ', 'aaaaaaceeeeiiiinooooouuuuyyAAAAAACEEEEIIIINOOOOOUUUUY')), '[^A-Z]', '', 'g');
    END IF;
    l := rpad(l, 3, 'X');
    done := false;
    n := 0;
    WHILE NOT done AND n < 17576 + 703 LOOP
      IF n = 0 THEN
        c := substr(l, 1, 3);
      ELSIF n <= 26 THEN
        c := substr(l, 1, 2) || chr(64 + n);
      ELSIF n <= 702 THEN
        c := substr(l, 1, 1) || chr(65 + ((n - 27) / 26)) || chr(65 + ((n - 27) % 26));
      ELSE
        c := chr(65 + ((n - 703) / 676)) || chr(65 + (((n - 703) / 26) % 26)) || chr(65 + ((n - 703) % 26));
      END IF;
      IF c NOT IN ('STX', 'NER') AND NOT EXISTS (SELECT 1 FROM "WarehouseDepositorCode" WHERE "code" = c) THEN
        -- ON CONFLICT: a concurrent writer (a label printed while the migration runs) may take the code or the partner first.
        INSERT INTO "WarehouseDepositorCode" ("partnerId", "code") VALUES (p."id", c) ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS rc = ROW_COUNT;
        IF rc = 1 OR EXISTS (SELECT 1 FROM "WarehouseDepositorCode" WHERE "partnerId" = p."id") THEN
          done := true;
        END IF;
      END IF;
      n := n + 1;
    END LOOP;
  END LOOP;
END $$;
