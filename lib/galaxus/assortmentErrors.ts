import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { CookieJar, PORTAL, PORTAL_DIR, PORTAL_SESSION, SessionExpired, UA, browse, readSession, writeJson } from "./portalDownload";
import { xlsxRowIter } from "./xlsxRows";

/**
 * Galaxus « Assortment errors » (supplier portal → Assortment → Errors → « Download Error Report »): every product
 * Galaxus keeps offline and why (image missing, a specification missing, GTIN not valid…). Galaxus sends this
 * nowhere else: it is fetched once a day with the owner's portal session (same session as portalDownload.ts),
 * the way the browser does it (the button asks for the file, the page waits for it, then fetches it).
 *
 *   .data/galaxus-portal/YYYY-MM-DD/assortment-errors.xlsx    the file as it came
 *   .data/galaxus-portal/assortment-errors.json              summary of the last download, and its status
 *   table GalaxusAssortmentError                              one line per product and error, replaced each day;
 *                                                             an error with more than MAX_STORED_PER_ERROR lines is
 *                                                             counted in the summary and left in the file only
 *
 *   GALAXUS_ASSORTMENT_ERRORS=0   off (on with GALAXUS_PORTAL_SYNC=1)
 */

const BUTTON_PAGE = "/en/ui/ProviderOfferIntegration/IssuesOverview/InteractiveButtonWrapper?includeProductsWithUnknownAvailability=False";
const FRAGMENT = "InteractiveDownloadButton";
const SUMMARY = path.join(PORTAL_DIR, "assortment-errors.json");
const POLL_MS = 2_000;
const MAX_WAIT_MS = 10 * 60_000;

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#x2B;/g, "+").replace(/&amp;/g, "&");

/** Pure: where the button posts and the values it sends (hx-post, hx-vals of the fragment root). */
export function fragmentOf(html: string): { post: string; vals: Record<string, string> } | null {
  const root = /<div[^>]*stl-fragment="InteractiveDownloadButton"[^>]*>/.exec(html)?.[0];
  if (!root) return null;
  const post = /hx-post="([^"]+)"/.exec(root)?.[1];
  const vals = /hx-vals="([^"]+)"/.exec(root)?.[1];
  if (!post || !vals) return null;
  return { post: decode(post), vals: JSON.parse(decode(vals)) as Record<string, string> };
}

/** Pure: the hidden state the page carries from one request to the next (sent back as written). */
export function stateOf(html: string): Record<string, string> {
  return Object.fromEntries([...html.matchAll(/<input[^>]*name="(__state\.[^"]+)"[^>]*value="([^"]*)"/g)].map((m) => [m[1], decode(m[2])]));
}

/** Pure: the file the page fetches once the report is ready. */
export function reportUrlOf(html: string): string | null {
  const m = /["'](\/ui\/ProviderOfferIntegration\/IssuesOverview\/DownloadDeferredReport\?filePath=[^"']+)["']/.exec(html);
  return m ? decode(m[1]) : null;
}

export type AssortmentErrorRow = {
  providerKey: string;
  errorTitle: string;
  further: string;
  gtin: string | null;
  brand: string | null;
  productName: string | null;
  category: string | null;
  errorValue: string | null;
  feedField: string | null;
  actionType: string | null;
  failureDate: string | null;
};

