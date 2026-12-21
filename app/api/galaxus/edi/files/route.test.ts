import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const role = vi.fn();
const findMany = vi.fn();
const count = vi.fn();

vi.mock("@/app/lib/staffAuth", () => ({ getStaffRoleFromRequest: () => role() }));
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusEdiFile: {
      findMany: (...args: unknown[]) => findMany(...args),
      count: (...args: unknown[]) => count(...args),
    },
  },
}));

import { GET } from "./route";

let n = 0;

const call = (query: string) =>
  GET(new NextRequest(`https://example.test/api/galaxus/edi/files?${query}&_n=${n}`));

const sampleRow = {
  id: "f1",
  direction: "OUT",
  docType: "ORDR",
  orderId: "o1",
  orderRef: "106445643",
  shipmentId: null,
  filename: "test.xml",
  checksum: null,
  status: "uploaded",
  errorMessage: null,
  processedAt: null,
  createdAt: new Date("2026-01-02T00:00:00.000Z"),
  updatedAt: new Date("2026-01-02T00:00:00.000Z"),
};

beforeEach(() => {
  n += 1;
  role.mockReset().mockResolvedValue("admin");
  findMany.mockReset().mockResolvedValue([sampleRow]);
  count.mockReset().mockResolvedValue(1);
});

describe("GET /api/galaxus/edi/files", () => {
  it("refuses visitors who are not staff", async () => {
    role.mockResolvedValue(null);
    const res = await call("");
    expect(res.status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("filters by direction and docType", async () => {
    const res = await call("direction=OUT&docType=INVO");
    expect(res.status).toBe(200);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { direction: "OUT", docType: "INVO" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
        skip: 0,
      })
    );
  });

  it("searches orderRef and orderId", async () => {
    await call("q=106445");
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { orderRef: { contains: "106445", mode: "insensitive" } },
            { orderId: "106445" },
          ],
        },
      })
    );
  });

  it("paginates with limit and offset", async () => {
    count.mockResolvedValueOnce(250);
    findMany.mockResolvedValueOnce([]);
    const res = await call("limit=50&offset=100");
    expect(res.status).toBe(200);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50, skip: 100 }));
    const body = await res.json();
    expect(body.nextOffset).toBe(100);
    expect(body.total).toBe(250);
  });

  it("sorts by createdAt desc (newest first)", async () => {
    findMany.mockResolvedValueOnce([
      { ...sampleRow, id: "new", createdAt: new Date("2026-02-01") },
      { ...sampleRow, id: "old", createdAt: new Date("2026-01-01") },
    ]);
    const res = await call("");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0].id).toBe("new");
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ createdAt: "desc" }, { id: "desc" }] })
    );
  });

  it("rejects invalid direction or docType", async () => {
    expect((await call("direction=SIDEWAYS")).status).toBe(400);
    expect((await call("docType=FAKE")).status).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
  });
});