import { describe, expect, it, vi } from "vitest";
import {
  GORGIAS_NOT_CONFIGURED,
  GORGIAS_WRITES_OFF,
  addInternalNote,
  canWriteGorgias,
  createTicket,
  getAccount,
  getTicketDetail,
  gorgiasApiBase,
  gorgiasConfig,
  gorgiasDomain,
  gorgiasEnvStatus,
  gorgiasTicketUrl,
  isGorgiasConfigured,
  listOpenTickets,
  mapMessage,
  mapTicket,
  replyRoute,
  searchTicketsByEmail,
  sendEmailReply,
  type GorgiasEnv,
} from "../gorgias";
import { CUT_NOTE } from "../gorgiasText";

const ENV: GorgiasEnv = { GORGIAS_DOMAIN: "acme", GORGIAS_USER_EMAIL: "agent@example.com", GORGIAS_API_KEY: "k-secret-123" };
const WRITE_ENV: GorgiasEnv = { ...ENV, SAV_ACTIONS_ENABLED: "1" };

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const asFetch = (f: unknown) => f as typeof globalThis.fetch;

const ticketJson = {
  id: 4242,
  subject: "Où est ma commande ?",
  status: "open",
  channel: "email",
  customer: { id: 7, email: "Client@Example.com", firstname: "Ana", lastname: "Bo" },
  assignee_user: { id: 3, name: "Léa", email: "lea@example.com" },
  messages_count: 2,
  created_datetime: "2026-12-09T10:00:00+00:00",
  updated_datetime: "2026-12-10T08:30:00+00:00",
  excerpt: "Bonjour, ma commande #8101...",
};

const customerEmail = {
  id: 11,
  channel: "email",
  via: "email",
  from_agent: false,
  public: true,
  sender: { id: 7, email: "client@example.com", name: "Ana Bo" },
  source: { type: "email", from: { address: "Client@Example.com", name: "Ana Bo" }, to: [{ address: "support@shop.example" }] },
  subject: "Où est ma commande ?",
  body_text: "Bonjour, ma commande #8101 n'est pas arrivée.\n\n> ancien message cité",
  stripped_text: "Bonjour, ma commande #8101 n'est pas arrivée.",
  created_datetime: "2026-12-09T10:00:00+00:00",
};
const agentEmail = {
  id: 12,
  channel: "email",
  via: "helpdesk",
  from_agent: true,
  public: true,
  sender: { id: 3, email: "lea@example.com", name: "Léa" },
  source: { type: "email", from: { address: "hello@shop.example" }, to: [{ address: "client@example.com" }] },
  body_html: "<p>Bonjour Ana,</p><p>Elle part demain &amp; vous aurez le suivi.</p>",
  created_datetime: "2026-12-09T12:00:00+00:00",
};
const note = { id: 13, channel: "internal-note", via: "helpdesk", from_agent: true, public: false, sender: { email: "lea@example.com" }, body_text: "Vérifié : paire arrivée", created_datetime: "2026-12-09T11:00:00+00:00" };

