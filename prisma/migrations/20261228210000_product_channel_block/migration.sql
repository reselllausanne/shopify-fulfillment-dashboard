-- A product taken off one sales channel by hand (lib/channelSwitch, page « Où c'est en vente »).
-- ADDITIVE ONLY, idempotent. An empty table changes nothing.
CREATE TABLE IF NOT EXISTS "ProductChannelBlock" (
  "id"                TEXT NOT NULL,
  -- GALAXUS | SHOPIFY | DECATHLON
  "channel"           TEXT NOT NULL,
  "name"              TEXT NOT NULL DEFAULT '',
  -- Barcodes without leading zeros: every size known when the product was taken off
  "gtinKeys"          TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  -- KickDBProduct.id: a size StockX adds later is covered too
  "kickdbProductIds"  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  -- Pages put back to draft by this switch (SHOPIFY)
  "shopifyProductIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "createdBy"         TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Put back on sale. NULL = in force
  "endedAt"           TIMESTAMP(3),
  "endedBy"           TEXT,
  -- The channel was told of the current position. NULL = the worker still has to
  "toldAt"            TIMESTAMP(3),
  "lastError"         TEXT,
  CONSTRAINT "ProductChannelBlock_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ProductChannelBlock_channel_endedAt_idx" ON "ProductChannelBlock" ("channel", "endedAt");

ALTER TABLE "ProductChannelBlock" ENABLE ROW LEVEL SECURITY;
