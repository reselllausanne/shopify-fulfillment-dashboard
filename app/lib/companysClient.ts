/**
 * Companys (www.companys.com/de-ch, DK Company Online AG, Baar) — discovery + product page reader.
 *
 * The shop is a Next.js site. Asked with the header `RSC: 1`, a product page answers with its data only ("flight"
 * rows). The product object in there holds what the page does not show: the exact stock per size. The JSON-LD block of
 * the same page is a second, independent source for barcode, price and in stock / sold out: both are compared, and a
 * size on which they disagree is never sold (see companysPricing.ts).
 */
import { scraperFetchText } from "@/app/lib/scraperProxy";

export const COMPANYS_BASE_URL = "https://www.companys.com/de-ch";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type CompanysSize = {
  gtin: string;
  /** As the shop names it; waist and length together for trousers: "25/32". */
  size: string;
  /** Pieces in the online warehouse. */
  stock: number;
  /** What the JSON-LD of the same page says; null = this size is not in the JSON-LD. */
  listedInStock: boolean | null;
  listedPriceChf: number | null;
};

export type CompanysProduct = {
  url: string;
  slug: string;
  styleNo: string;
  colorNo: string;
  title: string;
  brand: string;
  /** Raw site value: FEMALE | MALE | UNISEX | … */
  gender: string | null;
  /** Shelf of the shop, e.g. { key: "Jackets", label: "Jacken" }. */
  shopGroup: { key: string; label: string } | null;
  /** Finer kind of garment, e.g. "Blazer". */
  modelGroup: string | null;
  designGroup: string | null;
  colorName: string | null;
  colorGroup: string | null;
  description: string | null;
  composition: string | null;
  lining: string | null;
  filling: string | null;
  care: string[];
  fit: string | null;
  length: string | null;
  sleeve: string | null;
  /** What one piece costs today, VAT included. */
  priceChf: number;
  /** Price before reduction, VAT included. */
  normalPriceChf: number;
  images: string[];
  sizes: CompanysSize[];
  /** Same model in the other colours: a second way to discover products. */
  siblingSlugs: string[];
};

export class CompanysPageGoneError extends Error {}
export class CompanysParseError extends Error {}

const PRODUCT_SLUG_RE = /^[a-z0-9][a-z0-9_.-]*--[a-z0-9]+-[a-z0-9]+$/i;

export function isCompanysProductSlug(slug: string): boolean {
  return PRODUCT_SLUG_RE.test(slug);
}

/** "https://www.companys.com/de-ch/x--1-2?a=b" or "de-ch/x--1-2" → "x--1-2"; null when it is no product. */
export function companysSlugFromUrl(url: string | null | undefined): string | null {
  const slug = String(url ?? "").split(/[?#]/)[0]!.replace(/\/+$/, "").split("/").pop() ?? "";
  return isCompanysProductSlug(slug) ? slug : null;
}

/**
 * Style and colour numbers, the end of the address ("x--20125220-900004442" → "20125220-900004442"). The words before
 * change when the shop renames an article, and the old address keeps working.
 */
export function companysProductId(slug: string): string {
  return slug.slice(slug.lastIndexOf("--") + 2).toLowerCase();
}

// ---------------------------------------------------------------- flight rows

type FlightRows = Map<string, unknown>;

/**
 * React "flight" rows: `<hex id>:<json>\n`, and long texts as `<hex id>:T<hex byte length>,<text>` without a line end.
 * Lengths are in bytes, so the walk is done on the buffer.
 */
export function parseFlightRows(payload: string): FlightRows {
  const buf = Buffer.from(payload, "utf8");
  const rows: FlightRows = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const colon = buf.indexOf(0x3a, pos);
    if (colon < 0) break;
    const id = buf.toString("latin1", pos, colon);
    if (!/^[0-9a-f]*$/i.test(id)) {
      const next = buf.indexOf(0x0a, pos);
      if (next < 0) break;
      pos = next + 1;
      continue;
    }
    if (buf[colon + 1] === 0x54 /* T */) {
      const comma = buf.indexOf(0x2c, colon);
      const length = Number.parseInt(buf.toString("latin1", colon + 2, comma), 16);
      if (comma < 0 || !Number.isFinite(length)) break;
      rows.set(id, buf.toString("utf8", comma + 1, comma + 1 + length));
      pos = comma + 1 + length;
      continue;
    }
    let end = buf.indexOf(0x0a, colon);
    if (end < 0) end = buf.length;
    const first = buf[colon + 1];
    // Only JSON rows; module (I), hint (H) and debug (D) rows carry no data.
    if (first === 0x7b || first === 0x5b || first === 0x22) {
      try {
        rows.set(id, JSON.parse(buf.toString("utf8", colon + 1, end)));
      } catch {
        /* not a data row */
      }
    }
    pos = end + 1;
  }
  return rows;
}

/** The flight payload of a page read as HTML (`self.__next_f.push([1,"…"])`). */
export function flightFromHtml(html: string): string {
  let out = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) out += JSON.parse(m[1]!) as string;
  return out;
}

