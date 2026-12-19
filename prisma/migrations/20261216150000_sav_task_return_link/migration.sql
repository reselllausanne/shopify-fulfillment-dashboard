-- A customer-service task opened by a return parcel now points at the return file it came from (MarketplaceReturn.id),
-- so the warehouse scan, the task and the refund from the SAV sheet are one thread.
ALTER TABLE "SavTask" ADD COLUMN "marketplaceReturnId" TEXT;
CREATE INDEX "SavTask_marketplaceReturnId_idx" ON "SavTask"("marketplaceReturnId");
