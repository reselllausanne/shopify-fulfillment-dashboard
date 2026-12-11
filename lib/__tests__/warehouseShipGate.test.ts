import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * « Mode à blanc » (docs/warehouse/SHADOW-MODE.md): a channel route asked by the warehouse screens (marker) while
 * WAREHOUSE_SHIP_LIVE is off answers before any external call or DB change; the same route without the marker
 * (the /scan screens) goes on exactly as before.
 */

const { calls, external } = vi.hoisted(() => ({ calls: [] as string[], external: [] as string[] }));

vi.mock("@/app/lib/prisma", () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method) => (..._args: unknown[]) => {
          calls.push(`${name}.${String(method)}`);
          return Promise.resolve(String(method).startsWith("findMany") ? [] : String(method) === "count" ? 0 : null);
        },
      }
    );
  const prisma = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (typeof name !== "string") return undefined;
        if (name === "then") return undefined;
        if (name.startsWith("$")) {
          return (..._args: unknown[]) => {
            calls.push(name);
            return Promise.resolve([]);
          };
        }
        return model(name);
      },
    }
  );
  return { prisma };
});

const ext = (label: string) =>
  vi.fn((..._args: unknown[]) => {
    external.push(label);
    return Promise.resolve({ ok: false, error: "mocked" });
  });

vi.mock("server-only", () => ({}));
vi.mock("@/app/lib/staffAuth", async (orig) => ({ ...(await orig<object>()), getStaffRoleFromRequest: vi.fn(async () => "admin") }));
vi.mock("@/lib/swissPost", async (orig) => ({ ...(await orig<object>()), requestSwissPostLabel: ext("swissPost.requestLabel") }));
vi.mock("@/app/lib/notifications/shopifyShippedEmail", () => ({ notifyCustomerShippedViaLaPoste: ext("email.shipped") }));
vi.mock("@/lib/printEnv", () => ({ isLocalStation: vi.fn(() => false), maybePrintLabelLocally: ext("print.local") }));
vi.mock("@/galaxus/directDelivery/runDirectSwissPostLabel", () => ({
  runDirectSwissPostLabelForOrder: ext("galaxus.directLabel"),
  resolveBrowserPrintConfig: vi.fn(() => ({ widthMm: 100, heightMm: 150 })),
}));
vi.mock("@/galaxus/directDelivery/printDirectDocuments", () => ({ printDirectDeliveryDocumentsLocally: ext("galaxus.directPrint") }));
vi.mock("@/galaxus/warehouse/shipments", () => ({ createCompositeWarehouseShipment: ext("galaxus.warehouseShipment") }));
vi.mock("@/decathlon/mirakl/ordersClient", () => ({ buildDecathlonOrdersClient: ext("mirakl.client") }));
vi.mock("@/galaxus/ops/feedPipeline", () => ({ requestFeedPush: ext("feed.push") }));
vi.mock("@/galaxus/partners/partnerOrderStock", () => ({ deductPartnerCatalogStockForDecathlonLines: ext("stock.deduct") }));
vi.mock("@/lib/ops/opsActions", () => ({ runOpsAction: ext("buyer.action") }));

const fetchMock = vi.fn(async () => {
  external.push("fetch");
  return new Response("{}", { status: 500 });
});

const MARK = { "x-resell-origin": "warehouse" };