/** Follow "$2c" and "$2c:props:images" references; "$undefined" and "$D<date>" become plain values. */
function deref(value: unknown, rows: FlightRows, depth = 0): unknown {
  if (typeof value !== "string" || value[0] !== "$" || depth > 8) return value;
  if (value === "$undefined") return undefined;
  if (value.startsWith("$$")) return value.slice(1);
  if (value.startsWith("$D")) return value.slice(2);
  const m = /^\$([0-9a-f]+)((?::[^:]+)*)$/i.exec(value);
  if (!m) return value;
  let current: unknown = rows.get(m[1]!);
  for (const part of m[2] ? m[2].slice(1).split(":") : []) {
    current = deref(current, rows, depth + 1);
    if (current === null || typeof current !== "object") return undefined;
    // An element row is ["$", type, key, props]; paths name "props".
    current =
      Array.isArray(current) && current[0] === "$" && part === "props"
        ? current[3]
        : (current as Record<string, unknown>)[part];
  }
  return deref(current, rows, depth + 1);
}

type Json = Record<string, unknown>;

function field(obj: unknown, key: string, rows: FlightRows): unknown {
  return obj && typeof obj === "object" ? deref((obj as Json)[key], rows) : undefined;
}

function text(value: unknown): string | null {
  const s = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return s || null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function looksLikeProduct(node: Json): boolean {
  return "styleNo" in node && "variantNo" in node && "price" in node && "sizes" in node && "category" in node;
}

/** Every full product object of the payload (the page's own one, sometimes recommendations as well). */
function findProducts(rows: FlightRows): Json[] {
  const found: Json[] = [];
  const stack: unknown[] = [...rows.values()];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (!Array.isArray(node) && looksLikeProduct(node as Json)) found.push(node as Json);
    for (const child of Object.values(node)) if (child && typeof child === "object") stack.push(child);
  }
  return found;
}

/** The JSON-LD ProductGroup, wherever the payload carries it (always as a string). */
function findJsonLd(rows: FlightRows): Json | null {
  const stack: unknown[] = [...rows.values()];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === "string") {
      if (node.includes('"ProductGroup"') && node.trimStart().startsWith("{")) {
        try {
          return JSON.parse(node) as Json;
        } catch {
          /* keep looking */
        }
      }
    } else if (node && typeof node === "object") stack.push(...Object.values(node));
  }
  return null;
}

// ------------------------------------------------------------------- product

function centsToChf(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) / 100 : 0;
}

