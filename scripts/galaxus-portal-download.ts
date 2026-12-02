/**
 * Galaxus Partner Portal downloader (OPTIONAL, read-only GETs, fragile by nature).
 *
 *   export GALAXUS_PORTAL_COOKIE='<Cookie header copied from the browser, see docs/galaxus-publication-audit.md>'
 *   npx tsx scripts/galaxus-portal-download.ts feeds                       # list data sources (ShowMyFeedsOverview)
 *   npx tsx scripts/galaxus-portal-download.ts list   --guid=<DataSourceGuid>   # archived files of one feed
 *   npx tsx scripts/galaxus-portal-download.ts get    --guid=<DataSourceGuid> [--latest=1] [--out=~/Downloads]
 *   npx tsx scripts/galaxus-portal-download.ts lookup --gtin=<GTIN> | --key=<ProviderKey>   # AssortmentOverview search
 *
 * Assortment ERRORS export (the Excel the audit imports):
 *   ... errors-discover [--page-url=/en/ui/ProviderOfferIntegration/IssuesOverview]   # what the page exposes (tokens, listed files)
 *   ... errors --file-path=CatalogueItemIssues/<id>/<yyyy.MM.dd.HHmmss>_AssortmentErrors.xlsx   # direct GET of a known file
 *   ... errors --post-body-file=<capture.json> [--poll-seconds=180] [--out=.data/galaxus-portal]  # trigger generation, poll, download
 *   ... errors --use-listed        # newest file the page already links (no trigger)
 *   Prints `FILE=<path>` on success. See docs/galaxus-publication-audit.md (section "Export automatique").
 *
 * Safety: GET only, host pinned to partner.galaxus.ch, cookie only read from env (never logged,
 * never stored), nothing is written except the downloaded file. The cookie expires (session): on a
 * login redirect the script stops with a clear message. Manual upload of the Excel
 * (scripts/galaxus-portal-report-import.ts) stays the primary path.
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DEFAULT_ISSUES_PAGE,
  buildDeferredReportUrl,
  buildTriggerRequest,
  extractPageTokens,
  extractReportFilePaths,
  isXlsxBuffer,
  parseReportFilePath,
  parseTriggerCapture,
  redactForLog,
  type ReportFilePath,
} from "../galaxus/portalReport/portalExport";
import {
  PORTAL_ORIGIN,
  extractArchivedFileLinks,
  extractFeedDetailsLinks,
  looksLikeLoginPage,
  parseAssortmentOverviewRows,
} from "../galaxus/portalReport/portalHtml";

const FEEDS_OVERVIEW = "/en/ui/ProviderOfferIntegration/MyCatalogueFeeds/ShowMyFeedsOverview";
const FEED_DETAILS = "/ui/ProviderOfferIntegration/MyCatalogueFeeds/ShowMyFeedDetails";
const ASSORTMENT_SEARCH = "/en/ui/ProviderOfferIntegration/AssortmentOverview/ShowAssortmentOverview";

function arg(name: string): string | null {
  const hit = process.argv.slice(3).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function cookieHeader(): string {
  const c = String(process.env.GALAXUS_PORTAL_COOKIE ?? "").trim();
  if (!c) throw new Error("GALAXUS_PORTAL_COOKIE is not set (copy the Cookie request header from the browser devtools; it expires).");
  return c;
}

async function portalGet(pathOrUrl: string): Promise<Response> {
  const url = new URL(pathOrUrl, PORTAL_ORIGIN);
  if (url.origin !== PORTAL_ORIGIN) throw new Error(`refusing non-portal URL ${url.origin}`);
  const res = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: { cookie: cookieHeader(), accept: "text/html,*/*", "user-agent": "resell-audit/1.0 (read-only)" },
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`portal redirected to ${res.headers.get("location")} -> cookie expired? Copy a fresh Cookie header.`);
  }
  return res;
}

async function portalHtml(pathOrUrl: string): Promise<string> {
  const res = await portalGet(pathOrUrl);
  const body = await res.text();
  if (looksLikeLoginPage({ status: res.status, url: res.url || new URL(pathOrUrl, PORTAL_ORIGIN).toString(), contentType: res.headers.get("content-type"), body })) {
    throw new Error("portal returned a login page (HTTP " + res.status + ") -> cookie expired. Copy a fresh Cookie header.");
  }
  if (!res.ok) throw new Error(`portal HTTP ${res.status}`);
  return body;
}

