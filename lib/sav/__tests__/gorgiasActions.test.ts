import { describe, expect, it, vi } from "vitest";
import { GORGIAS_SENDING_OFF, GorgiasActionError, createGorgiasActions, readGorgiasActionInput, signedNote } from "../gorgiasActions";
import { createGorgiasReadCache, getTicketDetail, type GorgiasEnv } from "../gorgias";

const ENV: GorgiasEnv = { GORGIAS_DOMAIN: "acme", GORGIAS_USER_EMAIL: "agent@example.com", GORGIAS_API_KEY: "k" };
const ON: GorgiasEnv = { ...ENV, SAV_ACTIONS_ENABLED: "1" };
const OP = "gorgias-0123456789abcdef";

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const emailTicket = (extraMessages: unknown[] = []) => ({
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
      public: true,
      sender: { email: "client@example.com", name: "Ana Bo" },
      source: { type: "email", from: { address: "client@example.com" }, to: [{ address: "support@shop.example" }] },
      body_text: "Bonjour, ma commande #8101 ?",
      created_datetime: "2026-12-09T10:00:00+00:00",
    },
    ...extraMessages,
  ],
});

/** Fake Gorgias: the ticket on GET, the new message's id on POST. Every call is kept. */
function fakeGorgias(ticket: unknown = emailTicket()) {
  return vi.fn(async (_url: string, init?: RequestInit) => ((init?.method ?? "GET") === "GET" ? json(200, ticket) : json(201, { id: 555 })));
}
const posts = (f: ReturnType<typeof fakeGorgias>) => f.mock.calls.filter((c) => (c[1]?.method ?? "GET") === "POST");

describe("reading the request", () => {
  it("takes a note or a reply on a ticket number, nothing else", () => {
    expect(readGorgiasActionInput({ kind: "note", ticketId: 4242, text: " Vu \r\n ok " })).toEqual({ kind: "NOTE", ticketId: 4242, text: "Vu \n ok" });
    expect(readGorgiasActionInput({ kind: "REPLY", ticketId: "4242", text: "x" })).toEqual({ kind: "REPLY", ticketId: 4242, text: "x" });
    expect(readGorgiasActionInput({ kind: "REFUND", ticketId: 4242, text: "x" })).toBeNull();
    expect(readGorgiasActionInput({ kind: "NOTE", ticketId: "42abc", text: "x" })).toBeNull();
    expect(readGorgiasActionInput({ kind: "NOTE", ticketId: -1, text: "x" })).toBeNull();
  });

  it("signs a note with who wrote it", () => {
    expect(signedNote("Paire arrivée", "sav")).toBe("Paire arrivée\n\n(SAV, depuis l'app)");
    expect(signedNote("ok", "admin")).toBe("ok\n\n(Théo, depuis l'app)");
  });
});

