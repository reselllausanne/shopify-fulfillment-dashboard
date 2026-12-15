import { isSavActionsEnabled } from "./actions";
import { gorgiasReadCache, type GorgiasReadCache } from "./gorgiasCache";
import { isEmail, readGorgiasEnv, type GorgiasEnv } from "./gorgiasEnv";
import { channelWord, clipText, htmlToText, orderNamesInText, replySubject, textToHtml } from "./gorgiasText";

export { createGorgiasReadCache, gorgiasReadCache, type GorgiasReadCache } from "./gorgiasCache";
export { gorgiasDomain, gorgiasEnvStatus, type GorgiasEnv, type GorgiasEnvStatus } from "./gorgiasEnv";

/**
 * Gorgias ("Georgia" in Théo's words): the customer-service mailbox. REST API, one account per shop
 * (`https://<domain>.gorgias.com/api/`), basic auth with an agent's e-mail and an API key.
 *
 * Reads (open tickets, a customer's tickets, one ticket with its messages, the account) work as soon as the
 * three variables are set. Writes (an internal note, a reply to the customer, a ticket) also need
 * SAV_ACTIONS_ENABLED=1, the same switch as every other customer-service action: off by default, nothing leaves
 * this server. No call ever throws to a screen: the answer is `{ ok: false, error }`.
 *
 * Variables (lib/sav/gorgiasEnv.ts): GORGIAS_DOMAIN (the subdomain, "resell-lausanne" for
 * resell-lausanne.gorgias.com), GORGIAS_USER_EMAIL (the agent whose key it is; GORGIAS_EMAIL also read),
 * GORGIAS_API_KEY. In Gorgias: Settings → REST API.
 */

export type GorgiasConfig = { domain: string; email: string; apiKey: string };

export type GorgiasTicket = {
  id: number;
  subject: string | null;
  status: string | null;
  channel: string | null;
  customerEmail: string | null;
  customerName: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  excerpt: string | null;
  /** Agent the ticket is assigned to, by name or e-mail. */
  assignee: string | null;
  messagesCount: number | null;
  /** The ticket in the Gorgias app, for a person. */
  url: string;
};

export type GorgiasMessageKind = "CUSTOMER" | "AGENT" | "NOTE";

export type GorgiasMessage = {
  id: number;
  kind: GorgiasMessageKind;
  channel: string | null;
  senderName: string | null;
  senderEmail: string | null;
  subject: string | null;
  /** Plain text, without the quoted previous messages when Gorgias gives that version. Cut at 6 000 characters, the cut said at the end. */
  text: string;
  createdAt: string | null;
  /** Gorgias could not send it (an agent's message). */
  failed: boolean;
  /** Our own reference on messages sent from the app: the operation key. */
  externalId: string | null;
  /** Address it was sent from and to, as Gorgias routed it. */
  sourceFrom: string | null;
  sourceTo: string[];
};

/** How a reply by e-mail would leave from the app, or why it cannot. */
export type GorgiasReplyRoute = { ok: true; from: string; to: string; toName: string | null; subject: string } | { ok: false; reason: string };

export type GorgiasTicketDetail = GorgiasTicket & {
  language: string | null;
  messages: GorgiasMessage[];
  /** Older messages left out of `messages` (the screen shows the last ones). */
  olderMessages: number;
  /** The shop's order numbers seen in the subject and the messages ("#8101"). */
  orderNames: string[];
  reply: GorgiasReplyRoute;
};

export type GorgiasAccount = { domain: string | null; status: string | null };

export type GorgiasResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number };

/** Injectable for tests: no network in vitest. */
export type GorgiasDeps = {
  fetch?: typeof fetch;
  env?: GorgiasEnv;
  timeoutMs?: number;
  /**
   * For the screens' reads: answers kept a short while (lib/sav/gorgiasCache.ts), to stay under Gorgias' limit of
   * calls. Left out, every read asks Gorgias: the re-read before a write must.
   */
  cache?: GorgiasReadCache | null;
  /** The oldest kept answer this read accepts, in ms (0: ask Gorgias now and keep the new answer). */
  maxAgeMs?: number;
};