describe("configuration", () => {
  it("reads the subdomain whatever shape the variable has", () => {
    expect(gorgiasDomain("acme")).toBe("acme");
    expect(gorgiasDomain("acme.gorgias.com")).toBe("acme");
    expect(gorgiasDomain("https://Acme.gorgias.com/app/tickets")).toBe("acme");
    expect(gorgiasDomain("https://acme.gorgias.com/api/")).toBe("acme");
    expect(gorgiasDomain("")).toBeNull();
    expect(gorgiasDomain("not a domain!")).toBeNull();
  });

  it("is configured only with the three variables, the e-mail also under GORGIAS_EMAIL", () => {
    expect(isGorgiasConfigured(ENV)).toBe(true);
    expect(isGorgiasConfigured({ ...ENV, GORGIAS_API_KEY: "" })).toBe(false);
    expect(isGorgiasConfigured({})).toBe(false);
    expect(gorgiasConfig(ENV)).toEqual({ domain: "acme", email: "agent@example.com", apiKey: "k-secret-123" });
    expect(gorgiasConfig({ GORGIAS_DOMAIN: "acme", GORGIAS_EMAIL: "other@example.com", GORGIAS_API_KEY: "k" })).toEqual({ domain: "acme", email: "other@example.com", apiKey: "k" });
  });

  it("names the missing and unreadable variables, never their values", () => {
    expect(gorgiasEnvStatus({})).toEqual({ configured: false, missing: ["GORGIAS_DOMAIN", "GORGIAS_USER_EMAIL", "GORGIAS_API_KEY"], invalid: [], domain: null });
    expect(gorgiasEnvStatus({ GORGIAS_DOMAIN: "acme", GORGIAS_API_KEY: "k" }).missing).toEqual(["GORGIAS_USER_EMAIL"]);
    const bad = gorgiasEnvStatus({ GORGIAS_DOMAIN: "not a domain!", GORGIAS_EMAIL: "k-secret-123", GORGIAS_API_KEY: "k-secret-123" });
    expect(bad.configured).toBe(false);
    expect(bad.missing).toEqual([]);
    expect(bad.invalid.map((i) => i.name)).toEqual(["GORGIAS_DOMAIN", "GORGIAS_EMAIL"]);
    expect(JSON.stringify(bad)).not.toContain("k-secret-123");
    expect(JSON.stringify(gorgiasEnvStatus(ENV))).not.toContain("k-secret-123");
    expect(gorgiasEnvStatus(ENV)).toEqual({ configured: true, missing: [], invalid: [], domain: "acme" });
  });

  it("builds the API base and the ticket link a person opens", () => {
    expect(gorgiasApiBase("acme")).toBe("https://acme.gorgias.com/api");
    expect(gorgiasTicketUrl("acme", 4242)).toBe("https://acme.gorgias.com/app/ticket/4242");
  });
});

describe("a ticket and its messages as a screen shows them", () => {
  it("keeps id, subject, status, customer, agent, dates and the link", () => {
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
      assignee: "Léa",
      messagesCount: 2,
      url: "https://acme.gorgias.com/app/ticket/4242",
    });
  });

  it("refuses what is not a ticket or a message", () => {
    expect(mapTicket(null, "acme")).toBeNull();
    expect(mapTicket({ subject: "no id" }, "acme")).toBeNull();
    expect(mapMessage({ body_text: "no id" })).toBeNull();
  });

  it("tells the customer, the team and the internal notes apart, and keeps the text without the quoted mail", () => {
    const inMsg = mapMessage(customerEmail)!;
    expect(inMsg).toMatchObject({ id: 11, kind: "CUSTOMER", senderName: "Ana Bo", text: "Bonjour, ma commande #8101 n'est pas arrivée.", sourceFrom: "client@example.com", sourceTo: ["support@shop.example"], failed: false });
    const outMsg = mapMessage(agentEmail)!;
    expect(outMsg.kind).toBe("AGENT");
    expect(outMsg.text).toBe("Bonjour Ana,\nElle part demain & vous aurez le suivi.");
    expect(mapMessage(note)!.kind).toBe("NOTE");
    expect(mapMessage({ ...agentEmail, failed_datetime: "2026-12-09T12:01:00+00:00" })!.failed).toBe(true);
  });

  it("cuts a long message for the screen and says so, an HTML-only one full of unclosed « < » included, in no time", () => {
    const long = mapMessage({ ...customerEmail, stripped_text: `Bonjour ${"x".repeat(10_000)}`, body_text: null })!;
    expect(long.text.length).toBeLessThanOrEqual(6_000);
    expect(long.text.startsWith("Bonjour x")).toBe(true);
    expect(long.text.endsWith(CUT_NOTE)).toBe(true);
    const started = performance.now();
    const htmlOnly = mapMessage({ ...agentEmail, body_html: `<div>Bonjour ${"<".repeat(300_000)}</div>` })!;
    expect(performance.now() - started).toBeLessThan(50);
    expect(htmlOnly.text.length).toBeLessThanOrEqual(6_000);
    expect(htmlOnly.text.startsWith("Bonjour <<<")).toBe(true);
    expect(htmlOnly.text.endsWith(CUT_NOTE)).toBe(true);
    expect(mapMessage(customerEmail)!.text).not.toContain(CUT_NOTE);
  });
});

