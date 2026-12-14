-- Station queue prints the shipping routes' ready-made PDFs: SHIPPING (carrier / SSCC labels) and DOCUMENT (A4 delivery notes).
ALTER TABLE "WarehouseStationRoute" DROP CONSTRAINT IF EXISTS "WarehouseStationRoute_kind_check";
ALTER TABLE "WarehouseStationRoute" ADD CONSTRAINT "WarehouseStationRoute_kind_check" CHECK ("labelKind" IN ('PAIR','LOCATION','PARCEL','SHIPPING','RETURN','DOCUMENT'));
ALTER TABLE "WarehousePrintJob" DROP CONSTRAINT IF EXISTS "WarehousePrintJob_kind_check";
ALTER TABLE "WarehousePrintJob" ADD CONSTRAINT "WarehousePrintJob_kind_check" CHECK ("labelKind" IN ('PAIR','LOCATION','TEST','SHIPPING','DOCUMENT'));
