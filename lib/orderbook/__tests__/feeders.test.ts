import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: async () => ({ data: null }) }));
vi.mock("@/galaxus/warehouse/shipmentLineCoverage", () => ({
  computeShipmentCoverageForOrders: () => ({}),
  loadDelrShipmentIdsForOrders: async () => new Set(),
  loadShipmentItemsForOrders: async () => [],
}));

import { otherSupplier, supplyFromLink, type PurchaseLink } from "../feeders/common";
import { decathlonUnits, type DecathlonOrderNode } from "../feeders/decathlon";
import { galaxusUnits, type GalaxusOrderNode } from "../feeders/galaxus";
import { removedUnits, shopifyUnits, type ShopOrderNode } from "../feeders/shopify";
import type { UnitObservation } from "../types";

const states = (o: UnitObservation[]) => o.map((u) => `${u.unitIndex}:${u.channelState}:${u.supply.stage}`);

describe("where the pair of a unit stands", () => {
  const link = (patch: Partial<PurchaseLink> = {}): PurchaseLink => ({ stockxStatus: "AC_SHIPPED", matchType: null, stockxOrderNumber: "03-ABC", tracking: "1Z999", eta: new Date("2026-12-10T00:00:00Z"), ...patch });
  it("reads the purchase statuses seen on real lines", () => {
    expect(supplyFromLink(null).stage).toBe("NONE");
    expect(supplyFromLink(link())).toMatchObject({ stage: "IN_TRANSIT", supplierName: "STOCKX", tracking: "1Z999", supplierRef: "03-ABC" });
    expect(supplyFromLink(link({ tracking: null }))).toMatchObject({ stage: "BOUGHT", eta: new Date("2026-12-10T00:00:00Z") });
    // Received by the checker is not received by us.
    expect(supplyFromLink(link({ stockxStatus: "AC_RECEIVED" })).stage).toBe("IN_TRANSIT");
    expect(supplyFromLink(link({ stockxOrderNumber: "GOAT-789", stockxStatus: "SHIPPED" }))).toMatchObject({ stage: "IN_TRANSIT", supplierName: "GOAT", supplierRef: "GOAT-789" });
    expect(supplyFromLink(link({ stockxOrderNumber: "GOAT-789", stockxStatus: "CANCELLED" })).stage).toBe("CANCELLED");
    expect(supplyFromLink(link({ stockxStatus: "BUYER_RECEIVED" }))).toMatchObject({ stage: "ARRIVED", tracking: "1Z999", eta: null });
    expect(supplyFromLink(link({ stockxStatus: "CANCELLED" }))).toMatchObject({ stage: "CANCELLED", supplierRef: "03-ABC" });
    for (const status of ["PHYSICAL_STOCK", "LOCAL_STOCK", "MANUAL", "ESSENTIAL_STOCK"]) {
      expect(supplyFromLink(link({ stockxStatus: status }))).toMatchObject({ stage: "IN_STOCK", tracking: null, supplierRef: null });
    }
  });
  it("names another supplier, never for a StockX offer", () => {
    expect(otherSupplier({ providerKey: "NER_0195", supplierPid: null, supplierVariantId: null })).toBe("NER");
    expect(otherSupplier({ providerKey: "STX_0195", supplierPid: null, supplierVariantId: null })).toBeNull();
    expect(otherSupplier({ providerKey: null, supplierPid: "abc", supplierVariantId: "stx_1" })).toBeNull();
  });
});

// ───────────────────────────── Shopify ─────────────────────────────

const item = (id: string, patch: Partial<ShopOrderNode["lineItems"]["nodes"][number]> = {}): ShopOrderNode["lineItems"]["nodes"][number] => ({
  id,
  title: "Modèle",
  variantTitle: "EU 42",
  sku: "ABC",
  currentQuantity: 1,
  unfulfilledQuantity: 1,
  requiresShipping: true,
  image: null,
  variant: { barcode: "0195866123456" },
  customAttributes: [],
  lineItemGroup: null,
  ...patch,
});

const order = (patch: Partial<ShopOrderNode> = {}): ShopOrderNode => ({
  id: "gid://shopify/Order/1",
  name: "#1001",
  createdAt: "2026-12-05T10:00:00Z",
  cancelledAt: null,
  displayFinancialStatus: "PAID",
  displayFulfillmentStatus: "UNFULFILLED",
  shippingAddress: { name: "Client", countryCodeV2: "CH" },
  shippingLines: { nodes: [{ title: "Express", isRemoved: false }] },
  fulfillments: [],
  lineItems: { nodes: [item("L1")] },
  ...patch,
});

