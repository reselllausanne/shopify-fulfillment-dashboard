-- A station or a printer that already printed labels cannot be deleted (the print history and the label
-- registry refer to it): it is RETIRED instead, hidden from the screens, never reusable. One that never
-- printed is deleted for real. RETIRED joins ACTIVE / DISABLED in the status checks; nothing else changes.
ALTER TABLE "WarehouseStation" DROP CONSTRAINT "WarehouseStation_status_check";
ALTER TABLE "WarehouseStation" ADD CONSTRAINT "WarehouseStation_status_check" CHECK ("status" IN ('ACTIVE','DISABLED','RETIRED'));
ALTER TABLE "WarehousePrinter" DROP CONSTRAINT "WarehousePrinter_status_check";
ALTER TABLE "WarehousePrinter" ADD CONSTRAINT "WarehousePrinter_status_check" CHECK ("status" IN ('ACTIVE','DISABLED','RETIRED'));
