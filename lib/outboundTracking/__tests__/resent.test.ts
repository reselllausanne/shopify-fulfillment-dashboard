import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, gql, closeTasks } = vi.hoisted(() => ({
  prismaMock: { marketplaceReturn: { findMany: vi.fn(), updateMany: vi.fn() }, outboundParcelTracking: { createMany: vi.fn() } },
  gql: vi.fn(),
  closeTasks: vi.fn(),
}));
vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: (...a: unknown[]) => gql(...a) }));
vi.mock("@/lib/sav/tasks", () => ({ closeReturnTasksForFile: (...a: unknown[]) => closeTasks(...a) }));

import { resentParcel, settleResentParcels } from "../resent";

const BACK = "996015781700010380";
const AGAIN = "996015781700010813";
const parcel = (createdAt: string, ...numbers: string[]) => ({ createdAt, status: "SUCCESS", trackingInfo: numbers.map((number) => ({ number })) });

describe("a parcel that came back, sent again", () => {
  const base = { returnedNumber: BACK, returnedAt: "2026-12-18T17:17:03Z" };
  it("reads the second number written beside the first (order #7901)", () => {
    expect(resentParcel({ ...base, fulfillments: [parcel("2026-12-10T12:17:06Z", BACK, AGAIN)] })).toEqual({ trackingNumber: AGAIN });
    expect(resentParcel({ ...base, returnedNumber: "99.60.157817.00010380", fulfillments: [parcel("2026-12-10T12:17:06Z", BACK, AGAIN)] })).toEqual({ trackingNumber: AGAIN });
  });
  it("or a parcel made after it was announced back", () => {
    expect(resentParcel({ ...base, fulfillments: [parcel("2026-12-10T12:17:06Z", BACK), parcel("2026-12-21T09:00:00Z", AGAIN)] })).toEqual({ trackingNumber: AGAIN });
  });
  it("an order that left in two parcels is not a resend, nor a cancelled fulfillment", () => {
    expect(resentParcel({ ...base, fulfillments: [parcel("2026-11-30T08:03:00Z", AGAIN), parcel("2026-11-26T14:43:00Z", BACK)] })).toBeNull();
    expect(resentParcel({ ...base, fulfillments: [parcel("2026-12-10T12:17:06Z", BACK), { ...parcel("2026-12-21T09:00:00Z", AGAIN), status: "CANCELLED" }] })).toBeNull();
    expect(resentParcel({ ...base, fulfillments: [parcel("2026-12-10T12:17:06Z", BACK)] })).toBeNull();
  });
});

describe("closing its file", () => {
  const file = { id: "f1", externalOrderId: "#7901", returnLabelNumber: BACK, localStatus: "inspected", rawJson: { kind: "UNDELIVERABLE", parcel: { returnedAt: "2026-12-18T17:17:03Z" } }, auditLogJson: [] };
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([file]);
    prismaMock.marketplaceReturn.updateMany.mockResolvedValue({ count: 1 });
  });
  it("closes the file and its task, and follows the new parcel", async () => {
    gql.mockResolvedValue({ data: { orders: { nodes: [{ name: "#7901", fulfillments: [parcel("2026-12-10T12:17:06Z", BACK, AGAIN)] }] } } });
    expect(await settleResentParcels({ orderName: "#7901" })).toEqual([{ orderName: "#7901", returnedNumber: BACK, trackingNumber: AGAIN }]);
    expect(prismaMock.marketplaceReturn.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "f1", localStatus: "inspected" }, data: expect.objectContaining({ localStatus: "canceled", rawJson: expect.objectContaining({ resent: expect.objectContaining({ trackingNumber: AGAIN }) }) }) }));
    expect(closeTasks).toHaveBeenCalledWith("f1", `Renvoyé au client, colis ${AGAIN}.`, "suivi-colis");
    expect(prismaMock.outboundParcelTracking.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ key: AGAIN, orderName: "#7901" })], skipDuplicates: true });
  });
  it("leaves the file alone while the parcel is still with us, or when Shopify does not answer", async () => {
    gql.mockResolvedValue({ data: { orders: { nodes: [{ name: "#7901", fulfillments: [parcel("2026-12-10T12:17:06Z", BACK)] }] } } });
    expect(await settleResentParcels()).toEqual([]);
    gql.mockRejectedValue(new Error("throttled"));
    expect(await settleResentParcels()).toEqual([]);
    expect(prismaMock.marketplaceReturn.updateMany).not.toHaveBeenCalled();
  });
});
