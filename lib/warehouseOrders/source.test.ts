import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/scanInStockQueue", () => ({ listInStockShipQueue: async () => [] }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: async () => ({ data: null }) }));
vi.mock("@/galaxus/warehouse/shipmentLineCoverage", () => ({
  computeShipmentCoverageForOrders: () => ({}),
  loadDelrShipmentIdsForOrders: async () => new Set(),
  loadShipmentItemsForOrders: async () => [],
}));

import { decideGalaxusLineFate, decideShopifyLineFate, toSaleLine, decideDecathlonLineFate } from "./source";

const day = new Date("2026-12-01T10:00:00Z");
const galaxus = (patch: Partial<Parameters<typeof decideGalaxusLineFate>[0]> = {}) =>
  decideGalaxusLineFate({ orderCancelledAt: null, orderArchivedAt: null, markedShippedAt: null, ordered: 1, shipped: 0, reserved: 0, ...patch });
const shopify = (patch: Partial<Parameters<typeof decideShopifyLineFate>[0]> = {}) =>
  decideShopifyLineFate({ mirror: { cancelledAt: null, financialStatus: "PAID" }, hasShipmentRecord: false, live: null, ...patch });
const live = (line?: { currentQuantity: number | null; unfulfilledQuantity: number | null }, patch: { cancelled?: boolean; fulfilled?: boolean } = {}) => ({
  cancelled: false,
  fulfilled: false,
  allLinesLoaded: true,
  line,
  ...patch,
});

describe("order line → sale line", () => {
  it("keeps the references a person and the channel use, and a scannable GTIN only", () => {
    const base = {
      id: "sh:1",
      channel: "shopify" as const,
      orderDbId: "6001",
      orderLabel: "#8043",
      lineId: "9001",
      gtin: "0195866137462",
      productName: "Paire",
      size: "42",
      remaining: 0,
      stockQty: 1,
      locationName: "Bussigny",
      customerName: "A B",
      orderDate: day.toISOString(),
      localMatch: true,
      express: true,
    };
    expect(toSaleLine(base)).toMatchObject({ channel: "SHOPIFY", orderRef: "#8043", orderKey: "6001", lineRef: "9001", gtin: "0195866137462", openQuantity: 1, express: true });
    // A SKU used as scan code is not a GTIN: no pair can answer to it.
    expect(toSaleLine({ ...base, gtin: "DZ5485-612-42" }).gtin).toBeNull();
    expect(toSaleLine({ ...base, channel: "galaxus_direct", remaining: 2 })).toMatchObject({ channel: "GALAXUS_DIRECT", openQuantity: 2 });
  });
});

describe("what became of a Galaxus line", () => {
  it("has no answer while nothing says the parcel left or the order died", () => {
    expect(galaxus()).toBeNull();
    // A shipment in preparation is not a departure.
    expect(galaxus({ reserved: 1 })).toBeNull();
    expect(galaxus({ reserved: 1, markedShippedAt: day })).toBeNull();
    expect(galaxus({ reserved: 1, orderArchivedAt: day })).toBeNull();
  });
  it("is shipped once every unit is in a finalised shipment, even on an order cancelled later", () => {
    expect(galaxus({ shipped: 1 })?.fate).toBe("SHIPPED");
    expect(galaxus({ shipped: 1, orderCancelledAt: day })?.fate).toBe("SHIPPED");
    expect(galaxus({ ordered: 2, shipped: 1 })).toBeNull();
    expect(galaxus({ markedShippedAt: day })?.fate).toBe("SHIPPED");
  });
  it("is cancelled with the order, or when the order is archived without this line", () => {
    expect(galaxus({ orderCancelledAt: day })?.fate).toBe("CANCELLED");
    expect(galaxus({ orderArchivedAt: day })?.fate).toBe("CANCELLED");
    expect(galaxus({ ordered: 2, shipped: 1, orderArchivedAt: day })?.fate).toBe("CANCELLED");
  });
});

describe("what became of a Shopify line", () => {
  it("has no answer without evidence", () => {
    expect(shopify()).toBeNull();
    expect(shopify({ live: live({ currentQuantity: 1, unfulfilledQuantity: 1 }) })).toBeNull();
    // Refunded but a parcel was recorded: it may be a return, the live state decides.
    expect(shopify({ mirror: { cancelledAt: null, financialStatus: "REFUNDED" }, hasShipmentRecord: true })).toBeNull();
    // The line is not on the loaded page and the order is not fully shipped.
    expect(shopify({ live: live(undefined) })).toBeNull();
  });
  it("is shipped when the line is still on the order with nothing left to send", () => {
    expect(shopify({ live: live({ currentQuantity: 1, unfulfilledQuantity: 0 }) })?.fate).toBe("SHIPPED");
    expect(shopify({ live: live({ currentQuantity: 1, unfulfilledQuantity: 0 }, { cancelled: true }) })?.fate).toBe("SHIPPED");
    expect(shopify({ live: live(undefined, { fulfilled: true }) })?.fate).toBe("SHIPPED");
  });
  it("is cancelled with the order, when the article was removed, or refunded with no parcel", () => {
    expect(shopify({ mirror: { cancelledAt: day, financialStatus: "PAID" } })?.fate).toBe("CANCELLED");
    expect(shopify({ live: live({ currentQuantity: 1, unfulfilledQuantity: 1 }, { cancelled: true }) })?.fate).toBe("CANCELLED");
    expect(shopify({ live: live({ currentQuantity: 0, unfulfilledQuantity: 0 }) })?.fate).toBe("CANCELLED");
    expect(shopify({ mirror: { cancelledAt: null, financialStatus: "REFUNDED" } })?.fate).toBe("CANCELLED");
  });
});

describe("what became of a Decathlon line", () => {
  it("says shipped or cancelled only when it is sure", () => {
    expect(decideDecathlonLineFate({ orderState: "SHIPPING", ordered: 1, shipped: 1 })?.fate).toBe("SHIPPED");
    expect(decideDecathlonLineFate({ orderState: "RECEIVED", ordered: 1, shipped: 0 })?.fate).toBe("SHIPPED");
    expect(decideDecathlonLineFate({ orderState: "CANCELED", ordered: 1, shipped: 0 })?.fate).toBe("CANCELLED");
    expect(decideDecathlonLineFate({ orderState: "SHIPPING", ordered: 2, shipped: 1 })).toBeNull();
    expect(decideDecathlonLineFate({ orderState: "CLOSED", ordered: 1, shipped: 0 })).toBeNull();
  });
});
