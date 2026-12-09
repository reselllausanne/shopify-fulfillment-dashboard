import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";

/** The two marketplaces feed the book from a real database (throw-away test database only); the shop is not reachable. */
const TEST_URL = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
const HAS_DB = /@(127\.0\.0\.1|localhost)[:/]/.test(TEST_URL);
const db = HAS_DB ? new PrismaClient({ datasources: { db: { url: TEST_URL } } }) : null;

vi.mock("@/app/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/shopifyAdmin", () => ({
  shopifyGraphQL: async () => {
    throw new Error("boutique injoignable (test)");
  },
}));

describe.skipIf(!HAS_DB)("lines to ship, read from the book", () => {
  const run = randomUUID().slice(0, 8);
  const gtin = "4066749999999";

  afterAll(async () => {
    if (!db) return;
    await db.orderBookUnit.deleteMany({ where: { orderRef: { startsWith: `T-${run}` } } });
    await db.galaxusOrder.deleteMany({ where: { galaxusOrderId: { startsWith: `T-${run}` } } });
    await db.decathlonOrder.deleteMany({ where: { orderId: { startsWith: `T-${run}` } } });
    await db.$disconnect();
  });

  it("lists what is still to ship, knows what is gone, and names the channel that could not be read", async () => {
    const galaxus = (suffix: string, patch: Record<string, unknown>, line: Record<string, unknown> = {}) =>
      db!.galaxusOrder.create({
        data: {
          galaxusOrderId: `T-${run}-${suffix}`,
          orderDate: new Date(),
          deliveryType: "direct_delivery",
          customerName: "Client",
          customerAddress1: "Rue 1",
          customerPostalCode: "1000",
          customerCity: "Lausanne",
          customerCountry: "Suisse",
          customerCountryCode: "CH",
          lines: { create: [{ lineNumber: 1, productName: "Modèle", gtin, quantity: 2, vatRate: 8.1, unitNetPrice: 100, lineNetAmount: 200, ...line }] },
          ...patch,
        },
        include: { lines: true },
      });
    const open = await galaxus("open", {});
    await galaxus("cancelled", { cancelledAt: new Date() });
    await galaxus("sent", {}, { warehouseMarkedShippedAt: new Date(), quantity: 1 });
    await db!.stxPurchaseUnit.create({ data: { galaxusOrderId: open.galaxusOrderId, gtin, supplierVariantId: "stx_x", stockxOrderNumber: `03-${run}`, awb: `1Z${run}` } });
    await db!.decathlonOrder.create({
      data: { orderId: `T-${run}-D1`, orderDate: new Date(), orderState: "SHIPPING", recipientCountryCode: "FR", lines: { create: [{ orderLineId: `T-${run}-D1-1`, productTitle: "Modèle", gtin, quantity: 1 }] } },
    });
    await db!.decathlonOrder.create({
      data: { orderId: `T-${run}-D2`, orderDate: new Date(), orderState: "RECEIVED", lines: { create: [{ orderLineId: `T-${run}-D2-1`, quantity: 1 }] } },
    });

    const { syncOrderBook } = await import("@/lib/orderbook/sync");
    const report = await syncOrderBook({ force: true, db: db! });
    expect(report.channels.shopify).toMatchObject({ ok: false });
    expect(report.channels.galaxus).toMatchObject({ ok: true });
    expect(report.warnings.join(" ")).toContain("Shopify");

    const { shippingSource } = await import("./source");
    const snapshot = await shippingSource.list();
    const mine = snapshot.lines.filter((l) => l.orderRef.startsWith(`T-${run}`));
    expect(mine.map((l) => l.orderRef).sort()).toEqual([`T-${run}-D1`, `T-${run}-open`]);
    const direct = mine.find((l) => l.channel === "GALAXUS_DIRECT")!;
    expect(direct.lineQuantity).toBe(2);
    expect(direct.units).toMatchObject([
      { index: 0, stage: "BOUGHT", tracking: `1Z${run}`, supplierRef: `03-${run}` },
      { index: 1, stage: "NOT_BOUGHT", tracking: null, supplierRef: null },
    ]);
    expect(mine.find((l) => l.channel === "DECATHLON")).toMatchObject({ countryCode: "FR", gtin, units: [{ stage: "NOT_BOUGHT" }] });
    expect(snapshot.warnings.join(" ")).toContain("Shopify");

    // The registry knows the closed units too, and says what became of them.
    const gone = await shippingSource.findByCode!(`T-${run}-cancelled`);
    expect(gone.map((h) => [h.kind, h.open, h.stateLabel])).toEqual([
      ["ORDER", false, "Annulée"],
      ["ORDER", false, "Annulée"],
    ]);
    const parcel = await shippingSource.findByCode!(`1Z${run}`);
    expect(parcel).toMatchObject([{ kind: "TRACKING", open: true, orderRef: `T-${run}-open`, unitIndex: 0 }]);
    expect(await shippingSource.findByCode!(`T-${run}-D2`)).toMatchObject([{ open: false, state: "CONFIRMED" }]);
  });
});
