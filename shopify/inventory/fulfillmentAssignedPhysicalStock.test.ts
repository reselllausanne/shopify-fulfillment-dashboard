import { describe, expect, it } from "vitest";
import { buildPhysicalStockFromFulfillmentOrders } from "@/shopify/inventory/fulfillmentAssignedPhysicalStock";

describe("buildPhysicalStockFromFulfillmentOrders", () => {
  it("marks only the line assigned to a physical location as in stock", () => {
    const stock = buildPhysicalStockFromFulfillmentOrders([
      {
        status: "OPEN",
        assignedLocation: {
          location: {
            id: "gid://shopify/Location/111267971458",
            name: "Warehouse Bussigny",
          },
        },
        lineItems: {
          nodes: [
            {
              lineItem: { id: "gid://shopify/LineItem/bussigny" },
              remainingQuantity: 1,
            },
          ],
        },
      },
      {
        status: "OPEN",
        assignedLocation: {
          location: {
            id: "gid://shopify/Location/72553660705",
            name: "Website stock",
          },
        },
        lineItems: {
          nodes: [
            {
              lineItem: { id: "gid://shopify/LineItem/dropship" },
              remainingQuantity: 1,
            },
          ],
        },
      },
    ]);

    expect(stock.get("gid://shopify/LineItem/bussigny")).toEqual({
      qty: 1,
      locationName: "Warehouse Bussigny",
      locationId: "gid://shopify/Location/111267971458",
    });
    expect(stock.has("gid://shopify/LineItem/dropship")).toBe(false);
  });
});
