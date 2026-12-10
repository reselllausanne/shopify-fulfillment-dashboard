/**
 * Pure helpers to read the Galaxus Partner Portal HTML (used by scripts/galaxus-portal-download.ts).
 * Everything here is string-in / data-out; no network. The portal markup was only inspected from
 * the accessibility tree + DevTools of an already-open tab (2 Dec 2026), so selectors are
 * deliberately loose and the downloader fails loudly when nothing matches.
 */

export const PORTAL_ORIGIN = "https://partner.galaxus.ch";

export type ArchivedFileLink = {
  url: string;
  dataSourceGuid: string | null;
  filePath: string | null;
  fileName: string | null;
  versionId: string | null;
  containerName: string | null;
  /** raw `timestampCet` query value (portal wall-clock, Europe/Zurich) */
  timestampCet: string | null;
};

function decodeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)));
}

/** `href="...DownloadArchivedFile?..."` links of ShowMyFeedDetails (import history). */
export function extractArchivedFileLinks(html: string): ArchivedFileLink[] {
  const out: ArchivedFileLink[] = [];
  const seen = new Set<string>();
  const re = /href\s*=\s*(?:"([^"]*DownloadArchivedFile[^"]*)"|'([^']*DownloadArchivedFile[^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const raw = decodeHtml(m[1] ?? m[2] ?? "");
    let u: URL;
    try {
      u = new URL(raw, PORTAL_ORIGIN);
    } catch {
      continue;
    }
    if (u.origin !== PORTAL_ORIGIN) continue; // never send the cookie elsewhere
    const key = u.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    const filePath = u.searchParams.get("filePath");
    out.push({
      url: key,
      dataSourceGuid: u.searchParams.get("dataSourceGuid") ?? u.searchParams.get("DataSourceGuid"),
      filePath,
      fileName: filePath ? (filePath.split("/").pop() ?? null) : null,
      versionId: u.searchParams.get("versionId"),
      containerName: u.searchParams.get("containerName"),
      timestampCet: u.searchParams.get("timestampCet"),
    });
  }
  return out;
}

/** Heuristic: an expired cookie yields a login / SSO page instead of the requested content. */
export function looksLikeLoginPage(input: { status: number; url: string; contentType: string | null; body: string }): boolean {
  if (input.status === 401 || input.status === 403) return true;
  if (/login|signin|sign-in|account\.digitecgalaxus|identity|oauth|authorize/i.test(new URL(input.url).pathname + new URL(input.url).host)) return true;
  if (/text\/html/i.test(input.contentType ?? "")) {
    const head = input.body.slice(0, 6000).toLowerCase();
    if (/type="password"|name="password"|<title>[^<]*(login|sign in|anmelden|connexion)/.test(head)) return true;
  }
  return false;
}

export type AssortmentOverviewRow = {
  providerKey: string;
  gtin: string;
  manufacturerKey: string;
  productName: string;
  brand: string;
  category: string;
  price: string;
  stock: string;
  assortmentError: string;
};

function stripTags(s: string): string {
  return decodeHtml(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/**
 * Parse the result table of `AssortmentOverview/ShowAssortmentOverview?Gtin=…&ProviderProductKey=…`.
 * Columns (as seen in the UI): Partner Product Id | GTIN | Manufacturer Key | Product Name | Brand |
 * Category | Price | Stock | Assortment Error. Header order is read from <th>, so reordering is fine.
 */
export function parseAssortmentOverviewRows(html: string): AssortmentOverviewRow[] {
  const table = /<table[\s\S]*?<\/table>/i.exec(html)?.[0];
  if (!table) return [];
  const rows = [...table.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((r) => r[0]);
  if (rows.length < 2) return [];
  const headers = [...rows[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => stripTags(c[1]).toLowerCase());
  const idx = (re: RegExp) => headers.findIndex((h) => re.test(h));
  const col = {
    providerKey: idx(/partner product id|providerproductkey|partner.?id/),
    gtin: idx(/^gtin$/),
    manufacturerKey: idx(/manufacturer/),
    productName: idx(/product name/),
    brand: idx(/^brand$/),
    category: idx(/^category$/),
    price: idx(/^price$/),
    stock: idx(/^stock$/),
    assortmentError: idx(/assortment error|error/),
  };
  if (col.providerKey < 0 && col.gtin < 0) return [];
  const out: AssortmentOverviewRow[] = [];
  for (const r of rows.slice(1)) {
    const cells = [...r.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => stripTags(c[1]));
    if (!cells.length) continue;
    const g = (i: number) => (i >= 0 ? (cells[i] ?? "") : "");
    out.push({
      providerKey: g(col.providerKey),
      gtin: g(col.gtin),
      manufacturerKey: g(col.manufacturerKey),
      productName: g(col.productName),
      brand: g(col.brand),
      category: g(col.category),
      price: g(col.price),
      stock: g(col.stock),
      assortmentError: g(col.assortmentError),
    });
  }
  return out;
}

export type FeedOverviewEntry = { dataSourceGuid: string; detailsUrl: string };

/** "Details" links of ShowMyFeedsOverview -> DataSourceGuid list (price / stock / master / specs). */
export function extractFeedDetailsLinks(html: string): FeedOverviewEntry[] {
  const out: FeedOverviewEntry[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*"([^"]*ShowMyFeedDetails[^"]*)"/gi)) {
    const raw = decodeHtml(m[1]);
    let u: URL;
    try {
      u = new URL(raw, PORTAL_ORIGIN);
    } catch {
      continue;
    }
    const guid = u.searchParams.get("DataSourceGuid") ?? u.searchParams.get("dataSourceGuid");
    if (!guid || seen.has(guid.toLowerCase())) continue;
    seen.add(guid.toLowerCase());
    out.push({ dataSourceGuid: guid, detailsUrl: u.toString() });
  }
  return out;
}
