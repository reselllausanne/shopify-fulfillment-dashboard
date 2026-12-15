import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const state = { role: "admin" as string | null, matches: [] as Array<{ unitIndex: number; stockxOrderNumber: string; stockxStatus: string }>, linkOk: true };
let sent: any = null;

vi.mock("@/app/lib/staffAuth", () => ({ getStaffRoleFromRequest: async () => state.role }));
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusOrderLine: {
      findUnique: async () => ({ id: "line-1", lineNumber: 1, quantity: 1, order: { id: "order-1", galaxusOrderId: "215065300", deliveryType: "direct_delivery", cancelledAt: null } }),
    },
    galaxusStockxMatch: { findMany: async () => state.matches },
    galaxusExternalBuy: { findMany: async () => [] },
  },
}));
vi.mock("@/lib/ops/opsActions", () => ({
  runOpsAction: async (input: { lineKey: string }) => {
    calls.push(`hold ${input.lineKey}`);
    return { ok: true, message: "" };
  },
}));
vi.mock("@/app/api/galaxus/orders/[orderId]/stockx/manual-entry/route", () => ({
  POST: async (req: Request) => {
    sent = await req.json();
    calls.push("link");
    return Response.json(state.linkOk ? { ok: true } : { ok: false, error: "boom" }, { status: state.linkOk ? 200 : 500 });
  },
}));
vi.mock("@/lib/aubonne/opportunity", () => ({ forgetAubonneOpenOrders: () => calls.push("refresh") }));

import { POST } from "./route";

const buy = (body: unknown) => POST(new Request("http://local/api/aubonne/bought", { method: "POST", body: JSON.stringify(body) }) as any);

beforeEach(() => {
  calls.length = 0;
  sent = null;
  state.role = "admin";
  state.matches = [];
  state.linkOk = true;
});

describe("POST /api/aubonne/bought", () => {
  it("holds the buyer first, then links the purchase with its cost", async () => {
    const res = await buy({ lineId: "line-1", priceChf: "129" });
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.message).toContain("Scan");
    expect(calls).toEqual(["hold galaxus:line-1:0", "link", "refresh"]);
    expect(sent).toMatchObject({ lineId: "line-1", unitIndex: 0, enrichFromStockx: false, data: { supplierCost: 129, stockxOrderNumber: "MANUAL-AUBONNE-215065300-1-1" } });
  });

  it("does nothing for a pair already bought", async () => {
    state.matches = [{ unitIndex: 0, stockxOrderNumber: "03-ABCDEF", stockxStatus: "ORDERED" }];
    expect((await buy({ lineId: "line-1", priceChf: 129 })).status).toBe(409);
    expect(calls).toEqual([]);
  });

  it("refuses a missing price and the SAV role", async () => {
    expect((await buy({ lineId: "line-1", priceChf: "" })).status).toBe(400);
    state.role = "sav";
    expect((await buy({ lineId: "line-1", priceChf: 129 })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("says the buyer stays blocked when the link fails", async () => {
    state.linkOk = false;
    const json = await (await buy({ lineId: "line-1", priceChf: 129 })).json();
    expect(json.ok).toBe(false);
    expect(json.error).toContain("bloqué");
  });
});