export const GORGIAS_NOT_CONFIGURED = "Gorgias pas branché : variables GORGIAS_DOMAIN, GORGIAS_USER_EMAIL, GORGIAS_API_KEY à poser sur le serveur.";
export const GORGIAS_WRITES_OFF = "actions SAV désactivées";
const TIMEOUT_MS = 8_000;
/** Messages shown for one ticket: the last ones. */
export const MAX_TICKET_MESSAGES = 50;
const MESSAGE_CHARS = 6_000;
/** One ticket is read by a person about to answer: a kept answer is at most this old (lists: the cache's 60 s). */
export const GORGIAS_TICKET_MAX_AGE_MS = 30_000;
/** Pages of 100 tickets read to find the open ones (the API has no status filter). */
const OPEN_TICKET_PAGES = 2;

const text = (v: unknown, max = 500): string | null => {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  return s ? s.slice(0, max) : null;
};
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const positiveId = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const address = (v: unknown): string | null => {
  const s = text(v, 320)?.toLowerCase() ?? null;
  return s && isEmail(s) ? s : null;
};
const personName = (p: Record<string, unknown> | null): string | null =>
  text(p?.name, 120) ?? ([text(p?.firstname, 60), text(p?.lastname, 60)].filter(Boolean).join(" ") || null);

export function gorgiasConfig(env: GorgiasEnv = process.env): GorgiasConfig | null {
  return readGorgiasEnv(env);
}

export const isGorgiasConfigured = (env: GorgiasEnv = process.env): boolean => gorgiasConfig(env) !== null;

/** Writes need the connector AND the customer-service actions switch. */
export const canWriteGorgias = (env: GorgiasEnv = process.env): boolean => isGorgiasConfigured(env) && isSavActionsEnabled(env as NodeJS.ProcessEnv);

export const gorgiasApiBase = (domain: string): string => `https://${domain}.gorgias.com/api`;
export const gorgiasTicketUrl = (domain: string, ticketId: number | string): string => `https://${domain}.gorgias.com/app/ticket/${ticketId}`;

/** One ticket as the API gives it, kept to what a screen shows. Null when the JSON is not a ticket. */
export function mapTicket(raw: unknown, domain: string): GorgiasTicket | null {
  const r = obj(raw);
  const id = positiveId(r?.id);
  if (!r || !id) return null;
  const customer = obj(r.customer);
  const assignee = obj(r.assignee_user);
  const count = typeof r.messages_count === "number" ? r.messages_count : Number.NaN;
  return {
    id,
    subject: text(r.subject, 200),
    status: text(r.status, 40),
    channel: text(r.channel, 40),
    customerEmail: text(customer?.email, 200)?.toLowerCase() ?? null,
    customerName: personName(customer),
    createdAt: text(r.created_datetime, 40),
    updatedAt: text(r.updated_datetime, 40) ?? text(r.last_message_datetime, 40),
    excerpt: text(r.excerpt, 300),
    assignee: personName(assignee) ?? text(assignee?.email, 200),
    messagesCount: Number.isFinite(count) && count >= 0 ? count : null,
    url: gorgiasTicketUrl(domain, id),
  };
}

/** One message as the API gives it. Internal notes are never public; an agent's message is `from_agent`. */
export function mapMessage(raw: unknown): GorgiasMessage | null {
  const r = obj(raw);
  const id = positiveId(r?.id);
  if (!r || !id) return null;
  const channel = text(r.channel, 40);
  const sender = obj(r.sender);
  const source = obj(r.source);
  const kind: GorgiasMessageKind = channel === "internal-note" || r.public === false ? "NOTE" : r.from_agent === true ? "AGENT" : "CUSTOMER";
  const whole = (v: unknown) => text(v, Number.POSITIVE_INFINITY);
  const plain = whole(r.stripped_text) ?? whole(r.body_text);
  // HTML only without a text version; htmlToText reads its first 50 000 characters and says when it cut.
  const html = plain ? null : (whole(r.stripped_html) ?? whole(r.body_html));
  return {
    id,
    kind,
    channel,
    senderName: personName(sender),
    senderEmail: address(sender?.email),
    subject: text(r.subject, 200),
    text: clipText(plain ?? htmlToText(html), MESSAGE_CHARS),
    createdAt: text(r.created_datetime, 40),
    failed: Boolean(text(r.failed_datetime, 40)),
    externalId: text(r.external_id, 255),
    sourceFrom: address(obj(source?.from)?.address),
    sourceTo: (Array.isArray(source?.to) ? source.to : []).map((t) => address(obj(t)?.address)).filter((a): a is string => a !== null),
  };
}