describe("the shop's units", () => {
  const link: PurchaseLink = { stockxStatus: "AC_SHIPPED", matchType: null, stockxOrderNumber: "03-X", tracking: null, eta: null };
  it("takes what left as the first units, gives the purchase to the first unit still open", () => {
    const o = order({ fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "99.00.1" }] }], lineItems: { nodes: [item("L1", { currentQuantity: 3, unfulfilledQuantity: 2 })] } });
    const units = shopifyUnits([o], new Map([["L1", link]]));
    expect(states(units)).toEqual(["0:CONFIRMED:NONE", "1:OPEN:BOUGHT", "2:OPEN:NONE"]);
    expect(units[0]).toMatchObject({ channel: "SHOPIFY", orderRef: "#1001", lineRef: "L1", gtin: "0195866123456", express: true, countryCode: "CH", outTracking: "99.00.1" });
    expect(units[1].outTracking).toBeNull();
  });
  it("a parcel holding the second pair leaves the first one open, with its purchase", () => {
    const o = order({ lineItems: { nodes: [item("L1", { currentQuantity: 2, unfulfilledQuantity: 1 })] } });
    expect(states(shopifyUnits([o], new Map([["L1", link]]), new Map([["L1", [1]]])))).toEqual(["0:OPEN:BOUGHT", "1:CONFIRMED:NONE"]);
  });
  it("cancels the units of a dead order, drops services and lines that do not ship", () => {
    const dead = order({ cancelledAt: "2026-12-06T00:00:00Z", lineItems: { nodes: [item("L1"), item("L2", { title: "Protection du colis" }), item("L3", { requiresShipping: false })] } });
    const units = shopifyUnits([dead], new Map());
    expect(states(units)).toEqual(["0:CANCELLED:NONE"]);
    expect(units[0].channelNote).toContain("annulée");
    expect(shopifyUnits([order({ displayFinancialStatus: "REFUNDED" })], new Map())[0].channelNote).toContain("remboursée");
  });
  it("drops what is left of an order a person archived in the shop, keeps what already left", () => {
    const archived = order({ closed: true, fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "99.00.1" }] }], lineItems: { nodes: [item("L1", { currentQuantity: 2, unfulfilledQuantity: 1 })] } });
    const units = shopifyUnits([archived], new Map());
    expect(states(units)).toEqual(["0:CONFIRMED:NONE", "1:CANCELLED:NONE"]);
    expect(units[1].channelNote).toBe("Commande archivée dans Shopify sans expédition.");
    expect(states(shopifyUnits([order({ closed: false })], new Map()))).toEqual(["0:OPEN:NONE"]);
  });
  it("cancels the units of a line the shop no longer has", () => {
    const o = order({ lineItems: { nodes: [item("L1", { currentQuantity: 1, unfulfilledQuantity: 1 })] } });
    const seen = shopifyUnits([o], new Map());
    const removed = removedUnits(
      [
        { lineRef: "L1", unitIndex: 0 },
        { lineRef: "L1", unitIndex: 1 },
        { lineRef: "L9", unitIndex: 0 },
      ],
      seen,
      new Map([[o.id, o]]),
      new Map([
        ["L1", { orderKey: o.id }],
        ["L9", { orderKey: "gid://shopify/Order/9" }],
      ])
    );
    expect(removed.map((u) => [u.lineRef, u.unitIndex, u.channelState])).toEqual([["L1", 1, "CANCELLED"]]);
    expect(removed[0].channelNote).toContain("retiré");
  });
  it("cancels the units of a refunded or cancelled order whose lines all fell to 0 (#8012, #8137)", () => {
    const known = (lineRef: string, unitIndex = 0) => ({
      lineRef,
      unitIndex,
      unit: { orderRef: "#8137", orderKey: "gid://shopify/Order/1", channelOrderId: "1", productName: "Modèle", sizeLabel: "44 2/3", gtin: null, sku: null, imageUrl: null, customerName: null, countryCode: "CH", express: false, orderedAt: new Date("2026-12-10T00:00:00Z") },
    });
    const refunded = order({ cancelledAt: "2026-12-20T13:39:28Z", closed: true, displayFinancialStatus: "REFUNDED", lineItems: { nodes: [item("L1", { currentQuantity: 0, unfulfilledQuantity: 0 })] } });
    const seen = shopifyUnits([refunded], new Map());
    expect(seen).toEqual([]);
    const lines = new Map([["L1", { orderKey: refunded.id }]]);
    const removed = removedUnits([known("L1")], seen, new Map([[refunded.id, refunded]]), lines);
    expect(removed.map((u) => [u.channel, u.orderRef, u.lineRef, u.unitIndex, u.channelState, u.channelNote])).toEqual([["SHOPIFY", "#8137", "L1", 0, "CANCELLED", "Commande annulée."]]);
    // A live order whose line was emptied: the article was removed.
    const live = order({ lineItems: { nodes: [item("L1", { currentQuantity: 0, unfulfilledQuantity: 0 })] } });
    expect(removedUnits([known("L1")], [], new Map([[live.id, live]]), new Map([["L1", { orderKey: live.id }]]))[0].channelNote).toContain("retiré");
    // A live order that does not list the line (more lines than read): left as it is.
    expect(removedUnits([known("L7")], [], new Map([[live.id, live]]), new Map([["L7", { orderKey: live.id }]]))).toEqual([]);
    // Without the book's copy of the unit nothing is invented.
    expect(removedUnits([{ lineRef: "L1", unitIndex: 0 }], seen, new Map([[refunded.id, refunded]]), lines)).toEqual([]);
  });
});