describe("how a reply leaves", () => {
  const ticket = mapTicket(ticketJson, "acme")!;
  const msgs = [customerEmail, note, agentEmail].map((m) => mapMessage(m)!);

  it("goes to the customer, from the address our side last wrote from, with one Re:", () => {
    expect(replyRoute(ticket, msgs)).toEqual({ ok: true, from: "hello@shop.example", to: "client@example.com", toName: "Ana Bo", subject: "Re: Où est ma commande ?" });
    expect(replyRoute({ ...ticket, subject: "RE: colis" }, msgs)).toMatchObject({ ok: true, subject: "RE: colis" });
  });

  it("uses the address the customer wrote to when we never answered", () => {
    expect(replyRoute(ticket, [msgs[0]])).toMatchObject({ ok: true, from: "support@shop.example", to: "client@example.com" });
  });

  it("refuses a ticket without e-mail, or without the shop's address", () => {
    const chat = mapMessage({ ...customerEmail, channel: "chat", source: { type: "chat" } })!;
    const r = replyRoute({ ...ticket, channel: "chat" }, [chat]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("chat");
    const noShop = mapMessage({ ...customerEmail, source: { type: "email", from: { address: "client@example.com" }, to: [] } })!;
    expect(replyRoute(ticket, [noShop])).toMatchObject({ ok: false });
  });
});

describe("writes stay off", () => {
  it("needs the connector and SAV_ACTIONS_ENABLED", () => {
    expect(canWriteGorgias(ENV)).toBe(false);
    expect(canWriteGorgias(WRITE_ENV)).toBe(true);
    expect(canWriteGorgias({ SAV_ACTIONS_ENABLED: "1" })).toBe(false);
  });

  it("refuses a note, a reply and a ticket without the switch, without calling the network", async () => {
    const fetch = vi.fn();
    expect(await addInternalNote(4242, "note", { env: ENV, fetch: asFetch(fetch) })).toEqual({ ok: false, error: GORGIAS_WRITES_OFF, status: 403 });
    expect(await sendEmailReply(4242, { from: "hello@shop.example", to: "c@example.com", subject: "Re: x", text: "b" }, { env: ENV, fetch: asFetch(fetch) })).toMatchObject({ ok: false, error: GORGIAS_WRITES_OFF });
    expect(await createTicket({ customerEmail: "c@example.com", subject: "s", bodyText: "b" }, { env: ENV, fetch: asFetch(fetch) })).toMatchObject({ ok: false, error: GORGIAS_WRITES_OFF });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says when nothing is configured, without calling the network", async () => {
    const fetch = vi.fn();
    expect(await listOpenTickets({}, { env: {}, fetch: asFetch(fetch) })).toEqual({ ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 });
    expect(await getTicketDetail(4242, { env: {}, fetch: asFetch(fetch) })).toMatchObject({ ok: false, error: GORGIAS_NOT_CONFIGURED });
    expect(await getAccount({ env: {}, fetch: asFetch(fetch) })).toMatchObject({ ok: false, error: GORGIAS_NOT_CONFIGURED });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("writes when switched on", () => {
  it("posts an internal note, never public, with the operation key", async () => {
    const fetch = vi.fn(async () => jsonResponse(201, { id: 99 }));
    const res = await addInternalNote(4242, "Paire arrivée\n<b>ok</b>", { env: WRITE_ENV, fetch: asFetch(fetch) }, { externalId: "gorgias-abc12345" });
    expect(res).toEqual({ ok: true, data: { id: 99 } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://acme.gorgias.com/api/tickets/4242/messages");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ channel: "internal-note", from_agent: true, public: false, body_text: "Paire arrivée\n<b>ok</b>", sender: { email: "agent@example.com" }, external_id: "gorgias-abc12345" });
    expect(body.body_html).toBe("<p>Paire arrivée<br>&lt;b&gt;ok&lt;/b&gt;</p>");
    expect(body.receiver).toBeUndefined();
  });

  it("posts an e-mail reply from the shop's address to the customer", async () => {
    const fetch = vi.fn(async () => jsonResponse(201, { id: 100 }));
    const res = await sendEmailReply(
      4242,
      { from: "hello@shop.example", to: "client@example.com", toName: "Ana Bo", subject: "Re: Où est ma commande ?", text: "Bonjour Ana,\n\nElle part demain.", externalId: "gorgias-xyz98765" },
      { env: WRITE_ENV, fetch: asFetch(fetch) }
    );
    expect(res).toEqual({ ok: true, data: { id: 100 } });
    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).toEqual({
      channel: "email",
      via: "api",
      from_agent: true,
      public: true,
      sender: { email: "agent@example.com" },
      receiver: { email: "client@example.com" },
      source: { type: "email", from: { address: "hello@shop.example" }, to: [{ address: "client@example.com", name: "Ana Bo" }] },
      subject: "Re: Où est ma commande ?",
      body_text: "Bonjour Ana,\n\nElle part demain.",
      body_html: "<p>Bonjour Ana,</p><p>Elle part demain.</p>",
      external_id: "gorgias-xyz98765",
    });
  });

  it("says a write that timed out may have been made", async () => {
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        })
    );
    const res = await addInternalNote(4242, "note", { env: WRITE_ENV, fetch: asFetch(hang), timeoutMs: 5 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("Vérifier dans Gorgias");
  });
});

describe("reads", () => {
  it("keeps the open tickets of the last updated ones, without spam or trash, and no status filter in the URL", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse(200, {
        data: [ticketJson, { ...ticketJson, id: 1, status: "closed" }, { ...ticketJson, id: 2, spam: true }, { ...ticketJson, id: 3, trashed_datetime: "2026-12-01T00:00:00+00:00" }, { nonsense: true }],
        meta: { next_cursor: null },
      })
    );
    const res = await listOpenTickets({ limit: 5 }, { env: ENV, fetch: asFetch(fetch) });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.map((t) => t.id)).toEqual([4242]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://acme.gorgias.com/api/tickets?order_by=updated_datetime:desc&limit=100&trashed=false");
    expect(String((init.headers as Record<string, string>).authorization)).toBe(`Basic ${Buffer.from("agent@example.com:k-secret-123").toString("base64")}`);
  });

  it("reads a second page when the first has too few open tickets, and keeps the first if the second fails", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { data: [ticketJson], meta: { next_cursor: "abc=" } }))
      .mockResolvedValueOnce(jsonResponse(200, { data: [{ ...ticketJson, id: 5 }], meta: { next_cursor: "def" } }));
    const res = await listOpenTickets({ limit: 5 }, { env: ENV, fetch: asFetch(fetch) });
    expect(res.ok && res.data.map((t) => t.id)).toEqual([4242, 5]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]?.[0])).toContain("&cursor=abc%3D");

    const half = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { data: [ticketJson], meta: { next_cursor: "abc" } }))
      .mockResolvedValueOnce(jsonResponse(500, { message: "boom" }));
    expect(await listOpenTickets({ limit: 5 }, { env: ENV, fetch: asFetch(half) })).toEqual({ ok: true, data: [mapTicket(ticketJson, "acme")] });
  });

  it("finds the customer by e-mail, then their tickets; no customer = no ticket, not an error", async () => {
    const fetch = vi.fn(async (url: string) =>
      url.includes("/customers?") ? jsonResponse(200, { data: [{ id: 7 }] }) : jsonResponse(200, { data: [ticketJson, { ...ticketJson, id: 8, spam: true }] })
    );
    const res = await searchTicketsByEmail("Client@Example.com", { env: ENV, fetch: asFetch(fetch) });
    expect(res).toEqual({ ok: true, data: [mapTicket(ticketJson, "acme")] });
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://acme.gorgias.com/api/customers?email=client%40example.com&limit=5");
    expect(String(fetch.mock.calls[1]?.[0])).toBe("https://acme.gorgias.com/api/tickets?customer_id=7&order_by=updated_datetime:desc&limit=30&trashed=false");

    const none = vi.fn(async () => jsonResponse(200, { data: [] }));
    expect(await searchTicketsByEmail("nobody@example.com", { env: ENV, fetch: asFetch(none) })).toEqual({ ok: true, data: [] });
    expect(none).toHaveBeenCalledTimes(1);
  });

  it("reads one ticket with its messages in time order, the orders it mentions and the reply route", async () => {
    const fetch = vi.fn(async () => jsonResponse(200, { ...ticketJson, language: "fr", messages: [agentEmail, customerEmail, note] }));
    const res = await getTicketDetail("4242", { env: ENV, fetch: asFetch(fetch) });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://acme.gorgias.com/api/tickets/4242");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.messages.map((m) => m.id)).toEqual([11, 13, 12]);
    expect(res.data.orderNames).toEqual(["#8101"]);
    expect(res.data.language).toBe("fr");
    expect(res.data.olderMessages).toBe(0);
    expect(res.data.reply).toMatchObject({ ok: true, from: "hello@shop.example", to: "client@example.com" });
  });

  it("shows the words and the order of a long HTML-only e-mail whose head is never closed", async () => {
    const html = `<html><head><meta charset="utf-8"><style>p{margin:0}</style><body><p>Bonjour, ma commande #8101 n'est pas arrivée.</p>${"<p>Message cité.</p>".repeat(4_000)}</body></html>`;
    const htmlOnly = { ...customerEmail, body_text: null, stripped_text: null, body_html: html };
    const fetch = vi.fn(async () => jsonResponse(200, { ...ticketJson, messages: [htmlOnly] }));
    const res = await getTicketDetail("4242", { env: ENV, fetch: asFetch(fetch) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.messages[0]?.text.startsWith("Bonjour, ma commande #8101 n'est pas arrivée.\nMessage cité.")).toBe(true);
    expect(res.data.messages[0]?.text.endsWith(CUT_NOTE)).toBe(true);
    expect(res.data.orderNames).toEqual(["#8101"]);
  });

  it("reads the newest messages from the messages list when the ticket does not carry them", async () => {
    const fetch = vi.fn(async (url: string) => (url.includes("/messages?") ? jsonResponse(200, { data: [customerEmail] }) : jsonResponse(200, ticketJson)));
    const res = await getTicketDetail(4242, { env: ENV, fetch: asFetch(fetch) });
    expect(String(fetch.mock.calls[1]?.[0])).toBe("https://acme.gorgias.com/api/messages?ticket_id=4242&order_by=created_datetime:desc&limit=100");
    expect(res.ok && res.data.messages.map((m) => m.id)).toEqual([11]);
    // The ticket says two messages, one came back: one older is not shown.
    expect(res.ok && res.data.olderMessages).toBe(1);
  });

  it("shows the last 50 messages, oldest first, and counts the ones left out", async () => {
    const many = Array.from({ length: 53 }, (_, i) => ({ ...customerEmail, id: 100 + i, created_datetime: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString() }));
    const fetch = vi.fn(async () => jsonResponse(200, { ...ticketJson, messages: [...many].reverse() }));
    const res = await getTicketDetail(4242, { env: ENV, fetch: asFetch(fetch) });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.messages).toHaveLength(50);
    expect(res.data.messages[0]?.id).toBe(103);
    expect(res.data.messages[49]?.id).toBe(152);
    expect(res.data.olderMessages).toBe(3);
  });

  it("names a ticket that does not exist, and a bad number without calling", async () => {
    const fetch = vi.fn(async () => jsonResponse(404, { error: { msg: "Not found" } }));
    expect(await getTicketDetail(77, { env: ENV, fetch: asFetch(fetch) })).toEqual({ ok: false, error: "Ticket 77 introuvable dans Gorgias.", status: 404 });
    const never = vi.fn();
    expect(await getTicketDetail("abc", { env: ENV, fetch: asFetch(never) })).toMatchObject({ ok: false, status: 400 });
    expect(never).not.toHaveBeenCalled();
  });

  it("reads the account for the live check", async () => {
    const fetch = vi.fn(async () => jsonResponse(200, { domain: "acme", status: { status: "active" }, created_datetime: "2024-01-01T00:00:00+00:00" }));
    expect(await getAccount({ env: ENV, fetch: asFetch(fetch) })).toEqual({ ok: true, data: { domain: "acme", status: "active" } });
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://acme.gorgias.com/api/account");
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].method).toBe("GET");
  });

  it("turns an API refusal into words, never an exception", async () => {
    const fetch = vi.fn(async () => jsonResponse(401, { error: { msg: "Invalid credentials" } }));
    expect(await listOpenTickets({}, { env: ENV, fetch: asFetch(fetch) })).toEqual({
      ok: false,
      error: "Gorgias a répondu 401 : Invalid credentials (vérifier GORGIAS_USER_EMAIL et GORGIAS_API_KEY)",
      status: 401,
    });
    const busy = vi.fn(async () => jsonResponse(429, { message: "Too many requests" }, { "retry-after": "12" }));
    expect(await listOpenTickets({}, { env: ENV, fetch: asFetch(busy) })).toMatchObject({ ok: false, status: 429, error: "Gorgias limite le nombre d'appels : réessayer dans 12 s." });
    const down = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const res = await listOpenTickets({}, { env: ENV, fetch: asFetch(down) });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("injoignable");
  });
});
