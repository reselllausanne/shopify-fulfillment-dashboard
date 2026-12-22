-- GOAT asks kept by the « À acheter » background fill (lib/orderbook/elsewhereFill.ts) are stored with sourceKind "goat".
ALTER TABLE "PriceObservation" DROP CONSTRAINT IF EXISTS "PriceObservation_sourceKind_check";
ALTER TABLE "PriceObservation" ADD CONSTRAINT "PriceObservation_sourceKind_check"
  CHECK ("sourceKind" IN ('google_shopping','shop_page','store_manual','supplier_csv','goat'));
