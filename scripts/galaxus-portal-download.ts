/**
 * Galaxus Partner Portal downloader (OPTIONAL, read-only GETs, fragile by nature).
 *
 *   Auth: env GALAXUS_PORTAL_COOKIE, else the file $GALAXUS_PORTAL_COOKIE_FILE (default ~/.galaxus-portal-cookie,
 *   refreshed by `npm run galaxus:portal:cookie`). See docs/galaxus-publication-audit.md.
 *   npx tsx scripts/galaxus-portal-download.ts feeds                       # list data sources (ShowMyFeedsOverview)
 *   npx tsx scripts/galaxus-portal-download.ts list   --guid=<DataSourceGuid>   # archived files of one feed
 *   npx tsx scripts/galaxus-portal-download.ts get    --guid=<DataSourceGuid> [--latest=1] [--out=~/Downloads]
 *   npx tsx scripts/galaxus-portal-download.ts lookup --gtin=<GTIN> | --key=<ProviderKey>   # AssortmentOverview search
 *
 * Assortment ERRORS export (the Excel the audit imports):
 *   ... errors-discover [--page-url=/en/ui/ProviderOfferIntegration/IssuesOverview]   # what the page exposes (tokens, listed files)
 *   ... errors --file-path=CatalogueItemIssues/<id>/<yyyy.MM.dd.HHmmss>_AssortmentErrors.xlsx   # direct GET of a known file
 *   ... errors [--poll-seconds=240] [--out=.data/galaxus-portal]     # click "Download Error Report" (htmx), poll ~35 s, download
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
  extractReportFilePaths,
  isXlsxBuffer,
  parseReportFilePath,
  redactForLog,
  type ReportFilePath,
} from "../galaxus/portalReport/portalExport";
import {
  buildInteractionBody,
  classifyDownloadState,
  extractLazyTargets,
  findButtonWrapperTarget,
  findStlName,
  interactionHeaders,
  parseFragmentRoot,
  parseStlState,
  type FragmentRoot,
  type StateInput,
} from "../galaxus/portalReport/portalHtmx";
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
  let c = String(process.env.GALAXUS_PORTAL_COOKIE ?? "").trim();
  if (!c) {
    const file = (process.env.GALAXUS_PORTAL_COOKIE_FILE || join(homedir(), ".galaxus-portal-cookie")).replace(/^~(?=$|\/)/, homedir());
    if (existsSync(file)) c = readFileSync(file, "utf8").trim();
  }
  if (!c) {
    throw new Error(
      "no portal cookie: set GALAXUS_PORTAL_COOKIE, or refresh the file with `npm run galaxus:portal:cookie` (default ~/.galaxus-portal-cookie)."
    );
  }
  return c;
}

async function portalGet(pathOrUrl: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
  let url = new URL(pathOrUrl, PORTAL_ORIGIN);
  // Same-origin redirects are followed by hand (the portal adds the /en locale prefix with a 307);
  // a redirect to a login/other host means the cookie is dead.
  for (let hop = 0; hop < 4; hop++) {
    if (url.origin !== PORTAL_ORIGIN) throw new Error(`refusing non-portal URL ${url.origin}`);
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: { cookie: cookieHeader(), accept: "text/html,*/*", "user-agent": "resell-audit/1.0", referer: PAGE_ABS(), ...extraHeaders },
    });
    if (res.status < 300 || res.status >= 400) return res;
    const loc = res.headers.get("location");
    const next = loc ? new URL(loc, url) : null;
    if (!next || next.origin !== PORTAL_ORIGIN || /login|signin|account|oauth|connect\/authorize/i.test(next.pathname)) {
      throw new Error(`portal redirected to ${next ? next.origin + next.pathname : "?"} -> cookie expired? run \`npm run galaxus:portal:cookie\`.`);
    }
    await res.arrayBuffer().catch(() => undefined);
    url = next;
  }
  throw new Error("portal redirect loop -> cookie expired? run `npm run galaxus:portal:cookie`.");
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
  console.log(`page bytes: ${html.length}`);
  const targets = extractLazyTargets(html);
  console.log(`lazy partials: ${targets.length}`);
  for (const t of targets) console.log(`  ${t}`);
  const wrapper = findButtonWrapperTarget(html);
  console.log(`download button partial: ${wrapper ?? "NOT FOUND"}`);
  if (wrapper) {
    const root = await loadFragmentRoot(wrapper);
    console.log(`fragment: ${root.fragment}  post: ${root.post}  vals: ${Object.keys(root.vals).join(", ")}  headers: ${Object.keys(root.headers).join(", ")}`);
  }
  const listed = extractReportFilePaths(html);
  console.log(`listed report files: ${listed.length}`);
  for (const l of listed.slice(0, 10)) console.log(`  ${l.fileName}`);
}

