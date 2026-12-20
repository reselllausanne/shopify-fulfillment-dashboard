import fs from "node:fs/promises";
import path from "node:path";
import { positionsFromRows } from "./portalReconcile";
import { loadLatestPortalSummary, runPortalComparisonOnPositions, type PortalSummary } from "./portalReports";
import { xlsxRows } from "./xlsxRows";

/**
 * Downloads, once a day, the two lists of open positions from the Galaxus supplier portal (Item management →
 * DownloadExcel), with the owner's portal session copied from his browser (scripts/galaxus-portal-session.py),
 * and compares them with our base (read-only). The portal's own re-login is followed like a browser would
 * (redirects and the auto-posted sign-in form), so the session lives as long as the Galaxus login does; the
 * cookies it renews are kept.
 *
 *   GALAXUS_PORTAL_SYNC=1            switch on (background worker; off by default)
 *   GALAXUS_PORTAL_HOUR=6            first hour of the day (Europe/Zurich) to download
 *   GALAXUS_SUPPLIER_ID              the portal's ProviderId
 *   GALAXUS_PORTAL_AUTOCLOSE=0       do not close in our base the positions Galaxus no longer lists (on by default)
 */

export const PORTAL_DIR = path.join(process.cwd(), ".data", "galaxus-portal");
const DIR = PORTAL_DIR;
export const PORTAL_SESSION = path.join(DIR, "session.json");
const SESSION = PORTAL_SESSION;
const STATUS = path.join(DIR, "status.json");
export const PORTAL = "https://partner.galaxus.ch";
export const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type PortalCookie = { name: string; value: string; domain: string; path?: string; expires?: number };
export type PortalStatus = { lastTryAt: string | null; lastOkAt: string | null; error: string | null; sessionExpired: boolean };

/** The two lists the comparison needs: every position not sent, every position not delivered, late or not. */
export function exportUrl(providerId: string, state: "NotSent" | "Open"): string {
  const q = new URLSearchParams({ ProviderId: providerId, PositionStateFilter: state, EscalationStateFilter: "EscalationStateIgnored", DeliveryTypeFilter: "AllDeliveries", SortingType: "OrderId", SortingDirection: "Ascending" });
  return `${PORTAL}/en/ItemManagement/DownloadExcel?${q}`;
}

/** Pure: does a cookie of `domain` go to `host`. */
export function cookieMatches(domain: string, host: string): boolean {
  const d = domain.replace(/^\./, "").toLowerCase();
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/** A browser-like jar: what is sent to a host, and what a response sets. */
export class CookieJar {
  constructor(public cookies: PortalCookie[]) {}
  header(url: URL): string {
    const now = Date.now() / 1000;
    return this.cookies
      .filter((c) => cookieMatches(c.domain, url.hostname) && url.pathname.startsWith(c.path || "/") && !(c.expires && c.expires > 0 && c.expires < now))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }
  store(url: URL, setCookies: string[]): void {
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = url.hostname;
      let cpath = "/";
      let expires: number | undefined;
      for (const a of attrs) {
        const [k, ...v] = a.trim().split("=");
        const val = v.join("=");
        if (/^domain$/i.test(k) && val) domain = val.startsWith(".") ? val : `.${val}`;
        else if (/^path$/i.test(k) && val) cpath = val;
        else if (/^max-age$/i.test(k)) expires = Date.now() / 1000 + Number(val);
        else if (/^expires$/i.test(k) && expires === undefined) expires = Date.parse(val) / 1000;
      }
      this.cookies = this.cookies.filter((c) => !(c.name === name && c.domain.replace(/^\./, "") === domain.replace(/^\./, "") && (c.path || "/") === cpath));
      if (value && !(expires !== undefined && expires < Date.now() / 1000)) this.cookies.push({ name, value, domain, path: cpath, expires });
    }
  }
}

