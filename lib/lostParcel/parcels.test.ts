import { describe, expect, it, vi } from "vitest";
import {
  listWatchedParcels,
  mergeParcels,
  parcelFromDecathlonShipment,
  parcelFromGalaxusShipment,
  parcelFromShopifyRecord,
  saveShopifyFinalStatus,
  type GalaxusShipmentRow,
  type ParcelDb,
  type ShopifyRecordRow,
  type WatchedParcel,
} from "./parcels";

const shipped = new Date("2026-12-04T15:00:00Z");

const shopifyRow = (over: Partial<ShopifyRecordRow> = {}): ShopifyRecordRow => ({
  id: "rec-6001",
  shopifyOrderId: "gid://shopify/Order/6001",
  shopifyOrderName: "#8101",
  trackingNumber: "996012345612345678",
  trackingUrl: null,
  trackingCompany: "Swiss Post",
  swissPostLabelId: "996012345612345678",
  swissPostBarcode: null,
  swissPostStatus: null,
  labelGeneratedAt: shipped,
  createdAt: new Date("2026-12-04T15:01:00Z"),
  ...over,
});

const galaxusRow = (over: Partial<GalaxusShipmentRow> = {}): GalaxusShipmentRow => ({
  trackingNumber: "99.60.111111.22222222",
  carrierFinal: "SWISS_POST",
  carrierRaw: null,
  shippedAt: shipped,
  order: { galaxusOrderId: "211307283", orderNumber: null, cancelledAt: null, deliveryType: "direct_delivery" },
  ...over,
});

describe("Shopify parcels", () => {
  it("keeps a Swiss Post parcel with the order as SAV writes it and every number the API may know", () => {
    expect(parcelFromShopifyRecord(shopifyRow(), { cancelledAt: null, financialStatus: "PAID" })).toEqual({
      key: "996012345612345678",
      channel: "SHOPIFY",
      orderName: "#8101",
      orderRef: "#8101",
      trackingNumber: "996012345612345678",
      trackingUrl: "https://www.post.ch/swisspost-tracking?formattedParcelCodes=996012345612345678",
      carrier: "Poste suisse",
      shippedAt: shipped,
      mailpieceIds: ["996012345612345678"],
      recordIds: ["rec-6001"],
    });
  });

  it("leaves out cancelled and fully refunded orders, keeps a partial refund", () => {
    expect(parcelFromShopifyRecord(shopifyRow(), { cancelledAt: new Date(), financialStatus: "PAID" })).toBeNull();
    expect(parcelFromShopifyRecord(shopifyRow(), { cancelledAt: null, financialStatus: "REFUNDED" })).toBeNull();
    expect(parcelFromShopifyRecord(shopifyRow(), { cancelledAt: null, financialStatus: "PARTIALLY_REFUNDED" })).not.toBeNull();
    expect(parcelFromShopifyRecord(shopifyRow(), null)).not.toBeNull();
  });

  it("never watches a StockX inbound AWB or a foreign carrier as a customer parcel", () => {
    expect(parcelFromShopifyRecord(shopifyRow({ trackingNumber: "1Z999AA10123456784", trackingCompany: "UPS", swissPostLabelId: null }), null)).toBeNull();
    expect(parcelFromShopifyRecord(shopifyRow({ trackingNumber: "JJD000390007744213", trackingCompany: "DHL", swissPostLabelId: null }), null)).toBeNull();
  });

  it("gives Swiss Post only parcel numbers, never the barcode image of the label", () => {
    const p = parcelFromShopifyRecord(shopifyRow({ swissPostBarcode: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }), null);
    expect(p?.mailpieceIds).toEqual(["996012345612345678"]);
  });

  it("leaves out what the carrier already said is delivered or returned (fair use: never asked again)", () => {
    expect(parcelFromShopifyRecord(shopifyRow({ swissPostStatus: "DELIVERED" }), null)).toBeNull();
    expect(parcelFromShopifyRecord(shopifyRow({ swissPostStatus: "RETURNED" }), null)).toBeNull();
    // The label status the scan station writes there is not a carrier status.
    expect(parcelFromShopifyRecord(shopifyRow({ swissPostStatus: "OK" }), null)).not.toBeNull();
  });

  it("takes the record date when the label date is unknown, and the order id when the name is", () => {
    const p = parcelFromShopifyRecord(shopifyRow({ labelGeneratedAt: null, shopifyOrderName: null, trackingNumber: "99.60.123456.12345678" }), null);
    expect(p?.shippedAt.toISOString()).toBe("2026-12-04T15:01:00.000Z");
    expect(p?.orderName).toBe("gid://shopify/Order/6001");
    expect(parcelFromShopifyRecord(shopifyRow({ shopifyOrderName: null }), { cancelledAt: null, financialStatus: "PAID", orderName: "8102" })?.orderName).toBe("#8102");
    expect(p?.key).toBe("996012345612345678");
    // One number, asked once: the dotted and the compact forms are the same parcel number for Swiss Post.
    expect(p?.mailpieceIds).toEqual(["996012345612345678"]);
  });
});