/**
 * Pure: how a reply by e-mail goes out, from the ticket's own e-mails. To the address the customer last wrote
 * from; from the address our side last sent from, else the one the customer wrote to (Gorgias sends only from
 * one of its e-mail addresses). A ticket without e-mail (chat, Instagram…) is answered in Gorgias.
 */
export function replyRoute(ticket: Pick<GorgiasTicket, "subject" | "channel" | "customerEmail" | "customerName">, messages: GorgiasMessage[]): GorgiasReplyRoute {
  const emails = messages.filter((m) => m.channel === "email" && !m.failed);
  const lastIn = [...emails].reverse().find((m) => m.kind === "CUSTOMER") ?? null;
  const lastOut = [...emails].reverse().find((m) => m.kind === "AGENT") ?? null;
  if (!lastIn && !lastOut) return { ok: false, reason: `Ticket reçu par ${channelWord(ticket.channel)}, sans e-mail : répondre depuis Gorgias.` };
  const to = lastIn?.sourceFrom ?? lastIn?.senderEmail ?? lastOut?.sourceTo[0] ?? address(ticket.customerEmail);
  if (!to) return { ok: false, reason: "Adresse e-mail du client introuvable sur ce ticket : répondre depuis Gorgias." };
  const from = lastOut?.sourceFrom ?? lastIn?.sourceTo.find((a) => a !== to) ?? null;
  if (!from) return { ok: false, reason: "Adresse de la boîte du service client introuvable sur ce ticket : répondre depuis Gorgias." };
  return { ok: true, from, to, toName: lastIn?.senderName ?? ticket.customerName ?? null, subject: replySubject(ticket.subject ?? lastIn?.subject ?? lastOut?.subject) };
}

const basicAuth = (cfg: GorgiasConfig) => `Basic ${Buffer.from(`${cfg.email}:${cfg.apiKey}`, "utf8").toString("base64")}`;

/**
 * Every call goes through here. A read with `deps.cache` may be answered from it (by account and path, at most
 * `maxAgeMs` old, and never older than `deps.maxAgeMs`). After a write, whatever its outcome, every kept read is
 * forgotten: the note or the reply shows at once.
 */
async function call<T>(path: string, init: { method?: string; body?: unknown }, deps: GorgiasDeps = {}, maxAgeMs = Number.POSITIVE_INFINITY): Promise<GorgiasResult<T>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  if ((init.method ?? "GET") === "GET") {
    if (!deps.cache) return send<T>(cfg, path, init, deps);
    return deps.cache.read(`${cfg.domain}|${cfg.email}|${path}`, () => send<T>(cfg, path, init, deps), Math.min(maxAgeMs, deps.maxAgeMs ?? Number.POSITIVE_INFINITY));
  }
  try {
    return await send<T>(cfg, path, init, deps);
  } finally {
    // Even a write that failed or timed out may have been made.
    gorgiasReadCache.clear();
    deps.cache?.clear();
  }
}

