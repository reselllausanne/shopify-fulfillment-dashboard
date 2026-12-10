-- W-54: rack levels dedicated to a product family; optional manual family on an item. Additive.
ALTER TABLE "WarehouseLocation" ADD COLUMN "productFamily" TEXT NOT NULL DEFAULT 'SHOES';
ALTER TABLE "WarehouseLocation" ADD CONSTRAINT "WarehouseLocation_productFamily_check" CHECK ("productFamily" IN ('SHOES', 'POKEMON', 'GOODS'));
ALTER TABLE "WarehouseItem" ADD COLUMN "productFamily" TEXT;
ALTER TABLE "WarehouseItem" ADD CONSTRAINT "WarehouseItem_productFamily_check" CHECK ("productFamily" IS NULL OR "productFamily" IN ('SHOES', 'POKEMON', 'GOODS'));
