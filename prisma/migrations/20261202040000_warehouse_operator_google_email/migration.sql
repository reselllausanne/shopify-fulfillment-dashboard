-- W-55: a Google sign-in is one operator. Additive, nullable, unique when set.
ALTER TABLE "WarehouseOperator" ADD COLUMN IF NOT EXISTS "googleEmail" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "WarehouseOperator_googleEmail_key"
  ON "WarehouseOperator" ("googleEmail");