/** One request to the API: auth, timeout, JSON, and an error in words instead of an exception. */
async function send<T>(cfg: GorgiasConfig, path: string, init: { method?: string; body?: unknown }, deps: GorgiasDeps): Promise<GorgiasResult<T>> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const write = (init.method ?? "GET") !== "GET";
  try {
    const res = await doFetch(`${gorgiasApiBase(cfg.domain)}${path}`, {
      method: init.method ?? "GET",
      headers: { accept: "application/json", "content-type": "application/json", authorization: basicAuth(cfg) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: ctrl.signal,
      cache: "no-store",
    });
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const b = obj(body);
      const err = obj(b?.error);
      const why = text(err?.msg) ?? text(b?.msg) ?? text(b?.message) ?? text(b?.detail);
      if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after"));
        return { ok: false, error: `Gorgias limite le nombre d'appels : réessayer dans ${Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : 20} s.`, status: 429 };
      }
      const hint = res.status === 401 ? " (vérifier GORGIAS_USER_EMAIL et GORGIAS_API_KEY)" : res.status === 403 ? " (le compte de la clé n'a pas ce droit dans Gorgias)" : "";
      return { ok: false, error: `Gorgias a répondu ${res.status}${why ? ` : ${why}` : ""}${hint}`, status: res.status };
    }
    return { ok: true, data: body as T };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    // A write that timed out may still have been made: say so, never "nothing happened".
    const after = write ? " Vérifier dans Gorgias avant de recommencer." : "";
    return {
      ok: false,
      error: aborted ? `Gorgias ne répond pas (${Math.round(timeoutMs / 1000)} s).${after}` : `Gorgias injoignable : ${err instanceof Error ? err.message : String(err)}.${after}`,
      status: 504,
    };
  } finally {
    clearTimeout(timer);
  }
}

type Page<T> = { data?: T[]; meta?: { next_cursor?: string | null } | null };

const isLive = (raw: unknown): boolean => {
  const r = obj(raw);
  return Boolean(r) && r!.spam !== true && !text(r!.trashed_datetime, 40);
};