describe("preview: reads only, always available", () => {
  it("shows the signed note, and that nothing leaves while the switch is off", async () => {
    const fetch = fakeGorgias();
    const p = await createGorgiasActions({ env: ENV, fetch: fetch as unknown as typeof globalThis.fetch }).preview({ kind: "NOTE", ticketId: 4242, text: "Paire arrivée" }, "sav");
    expect(p).toMatchObject({ kind: "NOTE", ticketId: 4242, text: "Paire arrivée\n\n(SAV, depuis l'app)", enabled: false, reversible: true, authorization: { ok: true }, to: null });
    expect(p.summary.join(" ")).toContain("le client ne la reçoit pas");
    expect(posts(fetch)).toHaveLength(0);
  });

  it("shows where a reply goes, from which address, and that it cannot be recalled", async () => {
    const fetch = fakeGorgias();
    const p = await createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).preview({ kind: "REPLY", ticketId: 4242, text: "Bonjour Ana" }, "sav");
    expect(p).toMatchObject({ kind: "REPLY", text: "Bonjour Ana", to: "client@example.com", toName: "Ana Bo", from: "support@shop.example", subject: "Re: Où est ma commande ?", enabled: true, reversible: false, authorization: { ok: true } });
    expect(p.summary.join(" ")).toContain("ne peut pas être repris");
    expect(posts(fetch)).toHaveLength(0);
  });

  it("refuses a reply from the warehouse, and a reply on a ticket without e-mail", async () => {
    const fetch = fakeGorgias();
    const actions = createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch });
    expect((await actions.preview({ kind: "REPLY", ticketId: 4242, text: "Bonjour" }, "logistics")).authorization).toEqual({ ok: false, reason: "Seuls le SAV et Théo répondent aux clients." });
    expect((await actions.preview({ kind: "NOTE", ticketId: 4242, text: "Colis parti" }, "logistics")).authorization).toEqual({ ok: true });

    const chat = { ...emailTicket(), channel: "chat", messages: [{ id: 1, channel: "chat", from_agent: false, body_text: "hello", created_datetime: "2026-12-09T10:00:00+00:00" }] };
    const p = await createGorgiasActions({ env: ON, fetch: fakeGorgias(chat) as unknown as typeof globalThis.fetch }).preview({ kind: "REPLY", ticketId: 4242, text: "Bonjour" }, "sav");
    expect(p.authorization.ok).toBe(false);
    expect(p.to).toBeNull();
  });

  it("asks for a text, and says when Gorgias is not wired", async () => {
    const fetch = fakeGorgias();
    await expect(createGorgiasActions({ env: ENV, fetch: fetch as unknown as typeof globalThis.fetch }).preview({ kind: "NOTE", ticketId: 4242, text: " " }, "sav")).rejects.toMatchObject({ status: 400 });
    await expect(createGorgiasActions({ env: {}, fetch: fetch as unknown as typeof globalThis.fetch }).preview({ kind: "NOTE", ticketId: 4242, text: "ok" }, "sav")).rejects.toMatchObject({ status: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("names a ticket Gorgias does not know", async () => {
    const fetch = vi.fn(async () => json(404, { error: { msg: "Not found" } }));
    await expect(createGorgiasActions({ env: ENV, fetch: fetch as unknown as typeof globalThis.fetch }).preview({ kind: "NOTE", ticketId: 9, text: "ok" }, "sav")).rejects.toMatchObject({ status: 404, message: "Ticket 9 introuvable dans Gorgias." });
  });

  it("says Gorgias refused the key, never with a 401 (the screens read a 401 as an expired session)", async () => {
    const fetch = vi.fn(async () => json(401, { error: { msg: "Invalid credentials" } }));
    const run = createGorgiasActions({ env: ENV, fetch: fetch as unknown as typeof globalThis.fetch }).preview({ kind: "NOTE", ticketId: 4242, text: "ok" }, "sav");
    await expect(run).rejects.toMatchObject({ status: 502 });
    await expect(run).rejects.toThrow(/GORGIAS_API_KEY/);
  });
});

describe("execution: behind SAV_ACTIONS_ENABLED", () => {
  it("refuses while the switch is off, before any call", async () => {
    const fetch = fakeGorgias();
    const run = createGorgiasActions({ env: ENV, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "REPLY", ticketId: 4242, text: "Bonjour", opKey: OP }, "admin");
    await expect(run).rejects.toBeInstanceOf(GorgiasActionError);
    await expect(run).rejects.toMatchObject({ status: 403, message: GORGIAS_SENDING_OFF });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a missing operation key without calling", async () => {
    const fetch = fakeGorgias();
    await expect(createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "NOTE", ticketId: 4242, text: "ok", opKey: "x" }, "sav")).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("adds the note, signed, with the operation key on the message", async () => {
    const fetch = fakeGorgias();
    const done = await createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "NOTE", ticketId: 4242, text: "Paire arrivée", opKey: OP }, "sav");
    expect(done).toEqual({ message: "Note ajoutée au ticket dans Gorgias.", messageId: 555, repeated: false });
    const [[url, init]] = posts(fetch) as unknown as [string, RequestInit][];
    expect(url).toBe("https://acme.gorgias.com/api/tickets/4242/messages");
    expect(JSON.parse(String(init.body))).toMatchObject({ channel: "internal-note", public: false, body_text: "Paire arrivée\n\n(SAV, depuis l'app)", external_id: OP });
  });

  it("sends the reply to the address the preview showed", async () => {
    const fetch = fakeGorgias();
    const done = await createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute(
      { kind: "REPLY", ticketId: 4242, text: "Bonjour Ana,\n\nElle part demain.", opKey: OP, expectedTo: "Client@Example.com" },
      "sav"
    );
    expect(done).toEqual({ message: "Réponse envoyée au client par Gorgias.", messageId: 555, repeated: false });
    const body = JSON.parse(String((posts(fetch)[0] as unknown as [string, RequestInit])[1].body));
    expect(body).toMatchObject({ channel: "email", receiver: { email: "client@example.com" }, source: { from: { address: "support@shop.example" }, to: [{ address: "client@example.com" }] }, body_text: "Bonjour Ana,\n\nElle part demain.", external_id: OP });
  });

  it("refuses when the customer's address changed since the preview, without sending", async () => {
    const fetch = fakeGorgias();
    await expect(
      createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "REPLY", ticketId: 4242, text: "Bonjour", opKey: OP, expectedTo: "old@example.com" }, "sav")
    ).rejects.toMatchObject({ status: 409 });
    expect(posts(fetch)).toHaveLength(0);
  });

  it("does not send twice: the same key already on the ticket is the same message", async () => {
    const sent = { id: 77, channel: "email", from_agent: true, public: true, external_id: OP, body_text: "Bonjour", created_datetime: "2026-12-09T11:00:00+00:00" };
    const fetch = fakeGorgias(emailTicket([sent]));
    const done = await createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "REPLY", ticketId: 4242, text: "Bonjour", opKey: OP }, "sav");
    expect(done).toEqual({ message: "Cette réponse est déjà partie.", messageId: 77, repeated: true });
    expect(posts(fetch)).toHaveLength(0);
  });

  it("does not call a reply sent when Gorgias could not deliver it, and does not send it again", async () => {
    const failed = { id: 78, channel: "email", from_agent: true, public: true, external_id: OP, body_text: "Bonjour", created_datetime: "2026-12-09T11:00:00+00:00", failed_datetime: "2026-12-09T11:00:05+00:00" };
    const fetch = fakeGorgias(emailTicket([failed]));
    const run = createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "REPLY", ticketId: 4242, text: "Bonjour", opKey: OP }, "sav");
    await expect(run).rejects.toMatchObject({ status: 409 });
    await expect(run).rejects.toThrow(/n'a pas pu l'envoyer/);
    expect(posts(fetch)).toHaveLength(0);
  });

  it("refuses a reply from the warehouse even with the switch on", async () => {
    const fetch = fakeGorgias();
    await expect(createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "REPLY", ticketId: 4242, text: "Bonjour", opKey: OP }, "logistics")).rejects.toMatchObject({ status: 403 });
    expect(posts(fetch)).toHaveLength(0);
  });

  it("says Gorgias refused, in words", async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => ((init?.method ?? "GET") === "GET" ? json(200, emailTicket()) : json(400, { error: { msg: "Invalid sender" } })));
    await expect(createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch }).execute({ kind: "NOTE", ticketId: 4242, text: "ok", opKey: OP }, "admin")).rejects.toMatchObject({
      status: 502,
      message: "Gorgias a répondu 400 : Invalid sender",
    });
  });
});

