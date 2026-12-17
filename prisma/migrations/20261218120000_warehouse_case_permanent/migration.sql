-- A box is permanent and can be created with a single piece; its content changes afterwards (refills, sales).
ALTER TABLE "WarehouseCase" DROP CONSTRAINT IF EXISTS "WarehouseCase_qty_check";
ALTER TABLE "WarehouseCase" ADD CONSTRAINT "WarehouseCase_qty_check" CHECK ("initialQty" BETWEEN 1 AND 200);
