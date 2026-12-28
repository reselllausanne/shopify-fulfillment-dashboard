-- GOAT as one more offer on the StockX sizes we sell (pckt/goatPrices.ts): which GOAT product a StockX product is
-- (same style id), its asks per size, and the sizes GOAT currently supplies. ADDITIVE ONLY: one new table.
CREATE TABLE IF NOT EXISTS "GoatProductLink" (
  "kickdbProductId" TEXT NOT NULL,
  "styleId"         TEXT,
  -- LINKED | NOT_FOUND | OTHER_PRODUCT
  "status"          TEXT NOT NULL,
  "goatId"          INTEGER,
  "goatSku"         TEXT,
  "goatTitle"       TEXT,
  "goatSlug"        TEXT,
  -- { "<size>": { "u": USD for Switzerland, "h": Hong Kong list price, "l": 1 when read live } }
  "asks"            JSONB,
  "asksAt"          TIMESTAMP(3),
  "liveAt"          TIMESTAMP(3),
  -- { "<StockX variant id>": { size, usd, chf, stx, price, stock } }: the sizes priced from GOAT right now
  "inUse"           JSONB,
  "checkedAt"       TIMESTAMP(3) NOT NULL,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GoatProductLink_pkey" PRIMARY KEY ("kickdbProductId")
);

-- The daily read: never read first, then the sizes on sale from GOAT, then the rest (oldest first).
CREATE INDEX IF NOT EXISTS "GoatProductLink_asksAt_idx" ON "GoatProductLink" ("asksAt") WHERE "status" = 'LINKED';
CREATE INDEX IF NOT EXISTS "GoatProductLink_inUse_asksAt_idx" ON "GoatProductLink" ("asksAt") WHERE "inUse" IS NOT NULL;

ALTER TABLE "GoatProductLink" ENABLE ROW LEVEL SECURITY;