/** Photos are served as AVIF or WebP by default; with a width the shop's image server always answers JPEG. */
export function companysJpegUrl(url: string): string {
  const id = url.split(/[?#]/)[0]!.split("/").pop();
  return `https://images.dkcompanyshop.com/${id}?w=1200`;
}

const NOT_FOUND_RE = /NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK;404/;

export function parseCompanysProduct(payload: string, slug: string): CompanysProduct {
  const rows = parseFlightRows(payload.includes("self.__next_f.push(") ? flightFromHtml(payload) : payload);
  const id = companysProductId(slug);
  const isOwn = (p: unknown) => {
    const other = companysSlugFromUrl(String(field(p, "url", rows) ?? ""));
    return other !== null && companysProductId(other) === id;
  };
  const node = findProducts(rows).find(isOwn);
  if (!node) {
    // The shop answers 200 for an article it no longer has; only the page data says "not found".
    if (NOT_FOUND_RE.test(payload)) throw new CompanysPageGoneError(`not found: ${slug}`);
    throw new CompanysParseError(`no product data for ${slug}`);
  }

  const get = (key: string) => field(node, key, rows);
  const category = get("category");
  const color = get("color");
  const material = get("material");
  const fitting = get("fitting");
  const price = get("price");
  const care = get("care");
  const shopGroup = field(category, "shopGroup", rows);

  const ld = findJsonLd(rows);
  const listed = new Map<string, { price: number | null; inStock: boolean }>();
  for (const v of list(ld?.hasVariant) as Json[]) {
    const offer = (Array.isArray(v.offers) ? v.offers[0] : v.offers) as Json | undefined;
    const amount = Number(offer?.price);
    listed.set(String(v.gtin ?? ""), {
      price: Number.isFinite(amount) && amount > 0 ? amount : null,
      inStock: /\/InStock$/i.test(String(offer?.availability ?? "")),
    });
  }

  // One line per barcode: the same size can be held in more than one online warehouse.
  const sizes = new Map<string, CompanysSize>();
  for (const raw of list(get("sizes"))) {
    const s = deref(raw, rows) as Json;
    const gtin = String(deref(s?.ean, rows) ?? "").trim();
    const stock = Math.max(0, Math.floor(Number(deref(s?.stock, rows)) || 0));
    const known = sizes.get(gtin);
    if (known) known.stock += stock;
    else {
      const l = listed.get(gtin);
      sizes.set(gtin, {
        gtin,
        size: [text(String(deref(s?.size, rows) ?? "")), text(String(deref(s?.length, rows) ?? ""))].filter(Boolean).join("/"),
        stock,
        listedInStock: l ? l.inStock : null,
        listedPriceChf: l ? l.price : null,
      });
    }
  }

  const variants = list(get("variants")).map((v) => deref(v, rows));
  const own = variants.find(isOwn);
  const rawImages = list(get("images")).length ? list(get("images")) : list(field(own, "images", rows));
  const images = rawImages.map((i) => text(field(deref(i, rows), "url", rows))).filter((u): u is string => Boolean(u));
  // The JSON-LD puts the picture on a person first, as the shop does; its order wins when it is there.
  const ldImages = (Array.isArray(ld?.image) ? ld!.image : ld?.image ? [ld.image] : []).filter(
    (u): u is string => typeof u === "string"
  );

  const normal = centsToChf(field(price, "normal", rows));
  const sale = centsToChf(field(price, "sale", rows));

  return {
    url: `${COMPANYS_BASE_URL}/${slug}`,
    slug,
    styleNo: text(String(get("styleNo") ?? "")) ?? "",
    colorNo: text(String(get("variantNo") ?? "")) ?? "",
    title: text(get("title")) ?? "",
    brand: text(field(get("brand"), "brand", rows)) ?? "",
    gender: text(field(category, "gender", rows)),
    shopGroup: text(field(shopGroup, "key", rows))
      ? { key: text(field(shopGroup, "key", rows))!, label: text(field(shopGroup, "value", rows)) ?? "" }
      : null,
    modelGroup: text(field(field(category, "modelGroup", rows), "value", rows)),
    designGroup: text(field(field(category, "designGroup", rows), "value", rows)),
    colorName: text(field(color, "title", rows)),
    colorGroup: text(field(color, "group", rows)),
    description: text(get("description")),
    composition: text(field(material, "composition", rows)),
    lining: text(field(material, "lining", rows)),
    filling: text(field(material, "filling", rows)),
    care: ["washing", "bleach", "tumble", "iron", "dryCleaning"]
      .map((k) => text(field(field(care, k, rows), "text", rows)))
      .filter((t): t is string => Boolean(t)),
    fit: text(field(fitting, "fit", rows)),
    length: text(field(fitting, "length", rows)),
    sleeve: text(field(fitting, "sleeve", rows)),
    priceChf: sale > 0 ? sale : normal,
    normalPriceChf: Math.max(normal, sale),
    images: [...new Set((ldImages.length ? ldImages : images).map(companysJpegUrl))],
    sizes: [...sizes.values()],
    siblingSlugs: variants
      .map((v) => companysSlugFromUrl(String(field(v, "url", rows) ?? "")))
      .filter((s): s is string => s !== null && companysProductId(s) !== id),
  };
}

// ------------------------------------------------------------------- reading

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const RETRY_WAIT_MS = [1_500, 6_000, 20_000];

/**
 * One page, with patience: direct reads first, and the proxies only when the shop refuses us (403 / 429 / 503).
 * A page that is gone (404 / 410, or sent elsewhere) throws CompanysPageGoneError and is not retried.
 */
export async function fetchCompanysText(url: string, opts: { rsc?: boolean } = {}): Promise<string> {
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    "Accept-Language": "de-CH,de;q=0.9",
    ...(opts.rsc ? { RSC: "1" } : {}),
  };
  let last: unknown;
  for (let attempt = 0; attempt <= RETRY_WAIT_MS.length; attempt++) {
    if (attempt) await sleep(RETRY_WAIT_MS[attempt - 1]! * (0.7 + Math.random() * 0.6));
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000), redirect: "follow" });
      if (res.status === 404 || res.status === 410) throw new CompanysPageGoneError(`HTTP ${res.status} ${url}`);
      const wanted = companysSlugFromUrl(url);
      if (wanted && res.redirected && companysSlugFromUrl(res.url) !== wanted) {
        throw new CompanysPageGoneError(`moved to ${res.url}`);
      }
      if (res.ok) return await res.text();
      last = new Error(`HTTP ${res.status} ${url}`);
      if (attempt >= 1 && [403, 429, 503].includes(res.status)) {
        return await scraperFetchText(url, { headers, timeoutMs: 45_000, shopKey: "cpy" });
      }
    } catch (error) {
      if (error instanceof CompanysPageGoneError) throw error;
      last = error;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

export function parseSitemapLocs(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]!);
}

