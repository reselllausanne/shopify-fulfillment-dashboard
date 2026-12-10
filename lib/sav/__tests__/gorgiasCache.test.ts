import { describe, expect, it, vi } from "vitest";
import { addInternalNote, createGorgiasReadCache, getTicketDetail, gorgiasReadCache, listOpenTickets, searchTicketsByEmail, type GorgiasEnv } from "../gorgias";

const ENV: GorgiasEnv = { GORGIAS_DOMAIN: "acme", GORGIAS_USER_EMAIL: "agent@example.com", GORGIAS_API_KEY: "k" };
const WRITE_ENV: GorgiasEnv = { ...ENV, SAV_ACTIONS_ENABLED: "1" };

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const asFetch = (f: unknown) => f as typeof globalThis.fetch;
const gets = (f: ReturnType<typeof vi.fn>) => f.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? "GET") === "GET");

const ticket = { id: 4242, subject: "Où est ma commande ?", status: "open", channel: "email", customer: { id: 7, email: "client@example.com" }, messages: [] };

/** Fake Gorgias: a page of tickets, a customer, one ticket; a write gets an id. Every call is kept. */
const fakeGorgias = () =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "GET") return json(201, { id: 555 });
    if (url.includes("/customers?")) return json(200, { data: [{ id: 7 }] });
    if (url.includes("/tickets/")) return json(200, ticket);
    return json(200, { data: [ticket], meta: { next_cursor: null } });
  });

/** A clock the test moves by hand. */
function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

/** A call held until the test lets it go. */
function gate() {
  let open: () => void = () => {};
  const shut = new Promise<void>((resolve) => (open = resolve));
  return { shut, open: () => open() };
}

