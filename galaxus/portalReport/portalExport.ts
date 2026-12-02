/**
 * Pure helpers for the Partner Portal "Assortment errors" export flow (no network).
 *
 * Captured by the user in DevTools (2 Dec 2026):
 *  1. POST /ui/providerofferintegration/_framework/stateless/v1/render/
 *       Dg.ProviderOfferIntegration.Website/Dg.ProviderOfferIntegration.Website.PartnerPortal.CatalogueItem.IssuesOverview.ReportDownload.DownloadButtonInteractive
 *     (after a click on the button; repeated while the report is generated)
 *  2. GET /ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport?filePath=CatalogueItemIssues%2F<providerId>%2F<yyyy.MM.dd.HHmmss>_AssortmentErrors.xlsx
 *
 * The POST body of the stateless render framework is NOT public (needs a logged-in page), so:
 *  - tokens are discovered from the page HTML by heuristics (`extractPageTokens`, unverified), and
 *  - the user can supply a captured request (`TriggerCapture`) whose body/headers may reference
 *    fresh page tokens through `{{hidden:NAME}}` / `{{meta:NAME}}` placeholders.
 */
import { PORTAL_ORIGIN } from "./portalHtml";

export const RENDER_ENDPOINT =
  "/ui/providerofferintegration/_framework/stateless/v1/render/Dg.ProviderOfferIntegration.Website/" +
  "Dg.ProviderOfferIntegration.Website.PartnerPortal.CatalogueItem.IssuesOverview.ReportDownload.DownloadButtonInteractive";
export const DEFERRED_REPORT_ENDPOINT = "/ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport";
/** Best guess for the page hosting the button (override with --page-url). Same family as AssortmentOverview. */
export const DEFAULT_ISSUES_PAGE = "/en/ui/ProviderOfferIntegration/IssuesOverview";

export const FILE_PATH_RE = /CatalogueItemIssues(?:%2F|%2f|\\\/|\/)\d+(?:%2F|%2f|\\\/|\/)\d{4}\.\d{2}\.\d{2}\.\d{6}_AssortmentErrors\.xlsx/g;

export type ReportFilePath = { filePath: string; providerId: string; fileName: string; timestampUtc: Date | null };

function normalizePath(raw: string): string {
  let s = raw.replace(/\\\//g, "/");
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep */
  }
  return s;
}

export function parseReportFilePath(filePath: string): ReportFilePath | null {
  const p = normalizePath(filePath);
  const m = /^CatalogueItemIssues\/(\d+)\/((\d{4})\.(\d{2})\.(\d{2})\.(\d{2})(\d{2})(\d{2})_AssortmentErrors\.xlsx)$/.exec(p);
  if (!m) return null;
  return {
    filePath: p,
    providerId: m[1],
    fileName: m[2],
    timestampUtc: new Date(Date.UTC(+m[3], +m[4] - 1, +m[5], +m[6], +m[7], +m[8])),
  };
}

/** Every report file path mentioned anywhere in a response (HTML, JSON-escaped, URL-encoded), newest first. */
export function extractReportFilePaths(text: string): ReportFilePath[] {
  const found = new Map<string, ReportFilePath>();
  for (const m of text.matchAll(FILE_PATH_RE)) {
    const parsed = parseReportFilePath(m[0]);
    if (parsed) found.set(parsed.filePath, parsed);
  }
  return [...found.values()].sort((a, b) => (b.timestampUtc?.getTime() ?? 0) - (a.timestampUtc?.getTime() ?? 0));
}

export function buildDeferredReportUrl(filePath: string): string {
  return `${PORTAL_ORIGIN}${DEFERRED_REPORT_ENDPOINT}?filePath=${encodeURIComponent(filePath)}`;
}

export function isXlsxBuffer(head: Uint8Array): boolean {
  return head.length > 3 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
}

// ---------------------------------------------------------------------------------------
// Page token discovery (heuristics; no cookie was available to verify against the real page)
// ---------------------------------------------------------------------------------------

export type PageTokens = {
  hidden: Record<string, string>;
  meta: Record<string, string>;
  /** raw tag / script snippets that mention DownloadButtonInteractive (to inspect by hand) */
  componentSnippets: string[];
};

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? "") : null;
}