/** The auto-posted form an OpenID sign-in returns (form_post): where it goes and what it carries. */
export function autoPostForm(html: string, base: URL): { action: URL; body: URLSearchParams } | null {
  const form = /<form\b[^>]*method=["']?post["']?[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  if (!form) return null;
  const action = /action=["']([^"']+)["']/i.exec(form[0])?.[1];
  if (!action) return null;
  const body = new URLSearchParams();
  for (const m of form[1].matchAll(/<input\b[^>]*>/gi)) {
    const name = /name=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (!name) continue;
    const value = /value=["']([^"']*)["']/i.exec(m[0])?.[1] ?? "";
    body.set(name, value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x2B;/gi, "+").replace(/&#x3D;/gi, "=").replace(/&#x2F;/gi, "/"));
  }
  return body.has("code") || body.has("id_token") || body.has("state") ? { action: new URL(action.replace(/&amp;/g, "&"), base), body } : null;
}

/** GET a portal URL like a browser: redirects followed, the sign-in form posted back, cookies kept in the jar. */
export async function browse(jar: CookieJar, start: string): Promise<Response> {
  let url = new URL(start);
  let method = "GET";
  let body: URLSearchParams | null = null;
  for (let hop = 0; hop < 12; hop++) {
    const res = await fetch(url, {
      method,
      redirect: "manual",
      headers: { "User-Agent": UA, Accept: "*/*", Cookie: jar.header(url), ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      body: body ? body.toString() : undefined,
      signal: AbortSignal.timeout(90_000),
    });
    jar.store(url, res.headers.getSetCookie?.() ?? []);
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url);
      method = "GET";
      body = null;
      continue;
    }
    if (res.status === 200 && /text\/html/i.test(res.headers.get("content-type") ?? "") && url.hostname !== new URL(PORTAL).hostname) {
      const form = autoPostForm(await res.text(), url);
      if (form) {
        url = form.action;
        method = "POST";
        body = form.body;
        continue;
      }
      throw new SessionExpired(`connexion demandée par ${url.hostname}`);
    }
    return res;
  }
  throw new Error("Trop de redirections sur le portail Galaxus.");
}

export class SessionExpired extends Error {}

export async function readSession(): Promise<PortalCookie[]> {
  try {
    const raw = JSON.parse(await fs.readFile(SESSION, "utf8")) as { cookies?: PortalCookie[] } | PortalCookie[];
    const cookies = Array.isArray(raw) ? raw : raw.cookies ?? [];
    if (cookies.length === 0) throw new Error("empty");
    return cookies;
  } catch {
    throw new SessionExpired("aucune session du portail Galaxus sur le serveur");
  }
}

export async function writeJson(file: string, value: unknown, mode = 0o600): Promise<void> {
  await fs.mkdir(DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), { mode });
  await fs.rename(tmp, file);
}

async function download(jar: CookieJar, providerId: string, state: "NotSent" | "Open"): Promise<Buffer> {
  const res = await browse(jar, exportUrl(providerId, state));
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok) throw new Error(`Portail Galaxus : ${state} a répondu ${res.status}.`);
  if (!type.includes(XLSX)) {
    if (/text\/html/i.test(type)) throw new SessionExpired("le portail a renvoyé une page au lieu du fichier");
    throw new Error(`Portail Galaxus : ${state} n'est pas un fichier Excel (${type || "type inconnu"}).`);
  }
  return Buffer.from(await res.arrayBuffer());
}

export async function loadPortalStatus(): Promise<PortalStatus> {
  try {
    return JSON.parse(await fs.readFile(STATUS, "utf8")) as PortalStatus;
  } catch {
    return { lastTryAt: null, lastOkAt: null, error: null, sessionExpired: false };
  }
}

