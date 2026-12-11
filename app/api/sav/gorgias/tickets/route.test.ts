import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const role = vi.fn();
const emailFor = vi.fn();
vi.mock("@/app/lib/opsActor", () => ({ getOpsRoleFromRequest: () => role() }));
vi.mock("@/lib/sav/gorgiasLinks", () => ({ customerEmailForOrder: (channel: string, ref: string) => emailFor(channel, ref) }));

import { gorgiasReadCache } from "@/lib/sav/gorgias";
import { GET as detail } from "./[id]/route";
import { GET as list } from "./route";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const getList = (qs = "") => list(new NextRequest(`https://example.test/api/sav/gorgias/tickets${qs}`));
const getDetail = (id: string, qs = "") => detail(new NextRequest(`https://example.test/api/sav/gorgias/tickets/${id}${qs}`), { params: Promise.resolve({ id }) });

const ticket = { id: 4242, subject: "Commande #8101", status: "open", channel: "email", customer: { id: 7, email: "client@example.com" }, messages: [] };
let fetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  gorgiasReadCache.clear();
  role.mockReset().mockResolvedValue("sav");
  emailFor.mockReset().mockResolvedValue("client@example.com");
  vi.stubEnv("GORGIAS_DOMAIN", "acme");
  vi.stubEnv("GORGIAS_USER_EMAIL", "agent@example.com");
  vi.stubEnv("GORGIAS_EMAIL", "");
  vi.stubEnv("GORGIAS_API_KEY", "k");
  vi.stubEnv("SAV_ACTIONS_ENABLED", "");
  fetch = vi.fn(async (url: string) =>
    url.includes("/customers?") ? json(200, { data: [{ id: 7 }] }) : url.includes("/tickets/") ? json(200, ticket) : json(200, { data: [ticket], meta: { next_cursor: null } })
  );
  vi.stubGlobal("fetch", fetch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/sav/gorgias/tickets", () => {
  it("refuses a visitor who is not signed in", async () => {
    role.mockResolvedValue(null);
    expect((await getList()).status).toBe(401);
    expect((await getDetail("4242")).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says Gorgias is not wired, with the missing names, without calling it", async () => {
    vi.stubEnv("GORGIAS_API_KEY", "");
    const res = await getList();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, configured: false, missing: ["GORGIAS_API_KEY"] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("lists the open tickets by default", async () => {
    const body = await (await getList()).json();
    expect(body).toMatchObject({ ok: true, configured: true, domain: "acme", email: null, order: null });
    expect(body.items.map((t: { id: number }) => t.id)).toEqual([4242]);
    expect(String(fetch.mock.calls[0][0])).toContain("/tickets?order_by=updated_datetime:desc");
  });

  it("finds the tickets of an order's customer through the e-mail our order tables hold", async () => {
    const body = await (await getList("?q=8101")).json();
    expect(emailFor).toHaveBeenCalledWith("SHOPIFY", "#8101");
    expect(body).toMatchObject({ ok: true, email: "client@example.com", order: "#8101" });
    expect(String(fetch.mock.calls[0][0])).toContain("/customers?email=client%40example.com");
  });

  it("says when no e-mail is known for the order, and refuses what is neither an e-mail nor an order", async () => {
    emailFor.mockResolvedValue(null);
    const body = await (await getList("?q=%238101")).json();
    expect(body).toMatchObject({ ok: true, items: [], order: "#8101", email: null });
    expect(body.note).toContain("#8101");
    expect(fetch).not.toHaveBeenCalled();
    expect((await getList("?q=pas%20valable%20!")).status).toBe(400);
    // A word is not an order number: no lookup in our tables.
    emailFor.mockClear();
    expect((await getList("?q=anabo")).status).toBe(400);
    expect(emailFor).not.toHaveBeenCalled();
  });

  it("searches a customer by e-mail directly", async () => {
    const body = await (await getList("?q=Client%40Example.com")).json();
    expect(body.email).toBe("client@example.com");
    expect(emailFor).not.toHaveBeenCalled();
  });

  it("answers the next screens from the server's memory, and « Actualiser » (?fresh=1) asks Gorgias again", async () => {
    await getList();
    await getList("?limit=20");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await (await getList("?fresh=1")).json()).items).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await getList("?q=client%40example.com");
    await getList("?q=client%40example.com");
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

describe("GET /api/sav/gorgias/tickets/{id}", () => {
  it("answers the ticket with its messages, the orders it names, and who may reply", async () => {
    const body = await (await getDetail("4242")).json();
    expect(body).toMatchObject({ ok: true, writesEnabled: false, canReply: true, ticket: { id: 4242, orderNames: ["#8101"], messages: [] } });
    role.mockResolvedValue("logistics");
    expect((await (await getDetail("4242")).json()).canReply).toBe(false);
  });

  it("refuses a bad number, and passes on a ticket Gorgias does not know", async () => {
    expect((await getDetail("12ab")).status).toBe(400);
    fetch.mockResolvedValueOnce(json(404, { error: { msg: "Not found" } }));
    expect((await getDetail("9")).status).toBe(404);
  });

  it("keeps the ticket a short while for the next screens, and « Actualiser » (?fresh=1) reads it again", async () => {
    await getDetail("4242");
    await getDetail("4242");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await getDetail("4242", "?fresh=1")).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