export function extractPageTokens(html: string): PageTokens {
  const hidden: Record<string, string> = {};
  const meta: Record<string, string> = {};
  for (const m of html.matchAll(/<input\b[^>]*>/gi)) {
    if ((attr(m[0], "type") ?? "").toLowerCase() !== "hidden") continue;
    const name = attr(m[0], "name");
    if (name && hidden[name] === undefined) hidden[name] = attr(m[0], "value") ?? "";
  }
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const name = attr(m[0], "name");
    const content = attr(m[0], "content");
    if (name && content !== null && /csrf|token|verification|antiforgery|xsrf/i.test(name)) meta[name] = content;
  }
  const componentSnippets: string[] = [];
  for (const m of html.matchAll(/<[^<>]*DownloadButtonInteractive[^<>]*>/gi)) componentSnippets.push(m[0].slice(0, 2000));
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const idx = m[1].indexOf("DownloadButtonInteractive");
    if (idx >= 0) componentSnippets.push(m[1].slice(Math.max(0, idx - 300), idx + 1200));
  }
  return { hidden, meta, componentSnippets: componentSnippets.slice(0, 8) };
}

// ---------------------------------------------------------------------------------------
// Captured trigger request (user supplied) + placeholders
// ---------------------------------------------------------------------------------------

export type TriggerCapture = {
  /** default RENDER_ENDPOINT */
  url?: string;
  /** default application/json */
  contentType?: string;
  /** request headers EXCEPT cookie/host/content-length (e.g. antiforgery header). Values may use placeholders. */
  headers?: Record<string, string>;
  /** raw request payload (string) as copied from DevTools "Payload > view source"; may use placeholders */
  body: string;
};

const FORBIDDEN_HEADERS = new Set(["cookie", "host", "content-length", "connection", "accept-encoding", "origin", "referer"]);

export function parseTriggerCapture(raw: string): TriggerCapture {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error("trigger capture file is not valid JSON ({ body, contentType?, headers?, url? })");
  }
  const o = obj as Partial<TriggerCapture>;
  if (!o || typeof o.body !== "string" || !o.body) throw new Error('trigger capture needs a string "body" (the Payload of request 1)');
  if (o.url && !/^\/|^https:\/\/partner\.galaxus\.ch\//.test(o.url)) throw new Error("trigger capture url must stay on partner.galaxus.ch");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.headers ?? {})) {
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) continue; // cookie comes from the env var only
    headers[k] = String(v);
  }
  return { url: o.url, contentType: o.contentType, headers, body: o.body };
}

/** Replace `{{hidden:NAME}}` / `{{meta:NAME}}` with fresh values from the page. Throws on unknown names. */
export function applyPlaceholders(input: string, tokens: PageTokens): string {
  return input.replace(/\{\{\s*(hidden|meta)\s*:\s*([^}\s]+)\s*\}\}/g, (_m, kind: "hidden" | "meta", name: string) => {
    const v = tokens[kind][name];
    if (v === undefined) {
      throw new Error(`placeholder {{${kind}:${name}}} not found on the page (found ${kind}: ${Object.keys(tokens[kind]).join(", ") || "none"})`);
    }
    return v;
  });
}

export type TriggerRequest = { url: string; headers: Record<string, string>; body: string };

export function buildTriggerRequest(capture: TriggerCapture, tokens: PageTokens): TriggerRequest {
  const url = new URL(capture.url ?? RENDER_ENDPOINT, PORTAL_ORIGIN);
  if (url.origin !== PORTAL_ORIGIN) throw new Error("trigger url must stay on partner.galaxus.ch");
  const headers: Record<string, string> = { "content-type": capture.contentType ?? "application/json" };
  for (const [k, v] of Object.entries(capture.headers ?? {})) headers[k.toLowerCase()] = applyPlaceholders(v, tokens);
  return { url: url.toString(), headers, body: applyPlaceholders(capture.body, tokens) };
}

/** Mask long opaque values (tokens/state blobs) for logs. Cookie values never pass through here. */
export function redactForLog(text: string, max = 400): string {
  return text.replace(/[A-Za-z0-9+/=_\-%.]{40,}/g, (s) => `${s.slice(0, 6)}…[${s.length}]`).slice(0, max);
}
