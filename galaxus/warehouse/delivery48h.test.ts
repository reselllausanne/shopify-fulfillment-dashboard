import { describe, expect, it } from "vitest";
import {
  GALAXUS_48H_ROUTE_ENABLED,
  GALAXUS_DELIVERY_ROUTE_48H,
  GALAXUS_WAREHOUSE_COUNTRY_CH,
  GALAXUS_DEFAULT_DELIVERY_ROUTE_ID,
  galaxusDeliveryRouteIdForBussignyQty,
  galaxusStockWarehouseFields,
  isGalaxus48hShipLocation,
} from "@/galaxus/warehouse/delivery48h";

describe("galaxus 48h Bussigny warehouse", () => {
  it("keeps Bussigny qty but does not promise the 48h route while it is off", () => {
    expect(GALAXUS_48H_ROUTE_ENABLED).toBe(false);
    expect(galaxusStockWarehouseFields(2)).toEqual({
      warehouseCountry: GALAXUS_WAREHOUSE_COUNTRY_CH,
      warehouseId: "",
      deliveryRouteId: "",
      ship48h: true,
      quantity: 2,
    });
  });

  it("keeps Switzerland and the default route when Bussigny is empty", () => {
    expect(galaxusStockWarehouseFields(0)).toEqual({
      warehouseCountry: "Switzerland",
      warehouseId: "",
      deliveryRouteId: "",
      ship48h: false,
      quantity: null,
    });
  });

  it("price file route: 48h only for Bussigny qty > 0, default for everything else", () => {
    expect(galaxusDeliveryRouteIdForBussignyQty(1)).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusDeliveryRouteIdForBussignyQty(0)).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusDeliveryRouteIdForBussignyQty(-3)).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusDeliveryRouteIdForBussignyQty(Number.NaN)).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusDeliveryRouteIdForBussignyQty(undefined as unknown as number)).toBe(
      GALAXUS_DEFAULT_DELIVERY_ROUTE_ID
    );
  });

  it("allowlisted GTINs use the 48h route (price + stock) while the global switch is off", () => {
    expect(GALAXUS_48H_ROUTE_ENABLED).toBe(false);
    expect(galaxusDeliveryRouteIdForBussignyQty(5, "191448430914")).toBe(GALAXUS_DELIVERY_ROUTE_48H);
    expect(galaxusDeliveryRouteIdForBussignyQty(1, "0623555527589")).toBe(GALAXUS_DELIVERY_ROUTE_48H);
    expect(galaxusDeliveryRouteIdForBussignyQty(0, "191448430914")).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusDeliveryRouteIdForBussignyQty(5, "123456789012")).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusDeliveryRouteIdForBussignyQty(5)).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusStockWarehouseFields(15, "887791072221").deliveryRouteId).toBe(GALAXUS_DELIVERY_ROUTE_48H);
    expect(galaxusStockWarehouseFields(15, "999").deliveryRouteId).toBe("");
  });

  it("pairs counted in the warehouse module take the 48h route while the global switch is off", () => {
    expect(GALAXUS_48H_ROUTE_ENABLED).toBe(false);
    expect(galaxusDeliveryRouteIdForBussignyQty(2, "123456789012", { scannedInWarehouse: true })).toBe(GALAXUS_DELIVERY_ROUTE_48H);
    expect(galaxusDeliveryRouteIdForBussignyQty(0, "123456789012", { scannedInWarehouse: true })).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusDeliveryRouteIdForBussignyQty(2, "123456789012", { scannedInWarehouse: false })).toBe(GALAXUS_DEFAULT_DELIVERY_ROUTE_ID);
    expect(galaxusStockWarehouseFields(3, "123456789012", { scannedInWarehouse: true })).toEqual({
      warehouseCountry: GALAXUS_WAREHOUSE_COUNTRY_CH,
      warehouseId: "",
      deliveryRouteId: GALAXUS_DELIVERY_ROUTE_48H,
      ship48h: true,
      quantity: 3,
    });
  });

  it("flags Bussigny by id or name, not other shops", () => {
    expect(
      isGalaxus48hShipLocation({
        locationId: "gid://shopify/Location/111267971458",
        locationName: "Warehouse Bussigny",
      })
    ).toBe(true);
    expect(isGalaxus48hShipLocation({ locationName: "1 · Warehouse Bussigny" })).toBe(true);
    expect(isGalaxus48hShipLocation({ locationName: "THE LAB CONCEPT STORE" })).toBe(false);
    expect(isGalaxus48hShipLocation(null)).toBe(false);
  });
});
