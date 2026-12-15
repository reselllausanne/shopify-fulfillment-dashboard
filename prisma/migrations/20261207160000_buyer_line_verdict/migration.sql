-- One row per buyer decision (Shopify line, Galaxus unit, rebuy, queue skip), written by the
-- unified StockX buyer. The ops console reads the last verdict per lineKey to explain why a
-- line is not bought and with which live prices (docs/OPS-CONSOLE-SPEC.md §0.10 B).
CREATE TABLE "BuyerLineVerdict" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "orderRef" TEXT NOT NULL,
    "lineKey" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "detail" TEXT,
    "express" BOOLEAN NOT NULL DEFAULT false,
    "title" TEXT,
    "sellChf" DECIMAL(10,2),
    "liveLanes" JSONB,
    "cheapestChf" DECIMAL(10,2),
    "chosenLane" TEXT,
    "pageTotalChf" DECIMAL(10,2),
    "stockxOrderNumber" TEXT,
    "source" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BuyerLineVerdict_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BuyerLineVerdict_lineKey_decidedAt_idx" ON "BuyerLineVerdict"("lineKey", "decidedAt");
CREATE INDEX "BuyerLineVerdict_status_decidedAt_idx" ON "BuyerLineVerdict"("status", "decidedAt");
CREATE INDEX "BuyerLineVerdict_orderRef_idx" ON "BuyerLineVerdict"("orderRef");
CREATE INDEX "BuyerLineVerdict_decidedAt_idx" ON "BuyerLineVerdict"("decidedAt");