// ───────────────────────────── Galaxus ─────────────────────────────

const gLine = (id: string, patch: Partial<GalaxusOrderNode["lines"][number]> = {}): GalaxusOrderNode["lines"][number] => ({
  id,
  productName: "Modèle",
  size: "42",
  gtin: "4066749999999",
  supplierSku: null,
  buyerPid: null,
  supplierPid: "STX_1",
  providerKey: null,
  supplierVariantId: null,
  quantity: 1,
  warehouseMarkedShippedAt: null,
  stockxMatches: [],
  externalBuys: [],
  ...patch,
});

const gOrder = (patch: Partial<GalaxusOrderNode> = {}): GalaxusOrderNode => ({
  id: "g1",
  galaxusOrderId: "G-1",
  orderNumber: "G-1",
  orderDate: new Date("2026-12-05T10:00:00Z"),
  deliveryType: "direct_delivery",
  expressDelivery: true,
  cancelledAt: null,
  archivedAt: null,
  recipientName: "Client",
  customerName: null,
  recipientCountryCode: "CH",
  customerCountryCode: null,
  lines: [gLine("L1")],
  ...patch,
});

describe("Galaxus units", () => {
  it("shipped first, then in a parcel being prepared, then waiting with its own purchase", () => {
    const o = gOrder({
      lines: [
        gLine("L1", {
          quantity: 3,
          stockxMatches: [{ unitIndex: 2, stockxOrderNumber: "03-C", stockxStatus: "AC_SHIPPED", matchType: null, stockxAwb: "1ZC", stockxEstimatedDelivery: null, stockxLatestEstimatedDelivery: null }],
        }),
      ],
    });
    const units = galaxusUnits(o, { L1: { ordered: 3, shipped: 1, reserved: 1, remaining: 1 } }, [], "99.00.7");
    expect(states(units)).toEqual(["0:CONFIRMED:NONE", "1:LABELLED:NONE", "2:OPEN:IN_TRANSIT"]);
    expect(units[0]).toMatchObject({ channel: "GALAXUS_DIRECT", outTracking: "99.00.7", express: true });
    expect(units[2].supply).toMatchObject({ supplierRef: "03-C", tracking: "1ZC" });
  });
  it("counts what left on the pair the desk sent, the others stay to ship (219344654: 3 ordered, 2 taken out of the carton, 1 sent)", () => {
    const o = gOrder({ deliveryType: "warehouse_delivery", lines: [gLine("L1", { quantity: 3 })] });
    const sent = (shipped: number, reserved = 0) => ({ L1: { ordered: 3, shipped, reserved, remaining: 3 - shipped - reserved } });
    expect(states(galaxusUnits(o, sent(1), [], null, new Map(), new Map([["L1", [1]]])))).toEqual(["0:OPEN:NONE", "1:CONFIRMED:NONE", "2:OPEN:NONE"]);
    expect(states(galaxusUnits(o, sent(1, 1), [], null, new Map(), new Map([["L1", [2, 1]]])))).toEqual(["0:OPEN:NONE", "1:LABELLED:NONE", "2:CONFIRMED:NONE"]);
    // One more left than the desk saw: the first of the others.
    expect(states(galaxusUnits(o, sent(2), [], null, new Map(), new Map([["L1", [2]]])))).toEqual(["0:CONFIRMED:NONE", "1:OPEN:NONE", "2:CONFIRMED:NONE"]);
  });
  it("uses a spare StockX purchase of the same barcode, an outside purchase, or names the other supplier", () => {
    const o = gOrder({
      deliveryType: "warehouse_delivery",
      lines: [
        gLine("L1", { quantity: 2, externalBuys: [{ unitIndex: 1, supplierOrderNumber: "N-1", trackingNumber: null, etaMax: null }], providerKey: "NER_1", supplierPid: null }),
        gLine("L2", { gtin: "0000000000001", providerKey: "NER_2", supplierPid: null }),
      ],
    });
    const units = galaxusUnits(o, {}, [{ galaxusOrderId: "G-1", gtin: "4066749999999", stockxOrderNumber: "03-S", awb: "1ZS", etaMax: null }], null);
    expect(states(units)).toEqual(["0:OPEN:IN_TRANSIT", "1:OPEN:BOUGHT", "0:OPEN:OTHER_SUPPLIER"]);
    expect(units[0]).toMatchObject({ channel: "GALAXUS_WAREHOUSE", supply: { supplierRef: "03-S" } });
    expect(units[1].supply).toMatchObject({ supplierName: "NER", supplierRef: "N-1" });
    expect(units[2].supply.supplierName).toBe("NER");
  });
  it("cancels with the order, confirms a line marked shipped, cancels what an archived order never shipped", () => {
    expect(states(galaxusUnits(gOrder({ cancelledAt: new Date() }), {}, [], null))).toEqual(["0:CANCELLED:NONE"]);
    expect(galaxusUnits(gOrder({ lines: [gLine("L1", { warehouseMarkedShippedAt: new Date() })] }), {}, [], null)[0]).toMatchObject({ channelState: "CONFIRMED", channelNote: expect.stringContaining("marquée") });
    const archived = galaxusUnits(gOrder({ archivedAt: new Date(), lines: [gLine("L1", { quantity: 2 })] }), { L1: { ordered: 2, shipped: 1, reserved: 0, remaining: 1 } }, [], null);
    expect(states(archived)).toEqual(["0:CONFIRMED:NONE", "1:CANCELLED:NONE"]);
    // A parcel being prepared is not cancelled by the archive flag.
    const preparing = galaxusUnits(gOrder({ archivedAt: new Date() }), { L1: { ordered: 1, shipped: 0, reserved: 1, remaining: 0 } }, [], null);
    expect(states(preparing)).toEqual(["0:LABELLED:NONE"]);
  });
  it("cancels what a line closed on the Galaxus side never shipped, keeps what left and the other lines", () => {
    const o = gOrder({
      lines: [
        gLine("L1", { quantity: 2, closedAt: new Date(), closedReason: "Export du portail du 2026-12-09.", stockxMatches: [{ unitIndex: 1, stockxOrderNumber: "03-X", stockxStatus: "CANCELLED", matchType: null, stockxAwb: null, stockxEstimatedDelivery: null, stockxLatestEstimatedDelivery: null }] }),
        gLine("L2"),
      ],
    });
    const units = galaxusUnits(o, { L1: { ordered: 2, shipped: 1, reserved: 0, remaining: 1 } }, [], "99.00.7");
    expect(states(units)).toEqual(["0:CONFIRMED:NONE", "1:CANCELLED:NONE", "0:OPEN:NONE"]);
    expect(units[1].channelNote).toBe("Position fermée côté Galaxus. Export du portail du 2026-12-09.");
  });
});

