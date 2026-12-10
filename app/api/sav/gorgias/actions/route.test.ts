import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const role = vi.fn();
vi.mock("@/app/lib/opsActor", () => ({ getOpsRoleFromRequest: () => role() }));

import { POST as previewPost } from "./preview/route";
import { POST as executePost } from "./route";

type Handler = (req: NextRequest) => Promise<Response>;
const post = (handler: Handler, body: unknown) =>
  handler(new NextRequest("https://example.test/api/sav/gorgias/actions", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ticket = {
  id: 4242,
  subject: "Où est ma commande ?",
  status: "open",
  channel: "email",
  customer: { id: 7, email: "client@example.com", name: "Ana Bo" },
  messages: [
    {
      id: 11,
      channel: "email",
      from_agent: false,
      sender: { email: "client@example.com", name: "Ana Bo" },
      source: { type: "email", from: { address: "client@example.com" }, to: [{ address: "support@shop.example" }] },
      body_text: "Bonjour",
      created_datetime: "2026-12-09T10:00:00+00:00",
    },
  ],
};
const OP = "gorgias-0123456789abcdef";
let fetch: ReturnType<typeof vi.fn>;
const posts = () => fetch.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? "GET") === "POST");

beforeEach(() => {
  role.mockReset().mockResolvedValue("sav");
  vi.stubEnv("GORGIAS_DOMAIN", "acme");
  vi.stubEnv("GORGIAS_USER_EMAIL", "agent@example.com");
  vi.stubEnv("GORGIAS_EMAIL", "");
  vi.stubEnv("GORGIAS_API_KEY", "k");
  vi.stubEnv("SAV_ACTIONS_ENABLED", "");
  fetch = vi.fn(async (_url: string, init?: RequestInit) => ((init?.method ?? "GET") === "GET" ? json(200, ticket) : json(201, { id: 555 })));
  vi.stubGlobal("fetch", fetch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/sav/gorgias/actions/preview and /api/sav/gorgias/actions", () => {
  it("refuses a visitor who is not signed in, before reading anything", async () => {
    role.mockResolvedValue(null);
    expect((await post(previewPost, { kind: "NOTE", ticketId: 4242, text: "ok" })).status).toBe(401);
    expect((await post(executePost, { kind: "NOTE", ticketId: 4242, text: "ok", opKey: OP })).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an unreadable request", async () => {
    expect((await post(previewPost, "not json")).status).toBe(400);
    expect((await post(previewPost, { kind: "REFUND", ticketId: 4242, text: "ok" })).status).toBe(400);
    expect((await post(executePost, { kind: "NOTE", ticketId: "x", text: "ok", opKey: OP })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("previews with sending switched off, and refuses to send, before any call to Gorgias", async () => {
    const res = await post(previewPost, { kind: "REPLY", ticketId: 4242, text: "Bonjour Ana" });
    expect(res.status).toBe(200);
    expect((await res.json()).preview).toMatchObject({ kind: "REPLY", to: "client@example.com", from: "support@shop.example", enabled: false });
    fetch.mockClear();

    const refused = await post(executePost, { kind: "REPLY", ticketId: 4242, text: "Bonjour Ana", opKey: OP, expectedTo: "client@example.com" });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toContain("SAV_ACTIONS_ENABLED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends once switched on, with the operation key on the message", async () => {
    vi.stubEnv("SAV_ACTIONS_ENABLED", "1");
    const res = await post(executePost, { kind: "NOTE", ticketId: 4242, text: "Paire arrivée", opKey: OP });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: "Note ajoutée au ticket dans Gorgias.", messageId: 555, repeated: false });
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(String((posts()[0][1] as RequestInit).body))).toMatchObject({ channel: "internal-note", external_id: OP, body_text: "Paire arrivée\n\n(SAV, depuis l'app)" });
  });

  it("answers a key Gorgias refuses in words, never with a 401 the screen would read as an expired session", async () => {
    fetch.mockResolvedValue(json(401, { error: { msg: "Invalid credentials" } }));
    const res = await post(previewPost, { kind: "NOTE", ticketId: 4242, text: "ok" });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("GORGIAS_API_KEY");
  });

  it("keeps the warehouse to internal notes", async () => {
    vi.stubEnv("SAV_ACTIONS_ENABLED", "1");
    role.mockResolvedValue("logistics");
    expect((await post(executePost, { kind: "REPLY", ticketId: 4242, text: "Bonjour", opKey: OP })).status).toBe(403);
    expect(posts()).toHaveLength(0);
  });
});
