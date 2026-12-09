import { describe, expect, it, vi } from "vitest";
import {
  GORGIAS_NOT_CONFIGURED,
  GORGIAS_WRITES_OFF,
  addInternalNote,
  canWriteGorgias,
  createTicket,
  gorgiasApiBase,
  gorgiasConfig,
  gorgiasDomain,
  gorgiasTicketUrl,
  isGorgiasConfigured,
  listOpenTickets,
  mapTicket,
  searchTicketsByEmail,
  type GorgiasEnv,
} from "../gorgias";

const ENV: GorgiasEnv = { GORGIAS_DOMAIN: "acme", GORGIAS_USER_EMAIL: "agent@example.com", GORGIAS_API_KEY: "k" };

const jsonResponse = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ticketJson = {
  id: 4242,
  subject: "Où est ma commande ?",
  status: "open",
  channel: "email",
  customer: { id: 7, email: "Client@Example.com", firstname: "Ana", lastname: "Bo" },
  created_datetime: "2026-12-09T10:00:00+00:00",
  updated_datetime: "2026-12-10T08:30:00+00:00",
  excerpt: "Bonjour, ma commande #8101...",
};

describe("configuration", () => {
  it("reads the subdomain whatever shape the variable has", () => {
    expect(gorgiasDomain("acme")).toBe("acme");
    expect(gorgiasDomain("acme.gorgias.com")).toBe("acme");
    expect(gorgiasDomain("https://Acme.gorgias.com/app/tickets")).toBe("acme");
    expect(gorgiasDomain("")).toBeNull();
    expect(gorgiasDomain("not a domain!")).toBeNull();
  });

  it("is configured only with the three variables", () => {
    expect(isGorgiasConfigured(ENV)).toBe(true);
    expect(isGorgiasConfigured({ ...ENV, GORGIAS_API_KEY: "" })).toBe(false);
    expect(isGorgiasConfigured({})).toBe(false);
    expect(gorgiasConfig(ENV)).toEqual({ domain: "acme", email: "agent@example.com", apiKey: "k" });
  });

  it("builds the API base and the ticket link a person opens", () => {
    expect(gorgiasApiBase("acme")).toBe("https://acme.gorgias.com/api");
    expect(gorgiasTicketUrl("acme", 4242)).toBe("https://acme.gorgias.com/app/ticket/4242");
  });
});

describe("a ticket as a screen shows it", () => {
  it("keeps id, subject, status, customer, dates and the link", () => {
    expect(mapTicket(ticketJson, "acme")).toEqual({
      id: 4242,
      subject: "Où est ma commande ?",
      status: "open",
      channel: "email",
      customerEmail: "client@example.com",
      customerName: "Ana Bo",
      createdAt: "2026-12-09T10:00:00+00:00",
      updatedAt: "2026-12-10T08:30:00+00:00",
      excerpt: "Bonjour, ma commande #8101...",
      url: "https://acme.gorgias.com/app/ticket/4242",
    });
  });

  it("refuses what is not a ticket", () => {
    expect(mapTicket(null, "acme")).toBeNull();
    expect(mapTicket({ subject: "no id" }, "acme")).toBeNull();
  });
});

describe("writes stay off", () => {
  it("needs the connector and SAV_ACTIONS_ENABLED", () => {
    expect(canWriteGorgias(ENV)).toBe(false);
    expect(canWriteGorgias({ ...ENV, SAV_ACTIONS_ENABLED: "1" })).toBe(true);
    expect(canWriteGorgias({ SAV_ACTIONS_ENABLED: "1" })).toBe(false);
  });

  it("refuses a note and a ticket without the switch, without calling the network", async () => {
    const fetch = vi.fn();
    expect(await addInternalNote(4242, "note", { env: ENV, fetch })).toEqual({ ok: false, error: GORGIAS_WRITES_OFF });
    expect(await createTicket({ customerEmail: "c@example.com", subject: "s", bodyText: "b" }, { env: ENV, fetch })).toEqual({ ok: false, error: GORGIAS_WRITES_OFF });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says when nothing is configured, without calling the network", async () => {
    const fetch = vi.fn();
    expect(await listOpenTickets({}, { env: {}, fetch })).toEqual({ ok: false, error: GORGIAS_NOT_CONFIGURED });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("reads", () => {
  it("lists open tickets with basic auth and maps them", async () => {
    const fetch = vi.fn(async () => jsonResponse(200, { data: [ticketJson, { nonsense: true }] }));
    const res = await listOpenTickets({ limit: 5 }, { env: ENV, fetch: fetch as unknown as typeof globalThis.fetch });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.map((t) => t.id)).toEqual([4242]);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://acme.gorgias.com/api/tickets?status=open&order_by=updated_datetime:desc&limit=5");
    expect(String((init.headers as Record<string, string>).authorization)).toMatch(/^Basic /);
  });

  it("finds the customer by e-mail, then their tickets; no customer = no ticket, not an error", async () => {
    const fetch = vi.fn(async (url: string) =>
      url.includes("/customers?") ? jsonResponse(200, { data: [{ id: 7 }] }) : jsonResponse(200, { data: [ticketJson] })
    );
    const res = await searchTicketsByEmail("Client@Example.com", { env: ENV, fetch: fetch as unknown as typeof globalThis.fetch });
    expect(res).toEqual({ ok: true, data: [mapTicket(ticketJson, "acme")] });
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://acme.gorgias.com/api/customers?email=client%40example.com&limit=5");
    expect(String(fetch.mock.calls[1]?.[0])).toContain("/tickets?customer_id=7");

    const none = vi.fn(async () => jsonResponse(200, { data: [] }));
    expect(await searchTicketsByEmail("nobody@example.com", { env: ENV, fetch: none as unknown as typeof globalThis.fetch })).toEqual({ ok: true, data: [] });
    expect(none).toHaveBeenCalledTimes(1);
  });

  it("turns an API refusal into words, never an exception", async () => {
    const fetch = vi.fn(async () => jsonResponse(401, { error: { msg: "Invalid credentials" } }));
    expect(await listOpenTickets({}, { env: ENV, fetch: fetch as unknown as typeof globalThis.fetch })).toEqual({ ok: false, error: "Gorgias a répondu 401 : Invalid credentials" });
    const down = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const res = await listOpenTickets({}, { env: ENV, fetch: down as unknown as typeof globalThis.fetch });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("injoignable");
  });
});