async function loadFragmentRoot(target: string): Promise<FragmentRoot> {
  const res = await portalGet(target, { "x-requested-with": "XMLHttpRequest" });
  const body = await res.text();
  debugWrite("button-partial.json", body);
  if (!res.ok) throw new Error(`button partial HTTP ${res.status}: ${redactForLog(body, 200)}`);
  return parseFragmentRoot(body);
}

const PAGE_ABS = () => `${PORTAL_ORIGIN}${arg("page-url") ?? process.env.GALAXUS_PORTAL_ERRORS_PAGE ?? DEFAULT_ISSUES_PAGE}`;

async function interact(root: FragmentRoot, kind: "load" | "click" | "poll", state: StateInput[], names: { button?: string | null; pollTimer?: string | null }, tag: string): Promise<string> {
  const body = buildInteractionBody(root, kind, state, names);
  const r = await portalPost(root.post, interactionHeaders(root, PAGE_ABS()), body.toString());
  debugWrite(`${tag}.html`, r.text);
  if (r.status >= 400) {
    throw new Error(`${kind} POST HTTP ${r.status}: ${redactForLog(r.text, 200)}${r.status === 401 || r.status === 403 ? " -> cookie expired? run `npm run galaxus:portal:cookie`" : ""}`);
  }
  return r.text;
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
  if (process.argv.includes("--use-listed")) {
    const newest = extractReportFilePaths(html)[0];
    if (!newest) throw new Error("the page lists no report file (the page does not link generated files; drop --use-listed)");
    console.error(`using newest listed file ${newest.fileName} (NOT freshly generated)`);
    return downloadDeferredReport(newest, out);
  }

  const target = findButtonWrapperTarget(html);
  if (!target) throw new Error("download button partial (InteractiveButtonWrapper) not found on the page: markup changed, wrong --page-url, or session expired");
  const root = await loadFragmentRoot(target);

  // 1. initial render of the button, 2. click, 3. poll until the file path shows up
  let reply = await interact(root, "load", parseStlState(""), {}, "1-load");
  reply = await interact(root, "load", parseStlState(reply), {}, "1-load");
  const button = findStlName(reply, /DownloadReportButton$/) ?? `${root.fragment}.DownloadReportButton`;
  const clickedAt = Date.now();
  reply = await interact(root, "click", parseStlState(reply), { button }, "2-click");
  let st = classifyDownloadState(reply);
  const timer = () => findStlName(reply, /PollTimer$/) ?? `${root.fragment}.PollTimer`;
  console.error(`export requested (in progress: ${st.inProgress})`);
  const deadline = clickedAt + Math.max(20, Number(arg("poll-seconds") ?? "240")) * 1000;
  for (let i = 1; !st.filePath; i += 1) {
    if (st.failed) throw new Error("the portal reports ExcelGenerationFailed");
    if (Date.now() > deadline) throw new Error(`report not ready after ${Math.round((Date.now() - clickedAt) / 1000)} s (poll attempts ${st.pollAttempts}). Re-run, or use --file-path later.`);
    await sleep(2000);
    reply = await interact(root, "poll", parseStlState(reply), { pollTimer: timer() }, `3-poll-${i}`);
    st = classifyDownloadState(reply);
    if (i % 5 === 0) console.error(`waiting… (${Math.round((Date.now() - clickedAt) / 1000)} s, attempts ${st.pollAttempts})`);
  }
  const rp = parseReportFilePath(st.filePath);
  if (!rp) throw new Error(`unexpected file path in the response: ${redactForLog(st.filePath, 120)}`);
  console.error(`report ready after ${Math.round((Date.now() - clickedAt) / 1000)} s: ${rp.fileName}`);
  return downloadDeferredReport(rp, out);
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