/** Product links of any page of the shop (category pages show products the sitemap forgets). */
export function productSlugsInPage(payload: string): string[] {
  const out = new Set<string>();
  for (const m of payload.matchAll(/de-ch\/([a-z0-9][a-z0-9_.-]*--[a-z0-9]+-[a-z0-9]+)/gi)) out.add(m[1]!);
  return [...out];
}

export async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) await worker(items[next++]!);
    })
  );
}

export type CompanysDiscovery = { slugs: string[]; inSitemap: number; onlyInCategories: number; categoryErrors: number };

/** Sitemap + every category page. The sitemap alone misses about 0.2 % of the products on sale. */
export async function discoverCompanysProducts(concurrency: number): Promise<CompanysDiscovery> {
  const [products, categories] = await Promise.all([
    fetchCompanysText(`${COMPANYS_BASE_URL}/sitemap/products.xml`),
    fetchCompanysText(`${COMPANYS_BASE_URL}/sitemap/categories.xml`),
  ]);
  // By style and colour number: the same article can be listed under its old and its new name.
  const slugs = new Map<string, string>();
  const add = (slug: string | null) => {
    if (slug && !slugs.has(companysProductId(slug))) slugs.set(companysProductId(slug), slug);
  };
  parseSitemapLocs(products).forEach((url) => add(companysSlugFromUrl(url)));
  const inSitemap = slugs.size;
  let categoryErrors = 0;
  await runPool(parseSitemapLocs(categories), concurrency, async (url) => {
    try {
      productSlugsInPage(await fetchCompanysText(url, { rsc: true })).forEach(add);
    } catch (error) {
      if (!(error instanceof CompanysPageGoneError)) categoryErrors++;
    }
  });
  return { slugs: [...slugs.values()], inSitemap, onlyInCategories: slugs.size - inSitemap, categoryErrors };
}

export async function fetchCompanysProduct(slug: string): Promise<CompanysProduct> {
  const url = `${COMPANYS_BASE_URL}/${slug}`;
  try {
    return parseCompanysProduct(await fetchCompanysText(url, { rsc: true }), slug);
  } catch (error) {
    if (!(error instanceof CompanysParseError)) throw error;
    // The data-only answer was not usable: the full page carries the same data.
    return parseCompanysProduct(await fetchCompanysText(url), slug);
  }
}
