import { isSavActionsEnabled } from "./actions";

/**
 * Gorgias ("Georgia" in Théo's words): the customer-service mailbox. REST API v2, one account per shop
 * (`https://<domain>.gorgias.com/api/`), basic auth with an agent's e-mail and an API key.
 *
 * Reads (tickets of a customer, open tickets) work as soon as the three variables are set. Writes (a ticket, an
 * internal note) also need SAV_ACTIONS_ENABLED=1, the same switch as every other customer-service action: off by
 * default, nothing leaves this server. No call ever throws to a screen: the answer is `{ ok: false, error }`.
 *
 * Variables: GORGIAS_DOMAIN (the subdomain, "resell-lausanne" for resell-lausanne.gorgias.com),
 * GORGIAS_USER_EMAIL (the agent whose key it is), GORGIAS_API_KEY.
 */

export type GorgiasConfig = { domain: string; email: string; apiKey: string };
/** The variables as a plain map: process.env, or a test's own. */
export type GorgiasEnv = Record<string, string | undefined>;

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
  /** The ticket in the Gorgias app, for a person. */
  url: string;
};

export type GorgiasResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** Injectable for tests: no network in vitest. */
export type GorgiasDeps = { fetch?: typeof fetch; env?: GorgiasEnv; timeoutMs?: number };

export const GORGIAS_NOT_CONFIGURED = "Gorgias non connecté (variables GORGIAS_DOMAIN, GORGIAS_USER_EMAIL, GORGIAS_API_KEY absentes).";
export const GORGIAS_WRITES_OFF = "actions SAV désactivées";
const TIMEOUT_MS = 8_000;

const text = (v: unknown, max = 500): string | null => {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  return s ? s.slice(0, max) : null;
};

/** The subdomain, whatever shape the variable has ("acme", "acme.gorgias.com", "https://acme.gorgias.com/app"). */
export function gorgiasDomain(raw: string | undefined | null): string | null {
  const d = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\.gorgias\.com.*$/, "")
    .replace(/\/.*$/, "");
  return /^[a-z0-9][a-z0-9-]*$/.test(d) ? d : null;
}

export function gorgiasConfig(env: GorgiasEnv = process.env): GorgiasConfig | null {
  const domain = gorgiasDomain(env.GORGIAS_DOMAIN);
  const email = String(env.GORGIAS_USER_EMAIL ?? "").trim();
  const apiKey = String(env.GORGIAS_API_KEY ?? "").trim();
  return domain && email && apiKey ? { domain, email, apiKey } : null;
}

export const isGorgiasConfigured = (env: GorgiasEnv = process.env): boolean => gorgiasConfig(env) !== null;

/** Writes need the connector AND the customer-service actions switch. */
export const canWriteGorgias = (env: GorgiasEnv = process.env): boolean => isGorgiasConfigured(env) && isSavActionsEnabled(env as NodeJS.ProcessEnv);

export const gorgiasApiBase = (domain: string): string => `https://${domain}.gorgias.com/api`;
export const gorgiasTicketUrl = (domain: string, ticketId: number | string): string => `https://${domain}.gorgias.com/app/ticket/${ticketId}`;

/** One ticket as the API gives it, kept to what a screen shows. Null when the JSON is not a ticket. */
export function mapTicket(raw: unknown, domain: string): GorgiasTicket | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "number" ? r.id : Number.parseInt(String(r.id ?? ""), 10);
  if (!Number.isFinite(id) || id <= 0) return null;
  const customer = r.customer && typeof r.customer === "object" ? (r.customer as Record<string, unknown>) : null;
  const name = text(customer?.name) ?? [text(customer?.firstname), text(customer?.lastname)].filter(Boolean).join(" ") ?? null;
  return {
    id,
    subject: text(r.subject, 200),
    status: text(r.status, 40),
    channel: text(r.channel, 40),
    customerEmail: text(customer?.email, 200)?.toLowerCase() ?? null,
    customerName: name || null,
    createdAt: text(r.created_datetime, 40),
    updatedAt: text(r.updated_datetime, 40) ?? text(r.last_message_datetime, 40),
    excerpt: text(r.excerpt, 300),
    url: gorgiasTicketUrl(domain, id),
  };
}

const basicAuth = (cfg: GorgiasConfig) => `Basic ${Buffer.from(`${cfg.email}:${cfg.apiKey}`, "utf8").toString("base64")}`;

