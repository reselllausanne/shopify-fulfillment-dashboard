-- Warehouse printers: a third adapter, CUPS_LOCAL = the server itself sends the label PDF to a CUPS queue
-- (`lp`, the way the packing-station auto-print already works). No browser bridge (QZ Tray) in the loop.
-- Additive: existing QZ_TRAY / PDF_MANUAL printers are untouched.
ALTER TABLE "WarehousePrinter" DROP CONSTRAINT "WarehousePrinter_adapter_check";
ALTER TABLE "WarehousePrinter" ADD CONSTRAINT "WarehousePrinter_adapter_check" CHECK ("adapter" IN ('QZ_TRAY','PDF_MANUAL','CUPS_LOCAL'));
