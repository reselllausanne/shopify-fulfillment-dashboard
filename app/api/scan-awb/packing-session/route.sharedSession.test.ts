import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readScanSession, sessionPayload, type ScanSessionEntry } from "@/app/warehouse/emballage/pack";

/**
 * The scan screen and the warehouse packing desk share one packing session. Whichever screen put a pair in an
 * open carton, the route is told about it and never gives that unit a second time.
 */

const lineFindManyMock = vi.fn();

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusStockxMatch: { findFirst: vi.fn(async () => null) },
    stxPurchaseUnit: { findFirst: vi.fn(async () => null) },
    supplierVariant: { findMany: vi.fn(async () => []) },
    galaxusOrderLine: { findMany: lineFindManyMock },
  },
}));

vi.mock("@/galaxus/warehouse/shipmentLineCoverage", async (original) => ({
  ...(await original<typeof import("@/galaxus/warehouse/shipmentLineCoverage")>()),
  loadDelrShipmentIdsForOrders: vi.fn(async () => new Set<string>()),
  loadShipmentItemsForOrders: vi.fn(async () => []),
}));

const GTIN = "0195866123456";

const line = (quantity: number) => ({
  id: "line-1",
  lineNumber: 1,
  quantity,
  buyerPid: "B-1",
  supplierPid: `STX_${GTIN}`,
  gtin: GTIN,
  productName: "Modèle",
  size: "42",
  warehouseMarkedShippedAt: null,
  order: {
    id: "order-1",
    galaxusOrderId: "G-1",
    orderNumber: "1",
    orderDate: new Date("2026-12-01T00:00:00Z"),
    createdAt: new Date("2026-12-01T00:00:00Z"),
    deliveryType: "warehouse",
    physicalDeliveryNoteRequired: false,
    recipientName: "Digitec Galaxus AG",
    recipientAddress1: "Ferroring 23",
    recipientAddress2: null,
    recipientPostalCode: "5612",
    recipientCity: "Wohlen",
    recipientCountry: "CH",
  },
});

const inCarton = (extra: Partial<ScanSessionEntry> = {}): ScanSessionEntry => ({
  scannedAt: "2026-12-10T09:00:00.000Z",
  scanCode: GTIN,
  galaxusOrderId: "G-1",
  galaxusOrderDbId: "order-1",
  galaxusOrderNumber: "1",
  orderDate: "2026-12-01T00:00:00.000Z",
  lineId: "line-1",
  lineNumber: 1,
  unitIndex: 0,
  supplierPid: `STX_${GTIN}`,
  gtin: GTIN,
  productName: "Modèle",
  sizeEU: "42",
  physicalDeliveryNoteRequired: false,
  boxKey: "wohlen",
  boxLabel: "Wohlen",
  resolvedVia: "gtin",
  ...extra,
});

async function scanAgain(stored: ScanSessionEntry[]) {
  const { POST } = await import("./route");
  // What both screens do: read the shared storage, send every pair of it with the scan.
  const session = sessionPayload(readScanSession(JSON.stringify(stored)));
  const res = await POST(new NextRequest("http://localhost/api/scan-awb/packing-session", { method: "POST", body: JSON.stringify({ scanCode: GTIN, session }) }));
  return (await res.json()) as { ok: boolean; matched?: { lineId: string; unitIndex: number }; rejected?: { reason: string } };
}

describe("packing session shared by the scan screen and the packing desk", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("takes the pair when no carton holds it", async () => {
    lineFindManyMock.mockResolvedValueOnce([line(1)]);
    expect(await scanAgain([])).toMatchObject({ ok: true, matched: { lineId: "line-1", unitIndex: 0 } });
  });

  it("refuses the second scan of a pair already in an open carton, put there by the scan screen", async () => {
    lineFindManyMock.mockResolvedValueOnce([line(1)]);
    const answer = await scanAgain([inCarton()]);
    expect(answer.ok).toBe(false);
    expect(answer.rejected?.reason).toMatch(/already packed \/ assigned in this session/);
  });

  it("refuses it the same way when the packing desk put it there", async () => {
    lineFindManyMock.mockResolvedValueOnce([line(1)]);
    const answer = await scanAgain([inCarton({ warehouseUnitId: "75d27e3f-d85f-4def-9d00-c70be6fa60b7" })]);
    expect(answer.ok).toBe(false);
    expect(answer.rejected?.reason).toMatch(/already packed \/ assigned in this session/);
  });

  it("gives the next unit of the line, never the one in the carton, when the line has two", async () => {
    lineFindManyMock.mockResolvedValueOnce([line(2)]);
    expect(await scanAgain([inCarton()])).toMatchObject({ ok: true, matched: { lineId: "line-1", unitIndex: 1 } });
  });

  it("a reserved shelf pair stays on its line, even when an older order wants the same model", async () => {
    const older = {
      ...line(1),
      id: "line-old",
      order: { ...line(1).order, id: "order-old", galaxusOrderId: "G-OLD", orderDate: new Date("2026-11-23T00:00:00Z"), createdAt: new Date("2026-11-23T00:00:00Z") },
    };
    const reserved = {
      ...line(2),
      id: "line-reserved",
      order: { ...line(1).order, id: "order-new", galaxusOrderId: "G-NEW", orderDate: new Date("2026-11-24T00:00:00Z"), createdAt: new Date("2026-11-24T00:00:00Z") },
    };
    lineFindManyMock.mockResolvedValueOnce([older, reserved]);
    const { POST } = await import("./route");
    const fifo = await POST(new NextRequest("http://localhost/api/scan-awb/packing-session", { method: "POST", body: JSON.stringify({ scanCode: GTIN, session: [] }) }));
    expect(await fifo.json()).toMatchObject({ ok: true, matched: { lineId: "line-old" } });

    lineFindManyMock.mockResolvedValueOnce([older, reserved]);
    const pinned = await POST(
      new NextRequest("http://localhost/api/scan-awb/packing-session", {
        method: "POST",
        body: JSON.stringify({ scanCode: GTIN, session: [], galaxusOrderLineId: "line-reserved", galaxusUnitIndex: 1 }),
      })
    );
    expect(await pinned.json()).toMatchObject({ ok: true, matched: { lineId: "line-reserved", unitIndex: 1, galaxusOrderId: "G-NEW" } });
  });

  it("refuses a pin that is not an open warehouse line of this scan", async () => {
    lineFindManyMock.mockResolvedValueOnce([line(1)]);
    const { POST } = await import("./route");
    const res = await POST(
      new NextRequest("http://localhost/api/scan-awb/packing-session", {
        method: "POST",
        body: JSON.stringify({ scanCode: GTIN, session: [], galaxusOrderLineId: "line-other", galaxusUnitIndex: 0 }),
      })
    );
    expect(await res.json()).toMatchObject({ ok: false, rejected: { reason: "Pinned warehouse line does not match this scan" } });
  });

  it("does not substitute a different unit when the pinned unit is already in a carton", async () => {
    lineFindManyMock.mockResolvedValueOnce([line(2)]);
    const { POST } = await import("./route");
    const res = await POST(new NextRequest("http://localhost/api/scan-awb/packing-session", {
      method: "POST",
      body: JSON.stringify({ scanCode: GTIN, session: sessionPayload([inCarton()]), galaxusOrderLineId: "line-1", galaxusUnitIndex: 0 }),
    }));
    expect(await res.json()).toMatchObject({ ok: false });
  });
});
