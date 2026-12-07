-- W-54: adds the APPAREL family.
ALTER TABLE "WarehouseLocation" DROP CONSTRAINT "WarehouseLocation_productFamily_check";
ALTER TABLE "WarehouseLocation" ADD CONSTRAINT "WarehouseLocation_productFamily_check" CHECK ("productFamily" IN ('SHOES', 'APPAREL', 'POKEMON', 'GOODS'));
ALTER TABLE "WarehouseItem" DROP CONSTRAINT "WarehouseItem_productFamily_check";
ALTER TABLE "WarehouseItem" ADD CONSTRAINT "WarehouseItem_productFamily_check" CHECK ("productFamily" IS NULL OR "productFamily" IN ('SHOES', 'APPAREL', 'POKEMON', 'GOODS'));