describe("the buttons never answer from the screens' memory", () => {
  /** The screens read the ticket a moment ago, as it was then: it sits in memory. */
  async function rememberedTicket(ticket: unknown) {
    const cache = createGorgiasReadCache();
    await getTicketDetail(4242, { env: ON, fetch: fakeGorgias(ticket) as unknown as typeof globalThis.fetch, cache });
    expect(cache.size).toBe(1);
    return cache;
  }

  it("the click re-reads the live ticket: a message already there (an earlier click whose answer was lost) is not sent again", async () => {
    const cache = await rememberedTicket(emailTicket());
    const sent = { id: 77, channel: "internal-note", from_agent: true, public: false, external_id: OP, body_text: "Paire arrivée", created_datetime: "2026-12-10T09:00:00+00:00" };
    const fetch = fakeGorgias(emailTicket([sent]));
    const done = await createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch, cache }).execute({ kind: "NOTE", ticketId: 4242, text: "Paire arrivée", opKey: OP }, "sav");
    expect(done).toEqual({ message: "Cette note est déjà sur le ticket.", messageId: 77, repeated: true });
    expect(posts(fetch)).toHaveLength(0);
  });

  it("the preview shows where the reply goes now, not where it went a minute ago", async () => {
    const cache = await rememberedTicket(emailTicket());
    const moved = emailTicket([
      {
        id: 12,
        channel: "email",
        from_agent: false,
        public: true,
        sender: { email: "ana.new@example.com", name: "Ana Bo" },
        source: { type: "email", from: { address: "ana.new@example.com" }, to: [{ address: "support@shop.example" }] },
        body_text: "Nouvelle adresse",
        created_datetime: "2026-12-10T09:00:00+00:00",
      },
    ]);
    const fetch = fakeGorgias(moved);
    const p = await createGorgiasActions({ env: ON, fetch: fetch as unknown as typeof globalThis.fetch, cache }).preview({ kind: "REPLY", ticketId: 4242, text: "Bonjour Ana" }, "sav");
    expect(p.to).toBe("ana.new@example.com");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
