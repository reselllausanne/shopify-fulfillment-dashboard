-- W-54: adds the CROCS family (Crocs come in bags and have their own levels). Additive: no level or item changes here.
ALTER TABLE "WarehouseLocation" DROP CONSTRAINT IF EXISTS "WarehouseLocation_productFamily_check";
ALTER TABLE "WarehouseLocation" ADD CONSTRAINT "WarehouseLocation_productFamily_check" CHECK ("productFamily" IN ('SHOES', 'CROCS', 'APPAREL', 'POKEMON', 'GOODS', 'BOXES'));
ALTER TABLE "WarehouseItem" DROP CONSTRAINT IF EXISTS "WarehouseItem_productFamily_check";
ALTER TABLE "WarehouseItem" ADD CONSTRAINT "WarehouseItem_productFamily_check" CHECK ("productFamily" IS NULL OR "productFamily" IN ('SHOES', 'CROCS', 'APPAREL', 'POKEMON', 'GOODS'));