function post(url: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

type Case = {
  name: string;
  call: (req: Request) => Promise<Response>;
  url: string;
  body: Record<string, unknown>;
};

const params = (orderId: string) => ({ params: Promise.resolve({ orderId }) });

const CASES: Case[] = [
  {
    name: "fulfill-from-awb (Shopify)",
    url: "http://localhost/api/fulfill-from-awb",
    body: { awb: "99.00.123456.12345678", shopifyOrderId: "123", selectedUnits: [{ lineItemId: "1", quantity: 1 }], unitSelectionConfirmed: true, notifyCustomer: true },
    call: async (req) => (await import("@/app/api/fulfill-from-awb/route")).POST(req as never),
  },
  {
    name: "scan-galaxus-direct-label",
    url: "http://localhost/api/scan-galaxus-direct-label",
    body: { orderDbId: "gx-1", selection: [{ lineId: "l1", quantity: 1 }] },
    call: async (req) => (await import("@/app/api/scan-galaxus-direct-label/route")).POST(req as never),
  },
  {
    name: "decathlon ship",
    url: "http://localhost/api/decathlon/orders/D-1/ship",
    body: { items: [{ lineId: "l1", quantity: 1 }] },
    call: async (req) => (await import("@/app/api/decathlon/orders/[orderId]/ship/route")).POST(req as never, params("D-1")),
  },
  {
    name: "decathlon label print",
    url: "http://localhost/api/decathlon/orders/D-1/documents/label",
    body: {},
    call: async (req) => (await import("@/app/api/decathlon/orders/[orderId]/documents/label/route")).POST(req as never, params("D-1")),
  },
  {
    name: "decathlon packing slip",
    url: "http://localhost/api/decathlon/orders/D-1/documents/packing-slip",
    body: {},
    call: async (req) => (await import("@/app/api/decathlon/orders/[orderId]/documents/packing-slip/route")).POST(req as never, params("D-1")),
  },
  {
    name: "packing-session finalize (Galaxus entrepôt)",
    url: "http://localhost/api/scan-awb/packing-session/finalize",
    body: { entries: [{ galaxusOrderDbId: "gx-1", galaxusOrderLineId: "l1", unitIndex: 0 }] },
    call: async (req) => (await import("@/app/api/scan-awb/packing-session/finalize/route")).POST(req as never),
  },
];

const touched = () => calls.filter((c) => !c.startsWith("warehouseOperation."));

beforeEach(() => {
  calls.length = 0;
  external.length = 0;
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("WAREHOUSE_SHIP_LIVE", "");
  vi.stubEnv("INTERNAL_API_KEY", "");
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(CASES)("$name", ({ call, url, body }) => {
  it("warehouse header + not live: answers « à blanc », no external call, no DB read or write but the audit row", async () => {
    const res = await call(post(url, { ...body, origin: "warehouse" }, MARK));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data).toMatchObject({ ok: true, shadow: true, status: "SHADOW", message: "Mode à blanc : rien n'a été expédié ni facturé." });
    expect(data.wouldDo).toBeTruthy();
    expect(external).toEqual([]);
    expect(touched()).toEqual([]);
    expect(calls).toContain("warehouseOperation.create");
  });

  it("body marker alone is enough", async () => {
    const res = await call(post(url, { ...body, origin: "warehouse" }));
    expect((await res.json()).shadow).toBe(true);
    expect(external).toEqual([]);
    expect(touched()).toEqual([]);
  });

  it("no marker (the /scan screens): the route goes on as before", async () => {
    const res = await call(post(url, body));
    const data = await res.json().catch(() => ({}));
    expect(data.shadow).toBeUndefined();
    expect(calls).not.toContain("warehouseOperation.create");
    expect(touched().length + external.length).toBeGreaterThan(0);
  });

  it("marker + WAREHOUSE_SHIP_LIVE=1: the route goes on as before", async () => {
    vi.stubEnv("WAREHOUSE_SHIP_LIVE", "1");
    const res = await call(post(url, { ...body, origin: "warehouse" }, MARK));
    const data = await res.json().catch(() => ({}));
    expect(data.shadow).toBeUndefined();
    expect(touched().length + external.length).toBeGreaterThan(0);
  });
});

describe("reading a document back is never held", () => {
  it("GET packing slip with the warehouse marker goes on (reprint of a document Mirakl already made)", async () => {
    const { GET } = await import("@/app/api/decathlon/orders/[orderId]/documents/packing-slip/route");
    const res = await GET(new Request("http://localhost/api/decathlon/orders/D-1/documents/packing-slip", { headers: MARK }) as never, params("D-1"));
    const data = await res.json().catch(() => ({}));
    expect(data.shadow).toBeUndefined();
    expect(calls).not.toContain("warehouseOperation.create");
  });
});

describe("buyer actions from the warehouse screens", () => {
  const url = "http://localhost/api/ops/tasks/action";
  const body = { action: "release", lineKey: "k", channel: "shopify", orderRef: "#1001" };

  it("logistics with the warehouse marker: refused, the buyer is not called", async () => {
    const auth = await import("@/app/lib/staffAuth");
    vi.mocked(auth.getStaffRoleFromRequest).mockResolvedValueOnce("logistics");
    const { POST } = await import("@/app/api/ops/tasks/action/route");
    const res = await POST(post(url, { ...body, by: "commandes", origin: "warehouse" }, MARK) as never);
    expect(res.status).toBe(403);
    expect(external).toEqual([]);
  });

  it("logistics from the ops console (no marker): unchanged", async () => {
    const auth = await import("@/app/lib/staffAuth");
    vi.mocked(auth.getStaffRoleFromRequest).mockResolvedValueOnce("logistics");
    const { POST } = await import("@/app/api/ops/tasks/action/route");
    await POST(post(url, body) as never);
    expect(external).toEqual(["buyer.action"]);
  });

  it("admin with the warehouse marker: allowed", async () => {
    const { POST } = await import("@/app/api/ops/tasks/action/route");
    await POST(post(url, { ...body, by: "commandes", origin: "warehouse" }, MARK) as never);
    expect(external).toEqual(["buyer.action"]);
  });
});