async function portalPost(urlStr: string, headers: Record<string, string>, body: string): Promise<{ status: number; text: string; contentType: string | null }> {
  const url = new URL(urlStr, PORTAL_ORIGIN);
  if (url.origin !== PORTAL_ORIGIN) throw new Error(`refusing non-portal URL ${url.origin}`);
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...headers,
      cookie: cookieHeader(),
      accept: "*/*",
      "user-agent": "resell-audit/1.0",
      origin: PORTAL_ORIGIN,
      referer: PORTAL_ORIGIN + "/",
    },
    body,
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`portal redirected to ${res.headers.get("location")} -> cookie expired? Copy a fresh Cookie header.`);
  }
  return { status: res.status, text: await res.text(), contentType: res.headers.get("content-type") };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dataDir(): string {
  const d = resolve((arg("out") ?? ".data/galaxus-portal").replace(/^~(?=$|\/)/, homedir()));
  mkdirSync(d, { recursive: true });
  return d;
}

function debugWrite(name: string, content: string) {
  const dir = arg("debug-dir");
  if (!dir) return;
  mkdirSync(resolve(dir), { recursive: true });
  writeFileSync(join(resolve(dir), name), content); // may contain page tokens, never the cookie
}

/** GET DownloadDeferredReport?filePath=... and save the xlsx. Returns the local path. */
async function downloadDeferredReport(rp: ReportFilePath, out: string): Promise<string> {
  const dest = join(out, rp.fileName);
  if (existsSync(dest)) {
    console.error(`= already on disk ${dest}`);
    return dest;
  }
  const res = await portalGet(buildDeferredReportUrl(rp.filePath));
  const buf = Buffer.from(await res.arrayBuffer());
  if (!res.ok || !isXlsxBuffer(buf)) {
    throw new Error(
      `DownloadDeferredReport did not return an xlsx (HTTP ${res.status}, ${res.headers.get("content-type")}, ${buf.length} bytes): ` +
        redactForLog(buf.subarray(0, 300).toString("utf8"))
    );
  }
  writeFileSync(dest, buf);
  return dest;
}

async function fetchIssuesPage(): Promise<string> {
  const pageUrl = arg("page-url") ?? process.env.GALAXUS_PORTAL_ERRORS_PAGE ?? DEFAULT_ISSUES_PAGE;
  const html = await portalHtml(pageUrl);
  debugWrite("issues-page.html", html);
  return html;
}

async function errorsDiscover() {
  const html = await fetchIssuesPage();
  const t = extractPageTokens(html);
  console.log(`page bytes: ${html.length}`);
  console.log(`hidden inputs: ${Object.entries(t.hidden).map(([k, v]) => `${k}(${v.length} chars)`).join(", ") || "none"}`);
  console.log(`meta tokens:   ${Object.entries(t.meta).map(([k, v]) => `${k}(${v.length} chars)`).join(", ") || "none"}`);
  console.log(`DownloadButtonInteractive mentions: ${t.componentSnippets.length}`);
  for (const sn of t.componentSnippets) console.log("  - " + redactForLog(sn.replace(/\s+/g, " "), 500));
  const listed = extractReportFilePaths(html);
  console.log(`listed report files: ${listed.length}`);
  for (const l of listed.slice(0, 10)) console.log(`  ${l.fileName} (provider ${l.providerId})`);
}

