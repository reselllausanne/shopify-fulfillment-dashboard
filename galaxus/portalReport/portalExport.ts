/**
 * Pure helpers for the Partner Portal "Assortment errors" export (no network).
 * Flow (verified live 2 Dec 2026): see portalHtmx.ts; the final file is
 *   GET /ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport?filePath=CatalogueItemIssues%2F<providerId>%2F<yyyy.MM.dd.HHmmss>_AssortmentErrors.xlsx
 */
import { PORTAL_ORIGIN } from "./portalHtml";

export const DEFERRED_REPORT_ENDPOINT = "/ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport";
/** Page hosting the Download button (given by the user; override with --page-url). */
export const DEFAULT_ISSUES_PAGE = "/en/ui/ProviderOfferIntegration/IssuesOverview/Show";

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

/** Mask long opaque values (tokens/state blobs) for logs. Cookie values never pass through here. */
export function redactForLog(text: string, max = 400): string {
  return text.replace(/[A-Za-z0-9+/=_\-%.]{40,}/g, (s) => `${s.slice(0, 6)}…[${s.length}]`).slice(0, max);
}
