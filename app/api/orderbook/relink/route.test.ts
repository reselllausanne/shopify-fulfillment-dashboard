import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const role = vi.fn();
const findUnique = vi.fn();
const relink = vi.fn();
const tables = vi.fn();
const supply = vi.fn();
const check = vi.fn();

vi.mock("@/app/lib/staffAuth", () => ({ getStaffRoleFromRequest: () => role() }));
vi.mock("@/app/lib/prisma", () => ({ prisma: { orderBookUnit: { findUnique: (a: unknown) => findUnique(a) } } }));
vi.mock("@/lib/orderbook/book", () => {
  class RelinkConflict extends Error {}
  return { RelinkConflict, bookTablesExist: () => tables(), relinkUnitSupply: (_db: unknown, input: unknown) => relink(input), setUnitSupply: (_db: unknown, input: unknown) => supply(input) };
});
vi.mock("@/lib/orderbook/stockxCheck", () => ({ checkStockxPurchase: (n: string) => check(n), describePurchase: () => "Jordan 4 43 · expédiée" }));

import { RelinkConflict } from "@/lib/orderbook/book";
import { POST } from "./route";

const call = (body: unknown) => POST(new NextRequest("https://example.test/api/orderbook/relink", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
const unit = (patch: Record<string, unknown> = {}) => ({ id: "u1", orderRef: "#8101", unitIndex: 0, state: "ORDERED", supplierRef: null, tracking: null, ...patch });

beforeEach(() => {
  role.mockReset().mockResolvedValue("logistics");
  tables.mockReset().mockResolvedValue(true);
  check.mockReset().mockResolvedValue({ ok: true, purchase: { word: "SHIPPED", tracking: "1Z999", eta: null, purchasedAt: null, changedAt: null } });
  supply.mockReset().mockResolvedValue(unit({ state: "IN_TRANSIT", supplierRef: "03-H9W5KXZ25D", tracking: "1Z999" }));
  findUnique.mockReset().mockResolvedValue(unit());
  relink.mockReset().mockResolvedValue({ unit: unit({ state: "BOUGHT", supplierRef: "03-H9W5KXZ25D" }), changed: true, released: [] });
});

describe("POST /api/orderbook/relink", () => {
  it("refuses a visitor who is not signed in, before reading anything", async () => {
    role.mockResolvedValue(null);
    const res = await call({ unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D" });
    expect(res.status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
    expect(relink).not.toHaveBeenCalled();
  });

  it("refuses a missing unit, an unreadable body and anything that is not a StockX order number", async () => {
    expect((await call({ stockxOrderNumber: "03-H9W5KXZ25D" })).status).toBe(400);
    expect((await call("not json")).status).toBe(400);
    for (const bad of ["", "LOCAL-STOCK-214530478-1", "MANUAL-1", "133741925", "https://stockx.com/03-H9W5KXZ25D", "03-H9W5 KXZ25D"]) {
      const res = await call({ unitId: "u1", stockxOrderNumber: bad });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain("03-XXXXXXXXXX");
    }
    expect(relink).not.toHaveBeenCalled();
  });

  it("says so when the book is not installed, when the unit is unknown, when it is already gone", async () => {
    tables.mockResolvedValueOnce(false);
    expect((await call({ unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D" })).status).toBe(503);
    findUnique.mockResolvedValueOnce(null);
    expect((await call({ unitId: "nope", stockxOrderNumber: "03-H9W5KXZ25D" })).status).toBe(404);
    for (const state of ["CONFIRMED", "DELIVERED", "CANCELLED", "RETURNED"]) {
      findUnique.mockResolvedValueOnce(unit({ state }));
      expect((await call({ unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D" })).status).toBe(409);
    }
    expect(relink).not.toHaveBeenCalled();
  });

  it("links the purchase, normalised, with the signed-in role as the actor", async () => {
    const res = await call({ unitId: " u1 ", stockxOrderNumber: " 03-h9w5kxz25d " });
    expect(res.status).toBe(200);
    expect(relink).toHaveBeenCalledWith({ unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D", actor: "logistics" });
    expect(await res.json()).toMatchObject({ ok: true, changed: true, unit: { state: "IN_TRANSIT", supplierRef: "03-H9W5KXZ25D", tracking: "1Z999" }, released: [], message: "achat 03-H9W5KXZ25D relié. StockX : Jordan 4 43 · expédiée" });
  });

  it("names the order the purchase was taken from, and says when nothing changed", async () => {
    relink.mockResolvedValueOnce({ unit: unit({ state: "IN_TRANSIT", supplierRef: "03-H9W5KXZ25D" }), changed: true, released: [unit({ id: "u2", orderRef: "215946626", unitIndex: 3 })] });
    const moved = await (await call({ unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D" })).json();
    expect(moved).toMatchObject({ released: [{ id: "u2", orderRef: "215946626", unitIndex: 3 }], message: "achat 03-H9W5KXZ25D relié (repris à 215946626). StockX : Jordan 4 43 · expédiée" });
    relink.mockResolvedValueOnce({ unit: unit({ state: "BOUGHT", supplierRef: "03-H9W5KXZ25D" }), changed: false, released: [] });
    expect(await (await call({ unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D" })).json()).toMatchObject({ ok: true, changed: false, message: "achat 03-H9W5KXZ25D revérifié. StockX : Jordan 4 43 · expédiée" });
  });

  it("answers 409 with the reason when the pair is already in another order's parcel", async () => {
    relink.mockRejectedValueOnce(new RelinkConflict("Cet achat est déjà dans le colis de la commande #8090."));
    const res = await call({ unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "Cet achat est déjà dans le colis de la commande #8090." });
  });
});

describe("POST /api/orderbook/relink, StockX check", () => {
  const body = { unitId: "u1", stockxOrderNumber: "03-H9W5KXZ25D" };
  it("writes nothing when StockX does not know the number or does not answer", async () => {
    for (const status of [404, 503]) {
      check.mockResolvedValueOnce({ ok: false, status, error: "non" });
      expect((await call(body)).status).toBe(status);
    }
    expect(relink).not.toHaveBeenCalled();
    expect(supply).not.toHaveBeenCalled();
  });
  it("refuses a cancelled purchase", async () => {
    check.mockResolvedValueOnce({ ok: true, purchase: { word: "CANCELLED" } });
    expect((await call(body)).status).toBe(409);
    expect(relink).not.toHaveBeenCalled();
  });
  it("records the parcel number StockX gives", async () => {
    expect((await call(body)).status).toBe(200);
    expect(supply).toHaveBeenCalledWith(expect.objectContaining({ unitId: "u1", source: "STOCKX", tracking: "1Z999" }));
  });
});