/** Pure: the sheet's rows → one line per product and error (header names as Galaxus writes them). */
export function errorRowsOf(rows: Iterable<string[]>): AssortmentErrorRow[] {
  const data = rows[Symbol.iterator]();
  const first = data.next();
  if (first.done) return [];
  const head = first.value;
  const at = (name: string) => head.findIndex((h) => String(h).trim().toLowerCase() === name.toLowerCase());
  const col = {
    key: at("Partner Product Id"),
    gtin: at("GTIN"),
    name: at("Product Name"),
    brand: at("Brand"),
    category: at("Category"),
    title: at("Error Title"),
    further: at("Further information"),
    value: at("Error Value"),
    field: at("Partner Feed Field"),
    action: at("Action Type"),
    failed: at("Failure Date"),
  };
  if (col.key < 0 || col.title < 0) throw new Error("Rapport d'erreurs Galaxus : colonnes « Partner Product Id » / « Error Title » introuvables.");
  const txt = (r: string[], i: number) => (i >= 0 ? String(r[i] ?? "").trim() || null : null);
  const seen = new Set<string>();
  const out: AssortmentErrorRow[] = [];
  for (let n = data.next(); !n.done; n = data.next()) {
    const r = n.value;
    const providerKey = txt(r, col.key);
    const errorTitle = txt(r, col.title);
    if (!providerKey || !errorTitle) continue;
    const further = txt(r, col.further) ?? "";
    const k = `${providerKey}\u0000${errorTitle}\u0000${further}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      providerKey,
      errorTitle,
      further,
      gtin: txt(r, col.gtin),
      brand: txt(r, col.brand),
      productName: txt(r, col.name),
      category: txt(r, col.category),
      errorValue: txt(r, col.value),
      feedField: txt(r, col.field),
      actionType: txt(r, col.action),
      failureDate: txt(r, col.failed),
    });
  }
  return out;
}

export type AssortmentErrorSummary = {
  at: string;
  day: string;
  products: number;
  lines: number;
  byError: Record<string, number>;
  bySupplier: Record<string, number>;
  missingProperty: Record<string, number>;
};

/** Pure: counts a person reads (products by error, by supplier prefix, which specification is missing). */
export function summarize(rows: AssortmentErrorRow[], at: Date, day: string): AssortmentErrorSummary {
  const inc = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);
  const byError: Record<string, number> = {};
  const missingProperty: Record<string, number> = {};
  const supplierProducts = new Map<string, Set<string>>();
  for (const r of rows) {
    inc(byError, r.errorTitle);
    if (r.errorTitle === "Property value missing" && r.further) inc(missingProperty, r.further);
    const pre = r.providerKey.split("_")[0].toUpperCase();
    if (!supplierProducts.has(pre)) supplierProducts.set(pre, new Set());
    supplierProducts.get(pre)!.add(r.providerKey);
  }
  return {
    at: at.toISOString(),
    day,
    products: new Set(rows.map((r) => r.providerKey)).size,
    lines: rows.length,
    byError,
    bySupplier: Object.fromEntries([...supplierProducts].map(([k, v]) => [k, v.size])),
    missingProperty,
  };
}

type Fetch = typeof fetch;
type Deps = { fetch?: Fetch; sleep?: (ms: number) => Promise<void>; now?: () => number };

/** Asks the portal for the report, waits for it like the page does, and returns the file. */
export async function fetchAssortmentErrorReport(jar: CookieJar, deps: Deps = {}): Promise<Buffer> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const page = await browse(jar, PORTAL + BUTTON_PAGE);
  const html = await page.text();
  const frag = fragmentOf(html);
  if (!frag) {
    if (/sign[- ]?in|login/i.test(html) && !/InteractiveDownloadButton/.test(html)) throw new SessionExpired("le portail a demandé une connexion");
    throw new Error("Rapport d'erreurs Galaxus : bouton de téléchargement introuvable (page changée ?).");
  }
  let state: Record<string, string> = {};
  const call = async (extra: Record<string, string>): Promise<string> => {
    const url = new URL(PORTAL + frag.post);
    const body = new URLSearchParams({ ...frag.vals, __dummy: "", ...state, __fragment: FRAGMENT, ...extra });
    const res = await doFetch(url, {
      method: "POST",
      body,
      redirect: "manual",
      headers: { "User-Agent": UA, Cookie: jar.header(url), "Content-Type": "application/x-www-form-urlencoded", "HX-Request": "true", "HX-Current-URL": PORTAL + BUTTON_PAGE, "X-Dg-Interactive": "true" },
      signal: AbortSignal.timeout(90_000),
    });
    jar.store(url, res.headers.getSetCookie?.() ?? []);
    if (res.status >= 300 && res.status < 400) throw new SessionExpired("le portail a redirigé vers la connexion");
    if (!res.ok) throw new Error(`Rapport d'erreurs Galaxus : le portail a répondu ${res.status}.`);
    const text = await res.text();
    state = stateOf(text);
    return text;
  };

  await call({ __event: "load" });
  let text = await call({ __event: "click", __trigger: `${FRAGMENT}.DownloadReportButton` });
  const started = now();
  while (state[`__state.${FRAGMENT}.ExcelGenerated`] !== "true") {
    if (state[`__state.${FRAGMENT}.ExcelGenerationFailed`] === "true") throw new Error("Rapport d'erreurs Galaxus : le portail n'a pas pu générer le fichier.");
    if (state[`__state.${FRAGMENT}.ExcelGenerationInProgress`] !== "true") throw new Error("Rapport d'erreurs Galaxus : la génération ne démarre pas.");
    if (now() - started > MAX_WAIT_MS) throw new Error("Rapport d'erreurs Galaxus : fichier pas prêt après 10 minutes.");
    await sleep(POLL_MS);
    text = await call({ __event: "load", __trigger: `${FRAGMENT}.PollTimer` });
  }
  const link = reportUrlOf(text);
  if (!link) throw new Error("Rapport d'erreurs Galaxus : fichier prêt mais lien introuvable.");
  const res = await browse(jar, PORTAL + link);
  if (!res.ok) throw new Error(`Rapport d'erreurs Galaxus : téléchargement ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.readUInt32LE(0) !== 0x04034b50) throw new Error("Rapport d'erreurs Galaxus : le fichier reçu n'est pas un Excel.");
  return buf;
}

/**
 * Since 2026-12-25 Galaxus reports ~700,000 lines, mostly one error of its own (« Product Type assignment is
 * missing »). Rewriting all of them in the database every day would cost far more than anyone reads there.
 */
export const MAX_STORED_PER_ERROR = 100_000;
export function storedRows(rows: AssortmentErrorRow[], max = MAX_STORED_PER_ERROR): AssortmentErrorRow[] {
  const count = new Map<string, number>();
  for (const r of rows) count.set(r.errorTitle, (count.get(r.errorTitle) ?? 0) + 1);
  return rows.filter((r) => (count.get(r.errorTitle) ?? 0) <= max);
}

const INSERT_SQL = `
  INSERT INTO "GalaxusAssortmentError" ("providerKey", "errorTitle", "further", "gtin", "brand", "productName", "category",
    "errorValue", "feedField", "actionType", "failureDate", "reportDay")
  SELECT r."providerKey", r."errorTitle", r."further", r."gtin", r."brand", r."productName", r."category", r."errorValue",
    r."feedField", r."actionType", r."failureDate", $2
  FROM jsonb_to_recordset($1::jsonb) AS r("providerKey" text, "errorTitle" text, "further" text, "gtin" text, "brand" text,
    "productName" text, "category" text, "errorValue" text, "feedField" text, "actionType" text, "failureDate" text)
  ON CONFLICT DO NOTHING`;

/** Replaces the table with today's report (one transaction: readers see yesterday's or today's, never half). */
export async function storeAssortmentErrors(rows: AssortmentErrorRow[], day: string): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`DELETE FROM "GalaxusAssortmentError"`);
      for (let i = 0; i < rows.length; i += 2_000) await tx.$executeRawUnsafe(INSERT_SQL, JSON.stringify(rows.slice(i, i + 2_000)), day);
    },
    { timeout: 600_000 }
  );
}

export type AssortmentErrorStatus = { lastTryAt: string | null; lastOkAt: string | null; error: string | null; summary: AssortmentErrorSummary | null };

export async function loadAssortmentErrorStatus(): Promise<AssortmentErrorStatus> {
  try {
    return JSON.parse(await fs.readFile(SUMMARY, "utf8")) as AssortmentErrorStatus;
  } catch {
    return { lastTryAt: null, lastOkAt: null, error: null, summary: null };
  }
}

const zurichDay = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });

/** Pure: once a day, after the positions download; a failure is retried two hours later. */
export function assortmentErrorsDue(now: Date, status: AssortmentErrorStatus): boolean {
  if (status.lastOkAt && zurichDay(new Date(status.lastOkAt)) === zurichDay(now)) return false;
  if (status.error && status.lastTryAt && now.getTime() - Date.parse(status.lastTryAt) < 2 * 3_600_000) return false;
  return true;
}

/** Downloads today's report, keeps the file, replaces the table, writes the summary. */
export async function downloadAssortmentErrors(now: Date = new Date()): Promise<AssortmentErrorSummary> {
  const before = await loadAssortmentErrorStatus();
  const tried = { ...before, lastTryAt: now.toISOString() };
  try {
    const jar = new CookieJar(await readSession());
    const file = await fetchAssortmentErrorReport(jar);
    await writeJson(PORTAL_SESSION, { cookies: jar.cookies, savedAt: now.toISOString() });
    const day = zurichDay(now);
    await fs.mkdir(path.join(PORTAL_DIR, day), { recursive: true });
    await fs.writeFile(path.join(PORTAL_DIR, day, "assortment-errors.xlsx"), file);
    const rows = errorRowsOf(xlsxRowIter(file));
    if (rows.length === 0 && (before.summary?.lines ?? 0) > 1_000) throw new Error("Rapport d'erreurs Galaxus vide alors que le précédent ne l'était pas : table gardée telle quelle.");
    await storeAssortmentErrors(storedRows(rows), day);
    const summary = summarize(rows, now, day);
    await writeJson(SUMMARY, { lastTryAt: tried.lastTryAt, lastOkAt: now.toISOString(), error: null, summary } satisfies AssortmentErrorStatus, 0o644);
    return summary;
  } catch (err) {
    const expired = err instanceof SessionExpired;
    const error = expired ? `Session du portail Galaxus expirée (${err.message}).` : err instanceof Error ? err.message : String(err);
    await writeJson(SUMMARY, { ...tried, error } satisfies AssortmentErrorStatus, 0o644);
    throw err;
  }
}
