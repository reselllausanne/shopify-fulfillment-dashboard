/**
 * Galaxus Partner Portal downloader (OPTIONAL, read-only GETs, fragile by nature).
 *
 *   export GALAXUS_PORTAL_COOKIE='<Cookie header copied from the browser, see docs/galaxus-publication-audit.md>'
 *   npx tsx scripts/galaxus-portal-download.ts feeds                       # list data sources (ShowMyFeedsOverview)
 *   npx tsx scripts/galaxus-portal-download.ts list   --guid=<DataSourceGuid>   # archived files of one feed
 *   npx tsx scripts/galaxus-portal-download.ts get    --guid=<DataSourceGuid> [--latest=1] [--out=~/Downloads]
 *   npx tsx scripts/galaxus-portal-download.ts lookup --gtin=<GTIN> | --key=<ProviderKey>   # AssortmentOverview search
 *
 * Safety: GET only, host pinned to partner.galaxus.ch, cookie only read from env (never logged,
 * never stored), nothing is written except the downloaded file. The cookie expires (session): on a
 * login redirect the script stops with a clear message. Manual upload of the Excel
 * (scripts/galaxus-portal-report-import.ts) stays the primary path.
 */
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
      const stamp = (f.timestampCet ?? new Date().toISOString()).replace(/[^0-9]/g, "").slice(0, 14);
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
  throw new Error("usage: galaxus-portal-download.ts feeds | list --guid= | get --guid= [--latest=N] [--out=dir] | lookup --gtin=|--key=");
}

main().catch((err) => {
  console.error(`ERROR: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