/** Every call goes through here: config, auth, timeout, JSON, and an error in words instead of an exception. */
async function call<T>(path: string, init: { method?: string; body?: unknown }, deps: GorgiasDeps = {}): Promise<GorgiasResult<T>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED };
  const doFetch = deps.fetch ?? globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? TIMEOUT_MS);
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
      const b = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
      const err = b?.error && typeof b.error === "object" ? (b.error as Record<string, unknown>) : null;
      const why = text(err?.msg) ?? text(b?.msg) ?? text(b?.message) ?? text(b?.detail);
      return { ok: false, error: `Gorgias a répondu ${res.status}${why ? ` : ${why}` : ""}` };
    }
    return { ok: true, data: body as T };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return { ok: false, error: aborted ? `Gorgias ne répond pas (${Math.round((deps.timeoutMs ?? TIMEOUT_MS) / 1000)} s).` : `Gorgias injoignable : ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

type Page<T> = { data?: T[] };

const mapList = (res: GorgiasResult<Page<unknown>>, domain: string): GorgiasResult<GorgiasTicket[]> =>
  res.ok ? { ok: true, data: (Array.isArray(res.data?.data) ? res.data.data : []).map((t) => mapTicket(t, domain)).filter((t): t is GorgiasTicket => t !== null) } : res;

/** Open tickets, the most recently updated first. */
export async function listOpenTickets(opts: { limit?: number } = {}, deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasTicket[]>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED };
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const res = await call<Page<unknown>>(`/tickets?status=open&order_by=updated_datetime:desc&limit=${limit}`, {}, deps);
  return mapList(res, cfg.domain);
}

/** The tickets of one customer (by e-mail), the most recently updated first. No customer = empty list, not an error. */
export async function searchTicketsByEmail(email: string, deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasTicket[]>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED };
  const e = String(email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return { ok: false, error: "Adresse e-mail invalide." };
  const customers = await call<Page<{ id?: unknown }>>(`/customers?email=${encodeURIComponent(e)}&limit=5`, {}, deps);
  if (!customers.ok) return customers;
  const ids = (customers.data.data ?? []).map((c) => Number(c?.id)).filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return { ok: true, data: [] };
  const res = await call<Page<unknown>>(`/tickets?customer_id=${ids[0]}&order_by=updated_datetime:desc&limit=20`, {}, deps);
  return mapList(res, cfg.domain);
}

export async function getTicket(ticketId: number | string, deps: GorgiasDeps = {}): Promise<GorgiasResult<GorgiasTicket>> {
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED };
  const id = Number.parseInt(String(ticketId), 10);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, error: "Numéro de ticket invalide." };
  const res = await call<unknown>(`/tickets/${id}`, {}, deps);
  if (!res.ok) return res;
  const t = mapTicket(res.data, cfg.domain);
  return t ? { ok: true, data: t } : { ok: false, error: "Réponse Gorgias illisible." };
}

/** A new ticket on behalf of a customer (e-mail channel). Refused unless writes are on. */
export async function createTicket(
  input: { customerEmail: string; subject: string; bodyText: string; tags?: string[] },
  deps: GorgiasDeps = {}
): Promise<GorgiasResult<GorgiasTicket>> {
  const env = deps.env ?? process.env;
  const cfg = gorgiasConfig(env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED };
  if (!canWriteGorgias(env)) return { ok: false, error: GORGIAS_WRITES_OFF };
  const email = String(input.customerEmail ?? "").trim().toLowerCase();
  const subject = String(input.subject ?? "").trim().slice(0, 200);
  const bodyText = String(input.bodyText ?? "").trim().slice(0, 10_000);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !subject || !bodyText) return { ok: false, error: "E-mail du client, sujet et texte requis." };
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
  return t ? { ok: true, data: t } : { ok: false, error: "Ticket créé mais réponse Gorgias illisible." };
}

/** An internal note on a ticket (seen by agents only). Refused unless writes are on. */
export async function addInternalNote(ticketId: number | string, textNote: string, deps: GorgiasDeps = {}): Promise<GorgiasResult<{ id: number | null }>> {
  const env = deps.env ?? process.env;
  const cfg = gorgiasConfig(env);
  if (!cfg) return { ok: false, error: GORGIAS_NOT_CONFIGURED };
  if (!canWriteGorgias(env)) return { ok: false, error: GORGIAS_WRITES_OFF };
  const id = Number.parseInt(String(ticketId), 10);
  const body = String(textNote ?? "").trim().slice(0, 10_000);
  if (!Number.isFinite(id) || id <= 0 || !body) return { ok: false, error: "Numéro de ticket et texte requis." };
  const res = await call<{ id?: unknown }>(
    `/tickets/${id}/messages`,
    {
      method: "POST",
      body: { channel: "internal-note", via: "api", from_agent: true, body_text: body, sender: { email: cfg.email }, source: { type: "internal-note" } },
    },
    deps
  );
  if (!res.ok) return res;
  const mid = Number(res.data?.id);
  return { ok: true, data: { id: Number.isFinite(mid) ? mid : null } };
}