describe("Galaxus parcels", () => {
  it("tells a direct delivery from a parcel to the Galaxus warehouse", () => {
    expect(parcelFromGalaxusShipment(galaxusRow())).toMatchObject({ channel: "GALAXUS_DIRECT", orderName: "211307283", key: "996011111122222222" });
    const wh = parcelFromGalaxusShipment(galaxusRow({ order: { galaxusOrderId: "211300001", orderNumber: "GX-77", cancelledAt: null, deliveryType: "warehouse_delivery" } }));
    expect(wh).toMatchObject({ channel: "GALAXUS_WAREHOUSE", orderName: "GX-77", orderRef: "GX-77" });
  });

  it("leaves out cancelled orders, shipments not sent, and other carriers", () => {
    expect(parcelFromGalaxusShipment(galaxusRow({ order: { galaxusOrderId: "1", orderNumber: null, cancelledAt: new Date(), deliveryType: null } }))).toBeNull();
    expect(parcelFromGalaxusShipment(galaxusRow({ shippedAt: null }))).toBeNull();
    expect(parcelFromGalaxusShipment(galaxusRow({ trackingNumber: "00340434161094042557", carrierFinal: "PLANZER" }))).toBeNull();
    expect(parcelFromGalaxusShipment(galaxusRow({ order: null }))).toBeNull();
  });
});

describe("Decathlon parcels", () => {
  const row = { trackingNumber: "996099999988888888", carrierFinal: "Swiss Post", carrierRaw: null, shippedAt: shipped, order: { orderId: "DEC-1", orderNumber: null, orderState: "SHIPPED" } };
  it("keeps a sent parcel and leaves out what the customer received or what was cancelled", () => {
    expect(parcelFromDecathlonShipment(row)).toMatchObject({ channel: "DECATHLON", orderName: "DEC-1" });
    expect(parcelFromDecathlonShipment({ ...row, order: { ...row.order, orderState: "RECEIVED" } })).toBeNull();
    expect(parcelFromDecathlonShipment({ ...row, order: { ...row.order, orderState: "CANCELED" } })).toBeNull();
  });
});

describe("one row per parcel", () => {
  const p = (key: string, iso: string, channel: WatchedParcel["channel"] = "SHOPIFY") => ({ key, channel, shippedAt: new Date(iso) }) as WatchedParcel;
  it("keeps the first source that names a parcel and puts the most recent departures first", () => {
    const merged = mergeParcels([p("A", "2026-12-01T00:00:00Z"), null, p("B", "2026-12-05T00:00:00Z")], [p("A", "2026-12-03T00:00:00Z", "GALAXUS_DIRECT"), p("C", "2026-12-04T00:00:00Z", "GALAXUS_DIRECT")]);
    expect(merged.map((x) => `${x.key}:${x.channel}`)).toEqual(["B:SHOPIFY", "C:GALAXUS_DIRECT", "A:SHOPIFY"]);
  });

  it("keeps every Shopify record of one parcel (one parcel for two orders): each keeps the final status", () => {
    const first = { ...p("A", "2026-12-01T00:00:00Z"), recordIds: ["r1"] };
    const second = { ...p("A", "2026-12-01T00:00:00Z"), recordIds: ["r2", "r1"] };
    const [merged] = mergeParcels([first, second]);
    expect(merged.recordIds).toEqual(["r1", "r2"]);
    expect(first.recordIds).toEqual(["r1"]);
  });
});