/** Downloads today's two lists, compares them with our base and closes there what Galaxus no longer expects. */
export async function downloadAndCompare(now: Date = new Date()): Promise<PortalSummary> {
  const providerId = String(process.env.GALAXUS_SUPPLIER_ID ?? "").trim();
  const status = await loadPortalStatus();
  const tried = { ...status, lastTryAt: now.toISOString() };
  try {
    if (!providerId) throw new Error("GALAXUS_SUPPLIER_ID manquant.");
    const jar = new CookieJar(await readSession());
    const notSent = await download(jar, providerId, "NotSent");
    const notDelivered = await download(jar, providerId, "Open");
    await writeJson(SESSION, { cookies: jar.cookies, savedAt: now.toISOString() });
    const summary = await runPortalComparisonOnPositions({
      notSent: positionsFromRows(xlsxRows(notSent), "la liste « not sent » du portail"),
      notDelivered: positionsFromRows(xlsxRows(notDelivered), "la liste « not delivered » du portail"),
      files: { "not-sent.xlsx": notSent, "not-delivered.xlsx": notDelivered },
      source: "download",
      now,
      autoClose: process.env.GALAXUS_PORTAL_AUTOCLOSE !== "0",
    });
    await writeJson(STATUS, { lastTryAt: tried.lastTryAt, lastOkAt: now.toISOString(), error: null, sessionExpired: false } satisfies PortalStatus, 0o644);
    return summary;
  } catch (err) {
    const expired = err instanceof SessionExpired;
    await writeJson(STATUS, { ...tried, error: expired ? `Session du portail Galaxus expirée (${err.message}).` : err instanceof Error ? err.message : String(err), sessionExpired: expired } satisfies PortalStatus, 0o644);
    throw err;
  }
}

const zurich = (d: Date) => ({ day: d.toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" }), hour: Number(d.toLocaleString("en-GB", { timeZone: "Europe/Zurich", hour: "2-digit", hour12: false })) });

/** Pure: is today's download due (past the hour, not done today, last failure more than two hours ago). */
export function downloadDue(now: Date, latestDay: string | null, status: PortalStatus, hour: number): boolean {
  const z = zurich(now);
  if (z.hour < hour || latestDay === z.day) return false;
  if (status.error && status.lastTryAt && now.getTime() - Date.parse(status.lastTryAt) < 2 * 3_600_000) return false;
  return true;
}

export function startGalaxusPortalLoop(): void {
  if (process.env.GALAXUS_PORTAL_SYNC !== "1") {
    console.info("[galaxus-portal] off (set GALAXUS_PORTAL_SYNC=1 to download the portal's open positions every day)");
    return;
  }
  const hour = Math.min(23, Math.max(0, Number(process.env.GALAXUS_PORTAL_HOUR ?? 6) || 6));
  const tick = async () => {
    try {
      const [latest, status] = await Promise.all([loadLatestPortalSummary(), loadPortalStatus()]);
      if (downloadDue(new Date(), latest?.day ?? null, status, hour)) {
        const s = await downloadAndCompare();
        console.info("[galaxus-portal] compared", { day: s.day, positions: s.exportPositions.notDelivered, differences: s.differences, closedLines: s.closed?.lines ?? 0, closedOrders: s.closed?.orders ?? 0, closeSkipped: s.closeSkipped ?? null });
      }
    } catch (err) {
      console.error("[galaxus-portal] failed", err instanceof Error ? err.message : String(err));
    }
    // Products Galaxus keeps offline, and why (portal « Assortment errors » report): once a day too.
    try {
      if (process.env.GALAXUS_ASSORTMENT_ERRORS !== "0") {
        const { assortmentErrorsDue, downloadAssortmentErrors, loadAssortmentErrorStatus } = await import("./assortmentErrors");
        const now = new Date();
        if (zurich(now).hour >= hour && assortmentErrorsDue(now, await loadAssortmentErrorStatus())) {
          const s = await downloadAssortmentErrors(now);
          console.info("[galaxus-portal] assortment errors", { day: s.day, products: s.products, lines: s.lines, bySupplier: s.bySupplier, byError: s.byError });
        }
      }
    } catch (err) {
      console.error("[galaxus-portal] assortment errors failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), 20 * 60_000).unref?.();
    }
  };
  console.info("[galaxus-portal] loop start", { hour });
  setTimeout(() => void tick(), 60_000).unref?.();
}