describe("Galaxus cancellations read in the EDI files", () => {
  const bought = { unitIndex: 0, stockxOrderNumber: "03-B", stockxStatus: "AC_SHIPPED", matchType: null, stockxAwb: null, stockxEstimatedDelivery: null, stockxLatestEstimatedDelivery: null };
  it("drops every unit not shipped once we confirmed the cancellation (CANR), bought or not", () => {
    const o = gOrder({ cancelConfirmedAt: new Date(), lines: [gLine("L1", { quantity: 2, stockxMatches: [{ ...bought, unitIndex: 1 }] }), gLine("L2")] });
    const units = galaxusUnits(o, { L1: { ordered: 2, shipped: 1, reserved: 0, remaining: 1 } }, [], "99.00.7");
    expect(states(units)).toEqual(["0:CONFIRMED:NONE", "1:CANCELLED:NONE", "0:CANCELLED:NONE"]);
    expect(units[1].channelNote).toBe("Annulation confirmée à Galaxus (CANR).");
  });
  it("on a request from Galaxus (CANP), drops what is not bought and leaves a bought pair to a person", () => {
    const o = gOrder({ cancelRequestedAt: new Date(), lines: [gLine("L1", { stockxMatches: [bought] }), gLine("L2"), gLine("L3", { stockxMatches: [{ ...bought, stockxStatus: "CANCELLED" }] })] });
    const units = galaxusUnits(o, {}, [], null);
    expect(states(units)).toEqual(["0:OPEN:BOUGHT", "0:CANCELLED:NONE", "0:CANCELLED:NONE"]);
    expect(units[1].channelNote).toBe("Annulation demandée par Galaxus (CANP).");
  });
  it("changes nothing without either message", () => {
    expect(states(galaxusUnits(gOrder({ cancelConfirmedAt: null, cancelRequestedAt: null }), {}, [], null))).toEqual(["0:OPEN:NONE"]);
  });
});