async function errorsExport(): Promise<string> {
  const out = dataDir();
  const direct = arg("file-path");
  if (direct) {
    const rp = parseReportFilePath(direct);
    if (!rp) throw new Error("--file-path must look like CatalogueItemIssues/<providerId>/<yyyy.MM.dd.HHmmss>_AssortmentErrors.xlsx");
    return downloadDeferredReport(rp, out);
  }

  const html = await fetchIssuesPage();
  const baseline = new Set(extractReportFilePaths(html).map((p) => p.filePath));
  const bodyFile = arg("post-body-file");

  if (!bodyFile) {
    if (process.argv.includes("--use-listed")) {
      const newest = [...baseline].map((p) => parseReportFilePath(p)!).sort((a, b) => (b.timestampUtc?.getTime() ?? 0) - (a.timestampUtc?.getTime() ?? 0))[0];
      if (!newest) throw new Error("the page lists no report file (run errors-discover); use --post-body-file to trigger a fresh export");
      console.error(`using newest listed file ${newest.fileName} (NOT freshly generated)`);
      return downloadDeferredReport(newest, out);
    }
    throw new Error(
      "no trigger body: pass --post-body-file=<capture.json> (see docs: Payload of the DownloadButtonInteractive POST), " +
        "or --file-path=…, or --use-listed"
    );
  }

  const capture = parseTriggerCapture(readFileSync(resolve(bodyFile), "utf8"));
  const tokens = extractPageTokens(html);
  const req = buildTriggerRequest(capture, tokens);
  const started = Date.now();
  const deadline = started + Math.max(10, Number(arg("poll-seconds") ?? "180")) * 1000;
  // accept files generated at/after (start - 5 min): clock skew + a report generated by our own click
  const notBefore = started - 5 * 60_000;
  for (let attempt = 1; ; attempt += 1) {
    const r = await portalPost(req.url, req.headers, req.body);
    debugWrite(`trigger-${attempt}.txt`, r.text);
    if (looksLikeLoginPage({ status: r.status, url: req.url, contentType: r.contentType, body: r.text })) {
      throw new Error(`trigger returned a login/forbidden page (HTTP ${r.status}) -> cookie expired, or antiforgery token missing/stale. Body excerpt: ${redactForLog(r.text, 200)}`);
    }
    if (r.status >= 400) throw new Error(`trigger HTTP ${r.status}: ${redactForLog(r.text, 300)}`);
    const fresh = extractReportFilePaths(r.text).filter((p) => !baseline.has(p.filePath) || (p.timestampUtc?.getTime() ?? 0) >= notBefore);
    const hit = fresh.find((p) => (p.timestampUtc?.getTime() ?? 0) >= notBefore) ?? fresh[0];
    if (hit) {
      console.error(`report ready after ${attempt} call(s): ${hit.fileName}`);
      return downloadDeferredReport(hit, out);
    }
    if (Date.now() > deadline) {
      throw new Error(`no report file path in ${attempt} trigger response(s) within the poll window. Last response: ${redactForLog(r.text, 300)}. Re-run with --debug-dir=<dir> and inspect.`);
    }
    console.error(`waiting for report… (call ${attempt}, HTTP ${r.status}, ${r.text.length} bytes)`);
    await sleep(3000);
  }
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === "feeds") {
    const links = extractFeedDetailsLinks(await portalHtml(FEEDS_OVERVIEW));
    if (!links.length) throw new Error("no 'Details' links found on ShowMyFeedsOverview (markup changed?)");
    for (const l of links) console.log(l.dataSourceGuid);
    console.log(`${links.length} data source(s) (price / stock / master / specs: open each to see which)`);
    return;
  }
  if (cmd === "list" || cmd === "get") {
    const guid = arg("guid");
    if (!guid) throw new Error("--guid=<DataSourceGuid> required (run `feeds` first)");
    const html = await portalHtml(`${FEED_DETAILS}?DataSourceGuid=${encodeURIComponent(guid)}`);
    const files = extractArchivedFileLinks(html);
    if (!files.length) throw new Error("no DownloadArchivedFile links found on ShowMyFeedDetails (markup changed / history empty?)");
    if (cmd === "list") {
      for (const f of files) console.log(`${f.timestampCet ?? "?"}  ${f.fileName ?? "?"}  version=${f.versionId ?? "?"}`);
      console.log(`${files.length} archived file(s)`);
      return;
    }
    const latest = Math.max(1, Number(arg("latest") ?? "1"));
    const out = resolve((arg("out") ?? join(homedir(), "Downloads")).replace(/^~(?=$|\/)/, homedir()));
    mkdirSync(out, { recursive: true });
    for (const f of files.slice(0, latest)) {
      const digits = (f.timestampCet ?? new Date().toISOString()).replace(/[^0-9]/g, "").slice(0, 14).padEnd(14, "0");
      // same spelling as the portal's own "Processed_On_2026.11.24.135905" names (importer reads it)
      const stamp = `${digits.slice(0, 4)}.${digits.slice(4, 6)}.${digits.slice(6, 8)}.${digits.slice(8, 14)}`;
      const dest = join(out, `${(f.fileName ?? "archived").replace(/\.csv$/i, "")}_Processed_On_${stamp}.csv`);
      if (existsSync(dest)) {
        console.log(`= exists ${dest}`);
        continue;
      }
      const res = await portalGet(f.url);
      const ct = res.headers.get("content-type");
      if (!res.ok || /text\/html/i.test(ct ?? "") || !res.body) throw new Error(`download failed or returned HTML (HTTP ${res.status}) -> cookie expired?`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest));
      console.log(`+ ${dest}`);
    }
    return;
  }
  if (cmd === "errors-discover") {
    await errorsDiscover();
    return;
  }
  if (cmd === "errors") {
    const file = await errorsExport();
    console.log(`FILE=${file}`);
    return;
  }
  if (cmd === "lookup") {
    const gtin = arg("gtin");
    const key = arg("key");
    if (!gtin && !key) throw new Error("--gtin=<GTIN> or --key=<ProviderKey> required");
    const qs = new URLSearchParams({ ProviderProductKey: key ?? "", Gtin: gtin ?? "" });
    const rows = parseAssortmentOverviewRows(await portalHtml(`${ASSORTMENT_SEARCH}?${qs.toString()}`));
    if (!rows.length) console.log("no row (not in the assortment, or markup changed)");
    for (const r of rows) console.log(JSON.stringify(r));
    return;
  }
  throw new Error("usage: galaxus-portal-download.ts errors | errors-discover | feeds | list --guid= | get --guid= [--latest=N] [--out=dir] | lookup --gtin=|--key=");
}

main().catch((err) => {
  console.error(`ERROR: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