describe("the final Swiss Post status of a Shopify parcel", () => {
  const dbWith = (count: number) => ({ shopifyFulfillmentRecord: { updateMany: vi.fn(async () => ({ count })) } });

  it("is written on its own fulfillment records only, in the column the tracking route writes too", async () => {
    const db = dbWith(2);
    expect(await saveShopifyFinalStatus(db as never, ["r1", "r2", "r1", ""], "delivered")).toBe(true);
    expect(db.shopifyFulfillmentRecord.updateMany).toHaveBeenCalledTimes(1);
    expect(db.shopifyFulfillmentRecord.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["r1", "r2"] } }, data: { swissPostStatus: "DELIVERED" } });
  });

  it("writes nothing without a record, and says so when no record took it", async () => {
    const db = dbWith(0);
    expect(await saveShopifyFinalStatus(db as never, [], "DELIVERED")).toBe(false);
    expect(db.shopifyFulfillmentRecord.updateMany).not.toHaveBeenCalled();
    expect(await saveShopifyFinalStatus(db as never, ["gone"], "RETURNED")).toBe(false);
  });
});

describe("reading the parcels sent", () => {
  it("reads each source bounded, the Shopify labels on their indexed label date, and names a missing table", async () => {
    const now = new Date("2026-12-10T08:30:00Z");
    const calls: Record<string, { where: unknown; orderBy: unknown; take?: number }> = {};
    const db = {
      shopifyFulfillmentRecord: {
        findMany: vi.fn(async (args: { where: unknown; orderBy: unknown; take?: number }) => {
          calls.shopify = args;
          return [shopifyRow()];
        }),
      },
      shopifyOrder: { findMany: vi.fn(async () => [{ shopifyOrderId: "gid://shopify/Order/6001", orderName: "#8101", cancelledAt: null, financialStatus: "PAID" }]) },
      shipment: {
        findMany: vi.fn(async (args: { where: unknown; orderBy: unknown; take?: number }) => {
          calls.galaxus = args;
          return [galaxusRow()];
        }),
      },
      decathlonShipment: {
        findMany: vi.fn(async (args: { where: unknown; orderBy: unknown; take?: number }) => {
          calls.decathlon = args;
          throw new Error('relation "DecathlonShipment" does not exist\nat the database');
        }),
      },
    } as unknown as ParcelDb;
    const { parcels, warnings } = await listWatchedParcels(db, { now, windowDays: 21 });
    const since = new Date(now.getTime() - 21 * 86_400_000);
    expect(calls.shopify.where).toEqual({ labelGeneratedAt: { gte: since } });
    expect(calls.shopify.orderBy).toEqual({ labelGeneratedAt: "desc" });
    // The record id comes along: a final status is written back on it.
    expect((calls.shopify as unknown as { select: Record<string, boolean> }).select).toMatchObject({ id: true, swissPostStatus: true });
    expect(parcels.find((p) => p.channel === "SHOPIFY")?.recordIds).toEqual(["rec-6001"]);
    for (const c of [calls.shopify, calls.galaxus, calls.decathlon]) expect(c.take).toBeGreaterThan(0);
    expect(parcels.map((p) => `${p.channel}:${p.key}`).sort()).toEqual(["GALAXUS_DIRECT:996011111122222222", "SHOPIFY:996012345612345678"]);
    expect(warnings).toEqual(['Colis Decathlon : relation "DecathlonShipment" does not exist']);
  });
});
