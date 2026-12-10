-- Warehouse locations: a free-form storage zone (STORAGE: pallet, floor area, cage, loose shelving) next to
-- the rack levels. It holds pairs durably, like a level, but has no rack coordinates. Additive.
ALTER TABLE "WarehouseLocation" DROP CONSTRAINT "WarehouseLocation_kind_check";
ALTER TABLE "WarehouseLocation" ADD CONSTRAINT "WarehouseLocation_kind_check"
  CHECK ("kind" IN ('SECTOR','ROW','RACK','LEVEL','STORAGE','RECEIVING','CART','PACKING','RETURNS','QUARANTINE'));
ALTER TABLE "WarehouseLocation" DROP CONSTRAINT "WarehouseLocation_holds_check";
ALTER TABLE "WarehouseLocation" ADD CONSTRAINT "WarehouseLocation_holds_check"
  CHECK ("holdsUnits" = ("kind" IN ('LEVEL','STORAGE','RECEIVING','CART','PACKING','RETURNS','QUARANTINE')));
