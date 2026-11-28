-- The depositor sets his own prices. Two new sources: typed by hand (PARTNER) or aligned to the market (PARTNER_MARKET).
ALTER TABLE "WarehouseUnitPrice" DROP CONSTRAINT "WarehouseUnitPrice_source_check";
ALTER TABLE "WarehouseUnitPrice" ADD CONSTRAINT "WarehouseUnitPrice_source_check" CHECK ("source" IN ('MANUAL','STOCKX_BUYNOW_FACTOR','PARTNER','PARTNER_MARKET'));
