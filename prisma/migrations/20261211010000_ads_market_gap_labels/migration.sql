-- Market-gap labeler ledger (additive, idempotent). Only market-gap:apply writes it; the
-- plan reads it to undo nothing but the labels the job set itself.

CREATE TABLE IF NOT EXISTS "public"."ads_market_gap_labels" (
  "id" TEXT NOT NULL,
  "offer_id" TEXT NOT NULL,
  "content_language" TEXT NOT NULL,
  "feed_label" TEXT NOT NULL,
  "label_index" INTEGER NOT NULL,
  "label_value" TEXT NOT NULL,
  "bucket" TEXT NOT NULL,
  "reasons" TEXT NOT NULL DEFAULT '',
  "plan_hash" TEXT NOT NULL,
  "data_source" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "applied_at" TIMESTAMPTZ(3),
  "removed_at" TIMESTAMPTZ(3),
  "last_error" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "ads_market_gap_labels_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ads_market_gap_labels_key"
  ON "public"."ads_market_gap_labels" ("offer_id", "content_language", "feed_label", "label_index");

CREATE INDEX IF NOT EXISTS "ads_market_gap_labels_status_idx"
  ON "public"."ads_market_gap_labels" ("status");
