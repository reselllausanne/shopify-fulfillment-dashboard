import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const role = vi.fn();
const tables = vi.fn();
const find = vi.fn();

vi.mock("@/app/lib/staffAuth", () => ({ getStaffRoleFromRequest: () => role() }));
vi.mock("@/app/lib/prisma", () => ({ prisma: { marker: "db" } }));
vi.mock("@/lib/orderbook/book", () => ({ bookTablesExist: () => tables() }));
vi.mock("@/lib/orderbook/bestSource", () => ({ findBestSource: (_db: unknown, q: unknown) => find(q) }));

import { GET } from "./route";

let n = 0;
/** A fresh line or barcode each time: the route remembers an answer for a minute. */
const call = (query: string) => GET(new NextRequest(`https://example.test/api/orderbook/best-source?${query}`));
const answer = { ok: true, offers: [], best: null, notes: [], assumptions: [] };

beforeEach(() => {
  n += 1;
  role.mockReset().mockResolvedValue("logistics");
  tables.mockReset().mockResolvedValue(true);
  find.mockReset().mockResolvedValue(answer);
});

describe("GET /api/orderbook/best-source", () => {
  it("refuses a visitor who is not signed in as staff, before reading anything", async () => {
    role.mockResolvedValue(null);
    const res = await call(`lineId=u${n}`);
    expect(res.status).toBe(401);
    expect(find).not.toHaveBeenCalled();
    expect(tables).not.toHaveBeenCalled();
  });

  it("asks for a line or a valid barcode, and a sensible sale price", async () => {
    expect((await call("")).status).toBe(400);
    expect((await call("gtin=123")).status).toBe(400);
    expect((await call(`gtin=0194513902217&sale=-4&n=${n}`)).status).toBe(400);
    expect((await call(`gtin=0194513902217&sale=abc&n=${n}`)).status).toBe(400);
    expect(find).not.toHaveBeenCalled();
  });

  it("reads one line from the order book", async () => {
    const res = await call(`lineId=u${n}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(answer);
    expect(find).toHaveBeenCalledWith({ lineId: `u${n}`, gtin: null, size: null, channel: null, saleChf: null, express: false });
  });

  it("reads one barcode with an optional channel, sale price and express", async () => {
    const res = await call(`gtin=0194-5139-02217&size=42.5&channel=GALAXUS&sale=180,50&express=1&x=${n}`);
    expect(res.status).toBe(200);
    expect(tables).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledWith({ lineId: null, gtin: "0194513902217", size: "42.5", channel: "GALAXUS", saleChf: 180.5, express: true });
  });

  it("says when the book is missing, when the line is unknown, and when the database fails", async () => {
    tables.mockResolvedValueOnce(false);
    expect((await call(`lineId=a${n}`)).status).toBe(503);
    find.mockResolvedValueOnce({ ok: false, status: 404, error: "Ligne inconnue dans le carnet de commandes." });
    const missing = await call(`lineId=b${n}`);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toContain("Ligne inconnue");
    find.mockRejectedValueOnce(new Error("timeout"));
    const failed = await call(`lineId=c${n}`);
    expect(failed.status).toBe(500);
    expect((await failed.json()).error).toBe("timeout");
  });

  it("answers the same question within a minute from memory", async () => {
    await call(`lineId=same${n}`);
    await call(`lineId=same${n}`);
    expect(find).toHaveBeenCalledTimes(1);
  });
});