describe("the screens' memory of Gorgias reads", () => {
  it("answers the same read from memory for a minute, then asks Gorgias again", async () => {
    const c = clock();
    const cache = createGorgiasReadCache({ now: c.now });
    const fetch = fakeGorgias();
    const deps = { env: ENV, fetch: asFetch(fetch), cache };
    const first = await listOpenTickets({ limit: 20 }, deps);
    c.advance(59_000);
    // Another tab, another screen with another limit: the same page of Gorgias.
    expect(await listOpenTickets({ limit: 30 }, deps)).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    c.advance(1_000);
    await listOpenTickets({ limit: 20 }, deps);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps one ticket 30 s only: a person reads it to answer", async () => {
    const c = clock();
    const cache = createGorgiasReadCache({ now: c.now });
    const fetch = fakeGorgias();
    const deps = { env: ENV, fetch: asFetch(fetch), cache };
    await getTicketDetail(4242, deps);
    c.advance(29_000);
    await getTicketDetail(4242, deps);
    expect(fetch).toHaveBeenCalledTimes(1);
    c.advance(1_000);
    await getTicketDetail(4242, deps);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("asks Gorgias at once on « Actualiser » (maxAgeMs 0) and keeps that newer answer for the next screens", async () => {
    const cache = createGorgiasReadCache();
    const fetch = fakeGorgias();
    const deps = { env: ENV, fetch: asFetch(fetch), cache };
    await getTicketDetail(4242, deps);
    await getTicketDetail(4242, { ...deps, maxAgeMs: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    await getTicketDetail(4242, deps);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps one answer per request and per account: another ticket or another account asks Gorgias", async () => {
    const cache = createGorgiasReadCache();
    const fetch = fakeGorgias();
    await getTicketDetail(4242, { env: ENV, fetch: asFetch(fetch), cache });
    await getTicketDetail(4243, { env: ENV, fetch: asFetch(fetch), cache });
    await getTicketDetail(4242, { env: { ...ENV, GORGIAS_DOMAIN: "other" }, fetch: asFetch(fetch), cache });
    expect(fetch).toHaveBeenCalledTimes(3);
    // The customer and their tickets: two calls, once, whatever the case of the e-mail.
    await searchTicketsByEmail("client@example.com", { env: ENV, fetch: asFetch(fetch), cache });
    await searchTicketsByEmail("Client@Example.com", { env: ENV, fetch: asFetch(fetch), cache });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("makes one call when two screens ask the same thing at the same time", async () => {
    const cache = createGorgiasReadCache();
    const g = gate();
    const fetch = vi.fn(async () => {
      await g.shut;
      return json(200, ticket);
    });
    const deps = { env: ENV, fetch: asFetch(fetch), cache };
    const both = Promise.all([getTicketDetail(4242, deps), getTicketDetail(4242, deps)]);
    g.open();
    const [a, b] = await both;
    expect(a.ok && b.ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps only answers that worked: after a limit or a refusal, the next read asks Gorgias again", async () => {
    const cache = createGorgiasReadCache();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json(429, { message: "Too many requests" }))
      .mockResolvedValueOnce(json(401, { error: { msg: "Invalid credentials" } }))
      .mockResolvedValueOnce(json(200, ticket));
    const deps = { env: ENV, fetch: asFetch(fetch), cache };
    expect(await getTicketDetail(4242, deps)).toMatchObject({ ok: false, status: 429 });
    expect(await getTicketDetail(4242, deps)).toMatchObject({ ok: false, status: 401 });
    expect((await getTicketDetail(4242, deps)).ok).toBe(true);
    expect(await getTicketDetail(4242, deps)).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(cache.size).toBe(1);
  });

  it("forgets everything after a write through the app, even a failed one: the note shows at once", async () => {
    const cache = createGorgiasReadCache();
    const fetch = fakeGorgias();
    const deps = { env: WRITE_ENV, fetch: asFetch(fetch), cache };
    await getTicketDetail(4242, deps);
    await listOpenTickets({}, deps);
    expect(cache.size).toBe(2);
    expect((await addInternalNote(4242, "Paire arrivée", deps)).ok).toBe(true);
    expect(cache.size).toBe(0);
    await getTicketDetail(4242, deps);
    expect(gets(fetch)).toHaveLength(3);

    // Gorgias refused the note: it may still have been made, the memory is forgotten all the same.
    const refused = vi.fn(async (_url: string, init?: RequestInit) => ((init?.method ?? "GET") === "GET" ? json(200, ticket) : json(500, { message: "boom" })));
    await getTicketDetail(4242, { ...deps, fetch: asFetch(refused) });
    expect(cache.size).toBe(1);
    expect((await addInternalNote(4242, "Paire arrivée", { ...deps, fetch: asFetch(refused) })).ok).toBe(false);
    expect(cache.size).toBe(0);
  });

  it("clears the screens' shared memory after a write made without it (the path of the buttons)", async () => {
    gorgiasReadCache.clear();
    const fetch = fakeGorgias();
    await getTicketDetail(4242, { env: WRITE_ENV, fetch: asFetch(fetch), cache: gorgiasReadCache });
    expect(gorgiasReadCache.size).toBe(1);
    await addInternalNote(4242, "Vu", { env: WRITE_ENV, fetch: asFetch(fetch) });
    expect(gorgiasReadCache.size).toBe(0);
  });

  it("does not keep a read that was under way when a write happened: it may predate the write", async () => {
    const cache = createGorgiasReadCache();
    const g = gate();
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "GET") return json(201, { id: 9 });
      await g.shut;
      return json(200, ticket);
    });
    const deps = { env: WRITE_ENV, fetch: asFetch(fetch), cache };
    const slowRead = getTicketDetail(4242, deps);
    await addInternalNote(4242, "Vu", deps);
    g.open();
    expect((await slowRead).ok).toBe(true);
    expect(cache.size).toBe(0);
  });

  it("never reads from memory without being asked: no cache, every read asks Gorgias", async () => {
    const fetch = fakeGorgias();
    await getTicketDetail(4242, { env: ENV, fetch: asFetch(fetch) });
    await getTicketDetail(4242, { env: ENV, fetch: asFetch(fetch) });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("holds a bounded number of answers, the oldest dropped first", async () => {
    const cache = createGorgiasReadCache({ maxEntries: 2 });
    const load = (n: number) => () => Promise.resolve({ ok: true as const, data: n });
    await cache.read("a", load(1));
    await cache.read("b", load(2));
    await cache.read("c", load(3));
    expect(cache.size).toBe(2);
    const again = vi.fn(load(10));
    expect(await cache.read("a", again)).toEqual({ ok: true, data: 10 });
    expect(again).toHaveBeenCalledTimes(1);
    expect(await cache.read("c", load(30))).toEqual({ ok: true, data: 3 });
  });
});
