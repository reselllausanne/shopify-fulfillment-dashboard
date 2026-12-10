-- Automatic pricing rule of a depositor for one variant: "stay CHF x (or x %) under the lowest market price, never below my minimum".
CREATE TABLE "WarehousePricingRule" (
  "id" TEXT NOT NULL,
  "partnerId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "mode" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "floor" DECIMAL(10,2) NOT NULL,
  "lastAppliedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WarehousePricingRule_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WarehousePricingRule_partnerId_itemId_key" ON "WarehousePricingRule" ("partnerId", "itemId");
ALTER TABLE "WarehousePricingRule" ADD CONSTRAINT "WarehousePricingRule_mode_check" CHECK ("mode" IN ('UNDERCUT_CHF','UNDERCUT_PCT'));
ALTER TABLE "WarehousePricingRule" ADD CONSTRAINT "WarehousePricingRule_amounts_check" CHECK ("amount" > 0 AND "floor" > 0);