// ───────────────────────────── Decathlon ─────────────────────────────

const dOrder = (state: string, patch: Partial<DecathlonOrderNode> = {}, line: Partial<DecathlonOrderNode["lines"][number]> = {}): DecathlonOrderNode => ({
  id: "d1",
  orderId: "D-1",
  orderNumber: null,
  orderDate: new Date("2026-12-05T10:00:00Z"),
  orderState: state,
  recipientName: "Client",
  customerName: null,
  recipientCountryCode: "FR",
  customerCountryCode: null,
  lines: [{ id: "DL1", productTitle: "Modèle", size: "42", gtin: "4066749999999", supplierSku: null, offerSku: "SKU", quantity: 1, shipmentLines: [], stockxMatch: null, ...line }],
  ...patch,
});

describe("Decathlon units", () => {
  it("reads parcels sent, parcels being prepared and the purchase of the first open unit", () => {
    const units = decathlonUnits(
      dOrder("SHIPPING", {}, {
        quantity: 3,
        shipmentLines: [
          { quantity: 1, shipment: { shippedAt: new Date(), trackingNumber: "99.00.3" } },
          { quantity: 1, shipment: { shippedAt: null, trackingNumber: null } },
        ],
        stockxMatch: { stockxOrderNumber: "03-D", stockxStatus: "AC_SHIPPED", matchType: null, stockxAwb: null, stockxEstimatedDelivery: null, stockxLatestEstimatedDelivery: null },
      })
    );
    expect(states(units)).toEqual(["0:CONFIRMED:NONE", "1:LABELLED:BOUGHT", "2:OPEN:NONE"]);
    expect(units[0]).toMatchObject({ channel: "DECATHLON", orderRef: "D-1", countryCode: "FR", outTracking: "99.00.3" });
  });
  it("counts what left on the pair the desk sent", () => {
    const o = dOrder("SHIPPING", {}, { quantity: 2, shipmentLines: [{ quantity: 1, shipment: { shippedAt: new Date(), trackingNumber: "99.1" } }] });
    expect(states(decathlonUnits(o))).toEqual(["0:CONFIRMED:NONE", "1:OPEN:NONE"]);
    expect(states(decathlonUnits(o, undefined, new Map([["DL1", [1]]])))).toEqual(["0:OPEN:NONE", "1:CONFIRMED:NONE"]);
  });
  it("confirms what the marketplace says left, cancels what it dropped, ignores what is not ours yet", () => {
    expect(states(decathlonUnits(dOrder("RECEIVED")))).toEqual(["0:CONFIRMED:NONE"]);
    expect(states(decathlonUnits(dOrder("CANCELED")))).toEqual(["0:CANCELLED:NONE"]);
    expect(decathlonUnits(dOrder("WAITING_ACCEPTANCE"))).toEqual([]);
    expect(decathlonUnits(dOrder("CLOSED"))).toEqual([]);
    expect(states(decathlonUnits(dOrder("CLOSED"), () => true))).toEqual(["0:CONFIRMED:NONE"]);
  });
});
