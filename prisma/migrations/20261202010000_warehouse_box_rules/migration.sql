-- W-50: box formats (STANDARD | LARGE | SMALL | OTHER, + ANY on levels) and the rule table that assigns them at reception.
-- Existing data only holds STANDARD / LARGE / ANY, so the CHECKs below are valid as is.
ALTER TABLE "WarehouseUnit" ADD COLUMN "boxProfileSource" TEXT;
ALTER TABLE "WarehouseUnit" ADD CONSTRAINT "WarehouseUnit_boxProfile_check" CHECK ("boxProfile" IN ('STANDARD','LARGE','SMALL','OTHER'));
ALTER TABLE "WarehouseLocation" ADD CONSTRAINT "WarehouseLocation_sizeProfile_check" CHECK ("sizeProfile" IN ('STANDARD','LARGE','SMALL','OTHER','ANY'));

CREATE TABLE "WarehouseBoxRule" (
  "id" TEXT NOT NULL,
  "siteId" TEXT,
  "priority" INTEGER NOT NULL DEFAULT 100,
  "label" TEXT,
  "brandContains" TEXT,
  "nameContains" TEXT,
  "sizeEuMin" DECIMAL(5,1),
  "sizeEuMax" DECIMAL(5,1),
  "sizeTokens" TEXT,
  "profile" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "seedKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WarehouseBoxRule_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WarehouseBoxRule_seedKey_key" ON "WarehouseBoxRule" ("seedKey");
CREATE INDEX "WarehouseBoxRule_priority_idx" ON "WarehouseBoxRule" ("priority");
ALTER TABLE "WarehouseBoxRule" ADD CONSTRAINT "WarehouseBoxRule_profile_check" CHECK ("profile" IN ('STANDARD','LARGE','SMALL','OTHER'));
ALTER TABLE "WarehouseBoxRule" ADD CONSTRAINT "WarehouseBoxRule_criteria_check"
  CHECK ("brandContains" IS NOT NULL OR "nameContains" IS NOT NULL OR "sizeEuMin" IS NOT NULL OR "sizeEuMax" IS NOT NULL OR "sizeTokens" IS NOT NULL);

-- Default rules (same list as DEFAULT_BOX_RULES in lib/warehouse/boxProfiles.ts, idempotent by seedKey).
INSERT INTO "WarehouseBoxRule" ("id", "priority", "label", "brandContains", "nameContains", "sizeEuMin", "sizeEuMax", "sizeTokens", "profile", "seedKey") VALUES
  (gen_random_uuid()::text, 10, 'Pointure enfant (PS/TD/GS/C/K/Y…)', NULL, NULL, NULL, NULL, 'PS,TD,GS,C,K,Y,KIDS,JR', 'SMALL', 'kids-label'),
  (gen_random_uuid()::text, 20, 'Pointure ≤ 35', NULL, NULL, NULL, 35, NULL, 'SMALL', 'eu-le-35'),
  (gen_random_uuid()::text, 30, 'Pointure ≥ 46', NULL, NULL, 46, NULL, NULL, 'LARGE', 'eu-ge-46'),
  (gen_random_uuid()::text, 40, 'Yeezy (marque)', 'yeezy', NULL, NULL, NULL, NULL, 'LARGE', 'yeezy-brand'),
  (gen_random_uuid()::text, 41, 'Yeezy (nom)', NULL, 'yeezy', NULL, NULL, NULL, 'LARGE', 'yeezy-name'),
  (gen_random_uuid()::text, 50, 'Birkenstock (marque)', 'birkenstock', NULL, NULL, NULL, NULL, 'SMALL', 'birkenstock-brand'),
  (gen_random_uuid()::text, 51, 'Birkenstock (nom)', NULL, 'birkenstock', NULL, NULL, NULL, 'SMALL', 'birkenstock-name'),
  (gen_random_uuid()::text, 60, 'Pokémon / cartes (marque)', 'pokemon', NULL, NULL, NULL, NULL, 'OTHER', 'pokemon-brand'),
  (gen_random_uuid()::text, 61, 'Pokémon / cartes (nom)', NULL, 'pokemon,tcg', NULL, NULL, NULL, 'OTHER', 'pokemon-name')
ON CONFLICT ("seedKey") DO NOTHING;