/** The account the key opens: the live check of the status page. Read only. */
export async function getAccount(deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasAccount>> {
  const res = await call<unknown>("/account", {}, deps);
  if (!res.ok) return res;
  const a = obj(res.data);
  const status = obj(a?.status);
  return { ok: true, data: { domain: text(a?.domain, 100), status: text(status?.status, 40) ?? text(a?.status, 40) } };
}

/**
 * Open tickets, the most recently updated first. The API filters by view, not by status: the last updated
 * tickets are read (two pages of 100 at most) and the open ones kept, spam and trash left out.
 */
export async function listOpenTickets(opts: { limit?: number } = {}, deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasTicket[]>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const out: GorgiasTicket[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < OPEN_TICKET_PAGES; page++) {
    const res: GorgiasResult<Page<unknown>> = await call<Page<unknown>>(
      `/tickets?order_by=updated_datetime:desc&limit=100&trashed=false${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      {},
      deps
    );
    if (!res.ok) return out.length ? { ok: true, data: out.slice(0, limit) } : res;
    for (const raw of Array.isArray(res.data?.data) ? res.data.data : []) {
      const t = isLive(raw) ? mapTicket(raw, cfg.domain) : null;
      if (t && t.status?.toLowerCase() === "open") out.push(t);
    }
    cursor = text(res.data?.meta?.next_cursor, 500);
    if (out.length >= limit || !cursor) break;
  }
  return { ok: true, data: out.slice(0, limit) };
}

/** The tickets of one customer (by e-mail), open or closed, the most recently updated first. No customer = empty list, not an error. */
export async function searchTicketsByEmail(email: string, deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasTicket[]>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  const e = String(email ?? "").trim().toLowerCase();
  if (!isEmail(e)) return { ok: false, error: "Adresse e-mail invalide.", status: 400 };
  const customers = await call<Page<{ id?: unknown }>>(`/customers?email=${encodeURIComponent(e)}&limit=5`, {}, deps);
  if (!customers.ok) return customers;
  const ids = (customers.data.data ?? []).map((c) => positiveId(c?.id)).filter((n): n is number => n !== null);
  if (!ids.length) return { ok: true, data: [] };
  const res = await call<Page<unknown>>(`/tickets?customer_id=${ids[0]}&order_by=updated_datetime:desc&limit=30&trashed=false`, {}, deps);
  if (!res.ok) return res;
  const items = (Array.isArray(res.data?.data) ? res.data.data : []).filter(isLive).map((t) => mapTicket(t, cfg.domain));
  return { ok: true, data: items.filter((t): t is GorgiasTicket => t !== null) };
}

export async function getTicket(ticketId: number | string, deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasTicket>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  const id = positiveId(ticketId);
  if (!id) return { ok: false, error: "Numéro de ticket invalide.", status: 400 };
  const res = await call<unknown>(`/tickets/${id}`, {}, deps, GORGIAS_TICKET_MAX_AGE_MS);
  if (!res.ok) return res;
  const t = mapTicket(res.data, cfg.domain);
  return t ? { ok: true, data: t } : { ok: false, error: "Réponse Gorgias illisible.", status: 502 };
}

/**
 * One ticket with its messages (the last 50, oldest first), the order numbers it mentions and how a reply would
 * go out. The ticket carries its messages; when it does not, the newest hundred are read from the messages list.
 * Read only.
 */
export async function getTicketDetail(ticketId: number | string, deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasTicketDetail>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  const id = positiveId(ticketId);
  if (!id) return { ok: false, error: "Numéro de ticket invalide.", status: 400 };
  const res = await call<unknown>(`/tickets/${id}`, {}, deps, GORGIAS_TICKET_MAX_AGE_MS);
  if (!res.ok) return res.status === 404 ? { ok: false, error: `Ticket ${id} introuvable dans Gorgias.`, status: 404 } : res;
  const ticket = mapTicket(res.data, cfg.domain);
  if (!ticket) return { ok: false, error: "Réponse Gorgias illisible.", status: 502 };
  const raw = obj(res.data);
  let rawMessages: unknown[] | null = Array.isArray(raw?.messages) ? (raw!.messages as unknown[]) : null;
  /** All the ticket's messages are in hand, or only the newest page of them. */
  const complete = rawMessages !== null;
  if (!rawMessages) {
    // The newest hundred: the screen shows the end of the conversation.
    const list = await call<Page<unknown>>(`/messages?ticket_id=${id}&order_by=created_datetime:desc&limit=100`, {}, deps, GORGIAS_TICKET_MAX_AGE_MS);
    if (!list.ok) return list;
    rawMessages = Array.isArray(list.data?.data) ? list.data.data : [];
  }
  const time = (m: GorgiasMessage) => (m.createdAt ? Date.parse(m.createdAt) : 0) || 0;
  const all = rawMessages
    .map((m) => mapMessage(m))
    .filter((m): m is GorgiasMessage => m !== null)
    .sort((a, b) => time(a) - time(b) || a.id - b.id);
  const messages = all.slice(-MAX_TICKET_MESSAGES);
  const total = complete ? all.length : Math.max(all.length, ticket.messagesCount ?? 0);
  return {
    ok: true,
    data: {
      ...ticket,
      language: text(raw?.language, 10),
      messages,
      olderMessages: total - messages.length,
      orderNames: orderNamesInText(ticket.subject, ...all.map((m) => m.text)),
      reply: replyRoute(ticket, all),
    },
  };
}

/** A new ticket on behalf of a customer (e-mail channel). Refused unless writes are on. */
export async function createTicket(
  input: { customerEmail: string; subject: string; bodyText: string; tags?: string[] },
  deps: GorgiasDeps = {}
): Promise<GorgiasResult<GorgiasTicket>> {
  const env = deps.env ?? process.env;
  const cfg = gorgiasConfig(env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  if (!canWriteGorgias(env)) return { ok: false, error: GORGIAS_WRITES_OFF, status: 403 };
  const email = String(input.customerEmail ?? "").trim().toLowerCase();
  const subject = String(input.subject ?? "").trim().slice(0, 200);
  const bodyText = String(input.bodyText ?? "").trim().slice(0, 10_000);
  if (!isEmail(email) || !subject || !bodyText) return { ok: false, error: "E-mail du client, sujet et texte requis.", status: 400 };
  const res = await call<unknown>(
    "/tickets",
    {
      method: "POST",
      body: {
        channel: "email",
        via: "api",
        status: "open",
        subject,
        customer: { email },
        tags: (input.tags ?? []).map((name) => ({ name: String(name).trim() })).filter((t) => t.name),
        messages: [
          {
            channel: "email",
            via: "api",
            from_agent: false,
            subject,
            body_text: bodyText,
            sender: { email },
            source: { type: "email", from: { address: email }, to: [{ address: cfg.email }] },
          },
        ],
      },
    },
    deps
  );
  if (!res.ok) return res;
  const t = mapTicket(res.data, cfg.domain);
  return t ? { ok: true, data: t } : { ok: false, error: "Ticket créé mais réponse Gorgias illisible.", status: 502 };
}

/** An internal note on a ticket (seen by agents only, never sent to the customer). Refused unless writes are on. */
export async function addInternalNote(
  ticketId: number | string,
  textNote: string,
  deps: GorgiasDeps = {},
  opts: { externalId?: string | null } = {}
): Promise<GorgiasResult<{ id: number | null }>> {
  const env = deps.env ?? process.env;
  const cfg = gorgiasConfig(env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  if (!canWriteGorgias(env)) return { ok: false, error: GORGIAS_WRITES_OFF, status: 403 };
  const id = positiveId(ticketId);
  const body = String(textNote ?? "").trim().slice(0, 10_000);
  if (!id || !body) return { ok: false, error: "Numéro de ticket et texte requis.", status: 400 };
  const res = await call<{ id?: unknown }>(
    `/tickets/${id}/messages`,
    {
      method: "POST",
      body: {
        channel: "internal-note",
        via: "api",
        from_agent: true,
        public: false,
        body_text: body,
        body_html: textToHtml(body),
        sender: { email: cfg.email },
        source: { type: "internal-note" },
        ...(opts.externalId ? { external_id: opts.externalId } : {}),
      },
    },
    deps
  );
  if (!res.ok) return res;
  return { ok: true, data: { id: positiveId(obj(res.data)?.id) } };
}

/**
 * A ticket the app opens for the SAV (a return received, a parcel without news, a late order): on the customer's
 * profile, with an internal note as its only message (nothing is sent to anyone). `externalId` names the event, so
 * the same event never opens two tickets (see findTicketByExternalId). Refused unless writes are on.
 */
export async function createNoteTicket(
  input: { customerEmail: string; subject: string; note: string; tags?: string[]; externalId: string },
  deps: GorgiasDeps = {}
): Promise<GorgiasResult<{ id: number; url: string }>> {
  const env = deps.env ?? process.env;
  const cfg = gorgiasConfig(env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  if (!canWriteGorgias(env)) return { ok: false, error: GORGIAS_WRITES_OFF, status: 403 };
  const email = String(input.customerEmail ?? "").trim().toLowerCase();
  const subject = String(input.subject ?? "").trim().slice(0, 200);
  const note = String(input.note ?? "").trim().slice(0, 10_000);
  const externalId = String(input.externalId ?? "").trim().slice(0, 200);
  if (!isEmail(email) || !subject || !note || !externalId) return { ok: false, error: "E-mail, sujet, note et référence requis.", status: 400 };
  const res = await call<unknown>(
    "/tickets",
    {
      method: "POST",
      body: {
        channel: "email",
        via: "api",
        status: "open",
        subject,
        external_id: externalId,
        customer: { email },
        tags: (input.tags ?? []).map((name) => ({ name: String(name).trim() })).filter((t) => t.name),
        messages: [
          {
            channel: "internal-note",
            via: "api",
            from_agent: true,
            public: false,
            body_text: note,
            body_html: textToHtml(note),
            sender: { email: cfg.email },
            source: { type: "internal-note" },
          },
        ],
      },
    },
    deps
  );
  if (!res.ok) return res;
  const id = positiveId(obj(res.data)?.id);
  return id ? { ok: true, data: { id, url: gorgiasTicketUrl(cfg.domain, id) } } : { ok: false, error: "Ticket créé mais réponse Gorgias illisible.", status: 502 };
}

/** The live state of a ticket the app follows. */
export type TicketState = { id: number; status: string | null; closedAt: string | null; updatedAt: string | null; url: string };

const ticketState = (raw: unknown, domain: string): TicketState | null => {
  const r = obj(raw);
  const id = positiveId(r?.id);
  if (!r || !id || r.spam === true || text(r.trashed_datetime, 40)) return null;
  return { id, status: text(r.status, 40), closedAt: text(r.closed_datetime, 40), updatedAt: text(r.updated_datetime, 40), url: gorgiasTicketUrl(domain, id) };
};

/** The ticket opened for one event (its external id), or null when there is none. Read only, never cached. */
export async function findTicketByExternalId(externalId: string, deps: GorgiasDeps = {}): Promise<GorgiasResult<TicketState | null>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  const ref = String(externalId ?? "").trim();
  if (!ref) return { ok: false, error: "Référence vide.", status: 400 };
  const res = await call<Page<unknown>>(`/tickets?external_id=${encodeURIComponent(ref)}&limit=5`, {}, { ...deps, cache: undefined });
  if (!res.ok) return res;
  const found = (res.data?.data ?? []).map((t) => ticketState(t, cfg.domain)).filter((t): t is TicketState => t !== null);
  return { ok: true, data: found[0] ?? null };
}

/** One ticket's state, read live (no cache). */
export async function getTicketState(ticketId: number | string, deps: GorgiasDeps = {}): Promise<GorgiasResult<TicketState | null>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  const id = positiveId(ticketId);
  if (!id) return { ok: false, error: "Numéro de ticket invalide.", status: 400 };
  const res = await call<unknown>(`/tickets/${id}`, {}, { ...deps, cache: undefined });
  if (!res.ok) return res.status === 404 ? { ok: true, data: null } : res;
  return { ok: true, data: ticketState(res.data, cfg.domain) };
}

/** Puts a ticket back in the open queue (a new fact arrived on it). Refused unless writes are on. */
export async function reopenTicket(ticketId: number | string, deps: GorgiasDeps = {}): Promise<GorgiasResult<null>> {
  const env = deps.env ?? process.env;
  if (!gorgiasConfig(env)) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  if (!canWriteGorgias(env)) return { ok: false, error: GORGIAS_WRITES_OFF, status: 403 };
  const id = positiveId(ticketId);
  if (!id) return { ok: false, error: "Numéro de ticket invalide.", status: 400 };
  const res = await call<unknown>(`/tickets/${id}`, { method: "PUT", body: { status: "open" } }, deps);
  return res.ok ? { ok: true, data: null } : res;
}

/**
 * A reply to the customer by e-mail, on the ticket: Gorgias sends it from the shop's address, to the customer.
 * Refused unless writes are on. The route (from, to, subject) comes from `replyRoute` on the live ticket.
 */
export async function sendEmailReply(
  ticketId: number | string,
  input: { from: string; to: string; toName?: string | null; subject: string; text: string; externalId?: string | null },
  deps: GorgiasDeps = {}
): Promise<GorgiasResult<{ id: number | null }>> {
  const env = deps.env ?? process.env;
  const cfg = gorgiasConfig(env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED, status: 503 };
  if (!canWriteGorgias(env)) return { ok: false, error: GORGIAS_WRITES_OFF, status: 403 };
  const id = positiveId(ticketId);
  const from = address(input.from);
  const to = address(input.to);
  const body = String(input.text ?? "").trim().slice(0, 10_000);
  const subject = String(input.subject ?? "").trim().slice(0, 200);
  if (!id || !from || !to || !body || !subject) return { ok: false, error: "Ticket, adresses, sujet et texte requis.", status: 400 };
  const toName = text(input.toName, 120);
  const res = await call<{ id?: unknown }>(
    `/tickets/${id}/messages`,
    {
      method: "POST",
      body: {
        channel: "email",
        via: "api",
        from_agent: true,
        public: true,
        sender: { email: cfg.email },
        receiver: { email: to },
        source: { type: "email", from: { address: from }, to: [toName ? { address: to, name: toName } : { address: to }] },
        subject,
        body_text: body,
        body_html: textToHtml(body),
        ...(input.externalId ? { external_id: input.externalId } : {}),
      },
    },
    deps
  );
  if (!res.ok) return res;
  return { ok: true, data: { id: positiveId(obj(res.data)?.id) } };
}
