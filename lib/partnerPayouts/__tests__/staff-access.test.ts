import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The treasury is money and bank details: administration only, closed while the flag is off. */

let role: "admin" | "logistics" | null = "admin";
const queries: string[] = [];

vi.mock("@/app/lib/staffAuth", () => ({ getStaffRoleFromRequest: async () => role, isOpenAccess: () => false }));
vi.mock("@/lib/warehouse/db", async (orig) => {
  const real = await orig<typeof import("@/lib/warehouse/db")>();
  const db: any = {
    $queryRaw: async (first: any) => {
      queries.push(String(first?.text ?? first?.sql ?? first));
      return [];
    },
    $executeRaw: async () => 0,
    $transaction: async (fn: any) => fn(db),
  };
  return { ...real, getWarehouseDb: async () => db };
});

const saved = process.env.PARTNER_PAYOUTS;
beforeEach(() => {
  role = "admin";
  queries.length = 0;
  process.env.PARTNER_PAYOUTS = "1";
});
afterEach(() => {
  if (saved === undefined) delete process.env.PARTNER_PAYOUTS;
  else process.env.PARTNER_PAYOUTS = saved;
});

async function call(method: string, path: string, body?: unknown) {
  const { handleStaffPayoutRequest } = await import("../api/staff");
  const req = new NextRequest(`http://localhost/api/partner-payouts/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await handleStaffPayoutRequest(req, path.split("/"));
  return { status: res.status, json: await res.json().catch(() => null) };
}

describe("staff payouts API: access", () => {
  it("no session: 401, nothing read", async () => {
    role = null;
    expect((await call("GET", "partners")).status).toBe(401);
    expect(queries).toEqual([]);
  });

  it("a logistics operator cannot see money or bank details: 403 on reads and writes", async () => {
    role = "logistics";
    for (const [method, path] of [["GET", "summary"], ["GET", "partners"], ["GET", "partners/p1"], ["POST", "payouts/build"], ["POST", "payouts/approve"], ["POST", "payouts/export"], ["POST", "adjustments"]] as const) {
      const r = await call(method, path, method === "POST" ? {} : undefined);
      expect(r.status, `${method} ${path}`).toBe(403);
    }
    expect(queries).toEqual([]);
  });

  it("the administration gets through", async () => {
    const r = await call("GET", "payouts");
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
  });

  it("a manual adjustment needs a note and an action key", async () => {
    expect((await call("POST", "adjustments", { partnerId: "p1", amountChf: "10", note: "x", opKey: "k-12345678" })).status).toBe(400);
    expect((await call("POST", "adjustments", { partnerId: "p1", amountChf: "abc", note: "geste commercial", opKey: "k-12345678" })).status).toBe(400);
    expect((await call("POST", "adjustments", { partnerId: "p1", amountChf: "10", note: "geste commercial" })).status).toBe(400);
  });

  it("flag off: every route is closed (404), the menu question answers no", async () => {
    process.env.PARTNER_PAYOUTS = "0";
    expect((await call("GET", "summary")).status).toBe(404);
    expect((await call("POST", "payouts/build", {})).status).toBe(404);
    const s = await call("GET", "status");
    expect(s.json).toMatchObject({ ok: true, data: { enabled: false } });
    expect(queries).toEqual([]);
  });

  it("the menu question: yes for the administration only", async () => {
    expect((await call("GET", "status")).json.data.enabled).toBe(true);
    role = "logistics";
    expect((await call("GET", "status")).json.data.enabled).toBe(false);
    role = null;
    expect((await call("GET", "status")).json.data.enabled).toBe(false);
  });
});
