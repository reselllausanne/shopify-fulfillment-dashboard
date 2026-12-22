/**
 * GTIN → official brand product page, via Google (SerpAPI).
 *
 * Brand PDP URLs do not contain the GTIN, but third-party pages (Amazon, sssports, …)
 * name the product with its style code ("Bq5453-001"). So:
 *   1. Google the GTIN (12/13/14-digit variants) → collect results naming a known brand + style code.
 *   2. Vote the most frequent style code.
 *   3. Google `site:<brand domain> <style code>` → first PDP URL on the brand domain.
 */

export type SearchResult = { link: string; title?: string; snippet?: string; thumbnail?: string; isShopping?: boolean };
export type SearchFn = (query: string) => Promise<SearchResult[]>;

type BrandDef = {
  key: string;
  /** Matched against title/snippet (lowercase). */
  keywords: RegExp;
  /** Brand site hosts (suffix match). */
  hosts: string[];
  /** Style-code shape on that brand. */
  styleCode: RegExp;
  /** `site:` filter used for the official page search. */
  siteQuery: string;
  /** Free resolver (no search): URL that redirects to the PDP for a style code. */
  directUrl?: (styleCode: string) => string;
};

export const BRANDS: BrandDef[] = [
  {
    key: "nike",
    keywords: /\b(nike|jordan)\b/i,
    hosts: ["nike.com"],
    styleCode: /\b([A-Z]{1,2}\d{4}-\d{3})\b/gi,
    siteQuery: "site:nike.com/ch",
    // Verified: nike.com/ch/t/x/<STYLE> 301s to the real PDP (slug + id resolved by Nike).
    directUrl: (code) => `https://www.nike.com/ch/t/x/${code}`,
  },
  {
    key: "adidas",
    keywords: /\badidas\b/i,
    hosts: ["adidas.ch", "adidas.com"],
    styleCode: /\b([A-Z]{1,2}\d{4,5})\b/g,
    siteQuery: "site:adidas.ch",
  },
  {
    key: "puma",
    keywords: /\bpuma\b/i,
    hosts: ["puma.com"],
    styleCode: /\b(\d{6}[ -]\d{2})\b/g,
    siteQuery: "site:ch.puma.com",
  },
  {
    key: "newbalance",
    keywords: /\bnew balance\b/i,
    hosts: ["newbalance.ch", "newbalance.com"],
    styleCode: /\b([A-Z]{2,4}\d{3,5}[A-Z]{0,3})\b/g,
    siteQuery: "site:newbalance.ch",
  },
];

/** GTIN spellings seen in the wild: as stored, without leading zeros, 12/13/14 digits. */
export function gtinSearchVariants(gtin: string): string[] {
  const d = String(gtin ?? "").replace(/\D/g, "");
  if (!d) return [];
  const stripped = d.replace(/^0+/, "");
  const out = new Set<string>();
  for (const len of [12, 13, 14]) {
    if (stripped.length <= len) out.add(stripped.padStart(len, "0"));
  }
  out.add(d);
  // UPC-A (12) first: most US-origin brand listings use it.
  return Array.from(out).sort((a, b) => (a.length === 12 ? -1 : b.length === 12 ? 1 : 0));
}

export function detectBrand(results: SearchResult[]): BrandDef | null {
  const score = new Map<string, number>();
  for (const r of results) {
    const text = `${r.title ?? ""} ${r.snippet ?? ""} ${r.link}`;
    for (const b of BRANDS) if (b.keywords.test(text)) score.set(b.key, (score.get(b.key) ?? 0) + 1);
  }
  let best: BrandDef | null = null;
  let bestN = 0;
  for (const b of BRANDS) {
    const n = score.get(b.key) ?? 0;
    if (n > bestN) {
      best = b;
      bestN = n;
    }
  }
  return best;
}

/** Most frequent style code among results that name the brand. */
export function voteStyleCode(results: SearchResult[], brand: BrandDef): string | null {
  const votes = new Map<string, number>();
  for (const r of results) {
    const text = `${r.title ?? ""} ${r.snippet ?? ""} ${decodeURIComponent(r.link)}`;
    if (!brand.keywords.test(text)) continue;
    const seen = new Set<string>();
    for (const m of text.matchAll(new RegExp(brand.styleCode.source, brand.styleCode.flags.includes("i") ? "gi" : "g"))) {
      const code = m[1].toUpperCase();
      if (seen.has(code)) continue;
      seen.add(code);
      votes.set(code, (votes.get(code) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let bestN = 0;
  for (const [code, n] of votes) {
    if (n > bestN) {
      best = code;
      bestN = n;
    }
  }
  return best;
}

export function pickOfficialPage(results: SearchResult[], brand: BrandDef, styleCode: string): string | null {
  const code = styleCode.toUpperCase();
  const hostOk = (link: string) => {
    try {
      const h = new URL(link).hostname.toLowerCase();
      return brand.hosts.some((x) => h === x || h.endsWith(`.${x}`));
    } catch {
      return false;
    }
  };
  const onBrand = results.filter((r) => hostOk(r.link));
  const exact = onBrand.find((r) => decodeURIComponent(r.link).toUpperCase().includes(code));
  return (exact ?? onBrand[0])?.link ?? null;
}

export type FindBrandPageResult = {
  ok: boolean;
  brand: string | null;
  styleCode: string | null;
  url: string | null;
  evidence: string[];
  error?: string;
  /** Pages returned by the GTIN search. Kept so a non-shoe (socks, laces, a game) can still be named. */
  results?: SearchResult[];
};

const SKIP_HOST = /(?:^|\.)(google|facebook|instagram|pinterest|youtube|tiktok|duckduckgo|bing|yahoo)\./i;
const GENERIC_DIRECTORY_TITLE = /\b(?:upc codes?\s*&?\s*barcode|upc\s*lookup|ean\s*lookup|barcode\s*lookup|product\s*scanner|ean\s*search|gtin\s*lookup|find\s+.*\s+upc\s*&\s*barcode)\b/i;

const KNOWN_BRANDS: Array<[RegExp, string]> = [
  [/\b(?:air\s+jordan|jordan)\b/i, "Jordan"],
  [/\bnike\b/i, "Nike"],
  [/\badidas\b/i, "adidas"],
  [/\bpuma\b/i, "Puma"],
  [/\bnew\s+balance\b/i, "New Balance"],
  [/\basics\b/i, "ASICS"],
  [/\bsalomon\b/i, "Salomon"],
  [/\barc['’]?teryx\b/i, "Arc'teryx"],
  [/\bthe\s+north\s+face\b/i, "The North Face"],
  [/\bsupreme\b/i, "Supreme"],
  [/\bst[uü]ssy\b/i, "Stüssy"],
  [/\bcarhartt\b/i, "Carhartt"],
  [/\bugg\b/i, "UGG"],
  [/\btimberland\b/i, "Timberland"],
  [/\bcrocs\b/i, "Crocs"],
  [/\bbirkenstock\b/i, "Birkenstock"],
  [/\bconverse\b/i, "Converse"],
  [/\bvans\b/i, "Vans"],
  [/\byeezy\b/i, "Yeezy"],
  [/\bhoka\b/i, "Hoka"],
  [/\bsaucony\b/i, "Saucony"],
  [/\breebok\b/i, "Reebok"],
  [/\bmizuno\b/i, "Mizuno"],
  [/\blacoste\b/i, "Lacoste"],
  [/\bralph\s+lauren\b/i, "Ralph Lauren"],
  [/\bstone\s+island\b/i, "Stone Island"],
  [/\bmoncler\b/i, "Moncler"],
  [/\boff-white\b/i, "Off-White"],
  [/\bbalenciaga\b/i, "Balenciaga"],
  [/\bcrep\s+protect\b/i, "Crep Protect"],
  [/\bjason\s+markk\b/i, "Jason Markk"],
  [/\blego\b/i, "LEGO"],
  [/\binfinity\s+nado\b/i, "Infinity Nado"],
  [/\bauldey\b/i, "Auldey"],
  [/\balpha\s+group\b/i, "Alpha Group"],
  [/\bbeyblade\b/i, "Beyblade"],
  [/\bnocco\b/i, "NOCCO"],
  [/\bred\s*bull\b/i, "Red Bull"],
  [/\bmonster\s+energy\b/i, "Monster"],
  [/\bcelcius\b|\bcelsius\b/i, "Celsius"],
  [/\bpok[eé]mon\b/i, "Pokémon"],
  [/\bnintendo\b/i, "Nintendo"],
  [/\bplaystation\b/i, "PlayStation"],
  [/\bsony\b/i, "Sony"],
  [/\bfunko\b/i, "Funko"],
  [/\bpop\s*mart\b/i, "Pop Mart"],
  [/\bstanley\b/i, "Stanley"],
  [/\byeti\b/i, "Yeti"],
  [/\bapple\b/i, "Apple"],
  [/\bbeats\b/i, "Beats"],
  [/\bjbl\b/i, "JBL"],
  [/\bcasio\b/i, "Casio"],
  [/\bg-shock\b/i, "G-Shock"],
  [/\boakley\b/i, "Oakley"],
  [/\bray-ban\b/i, "Ray-Ban"],
  [/\bnew\s+era\b/i, "New Era"],
  [/\bpatagonia\b/i, "Patagonia"],
  [/\bunder\s+armour\b/i, "Under Armour"],
  [/\bchampion\b/i, "Champion"],
  [/\bdickies\b/i, "Dickies"],
  [/\bdr\.?\s*martens\b/i, "Dr. Martens"],
  [/\bveja\b/i, "Veja"],
  [/\bautry\b/i, "Autry"],
  [/\bfj[aä]llr[aä]ven\b/i, "Fjällräven"],
  [/\beastpak\b/i, "Eastpak"],
  [/\bherschel\b/i, "Herschel"],
  [/\brains\b/i, "Rains"],
  [/\bessentials\b/i, "Essentials"],
  [/\bfear\s+of\s+god\b/i, "Fear of God"],
  [/\bcorteiz\b/i, "Corteiz"],
  [/\btrapstar\b/i, "Trapstar"],
  [/\bdiadora\b/i, "Diadora"],
  [/\bfila\b/i, "Fila"],
  [/\bkappa\b/i, "Kappa"],
  [/\bumbro\b/i, "Umbro"],
  [/\bon\s+running\b/i, "On"],
];

function detectAnyBrand(blob: string): string | null {
  for (const [re, label] of KNOWN_BRANDS) {
    if (re.test(blob)) return label;
  }
  const labeled = blob.match(
    /\b(?:brand(?:\s+name)?|marque|marke|торговая\s+марка|бренд|tm)\s*[,.:]?\s*([A-Za-z0-9'&.-]+(?:\s+[A-Za-z0-9'&.-]+)?)/i
  );
  const candidate = labeled?.[1]?.trim();
  if (candidate && candidate.length >= 2 && candidate.length <= 28 && !/^(?:na|n\/a|none|unknown)$/i.test(candidate)) {
    return candidate;
  }
  return null;
}

/** Prefer a Latin/readable shop title over a Cyrillic/CJK catalogue dump of the same GTIN. */
function titleScriptScore(title: string): number {
  const letters = title.replace(/[^A-Za-z\u00C0-\u024F\u0400-\u04FF\u4E00-\u9FFF]/g, "");
  if (!letters) return 0;
  const latin = (title.match(/[A-Za-z\u00C0-\u024F]/g) ?? []).length;
  return latin / letters.length;
}

function cleanResultTitle(title: string, digits: string[]): string {
  let out = title
    .split(/\s+[|–—]\s+/)[0]
    .replace(/\s+-\s+(?:eBay|Amazon\S*|Zalando\S*|Galaxus\S*|Digitec\S*|Allegro\S*|StockX|GOAT|Foot Locker\S*|JD Sports\S*|Snipes\S*|Courir\S*|Manor\S*|Ochsner\S*|Decathlon\S*|FNAC\S*|Cdiscount\S*|Rakuten\S*|Shopify\S*).*$/i, "")
    .replace(/^(?:buy|acheter|kaufen)\s+/i, "")
    .replace(/\s*\.\.\.\s*$/, "");
  for (const d of digits) out = out.replace(new RegExp(`\\b${d}\\b`, "g"), "");
  return out.replace(/[\s,;-]+$/, "").replace(/^[\s,;-]+/, "").replace(/\s+/g, " ").trim();
}

type ExtractedSize = { sizeLabel: string | null; sizeEu: string | null; sizeUs: string | null };

function normalizeSizeToken(raw: string): ExtractedSize {
  const s = raw.replace(/\s+/g, " ").trim();
  const eu = /^(?:EU|EUR|FR)\s*(\d{2}(?:[.,]\d)?(?:\s*[123]\/[23])?)$/i.exec(s);
  if (eu) {
    const v = eu[1].replace(",", ".");
    return { sizeLabel: `EU ${v}`, sizeEu: v, sizeUs: null };
  }
  const uk = /^UK\s*(\d{1,2}(?:[.,]\d)?)$/i.exec(s);
  if (uk) return { sizeLabel: `UK ${uk[1].replace(",", ".")}`, sizeEu: null, sizeUs: null };
  const us = /^US\s*(\d{1,2}(?:[.,]\d)?[CYW]?)$/i.exec(s);
  if (us) {
    const v = us[1].replace(",", ".").toUpperCase();
    return { sizeLabel: `US ${v}`, sizeEu: null, sizeUs: v };
  }
  if (/^(?:one\s*size|taille\s*unique|einheitsgr[oö]sse|os|osfa)$/i.test(s)) {
    return { sizeLabel: "Unique", sizeEu: null, sizeUs: null };
  }
  return { sizeLabel: s, sizeEu: null, sizeUs: null };
}

/** "37½" / "37,5" / "42" → "37.5" / "42" when it can only be an EU shoe size (30-52), else null. */
function euFromBare(raw: string): string | null {
  const v = raw.replace(/\s*½/, ".5").replace(",", ".").trim();
  if (!/^\d{2}(?:\.5)?$/.test(v)) return null;
  const n = Number(v);
  return n >= 30 && n <= 52 ? v : null;
}

const SIZE_OPTION_NAME = /size|taille|gr[oö][ßs]e|pointure|rozmiar|taglia|talla|tamanho|maat|storlek|st[øo]rrelse|koko|velikost|m[ée]ret|eu/i;

/**
 * Shop pages in the results that run on Shopify publish every variant with its barcode at /products/<handle>.js.
 * The variant whose barcode is this code names its size exactly ("New Balance 1906 … Taglia 37½").
 */
export async function sizeFromShopifyStorePages(
  gtin: string,
  results: SearchResult[],
  fetchJson: (url: string) => Promise<any | null> = defaultFetchJson,
): Promise<(ExtractedSize & { url: string }) | null> {
  const digits = gtinSearchVariants(gtin);
  const seen = new Set<string>();
  const pages: string[] = [];
  for (const r of results) {
    let u: URL;
    try {
      u = new URL(r.link);
    } catch {
      continue;
    }
    const m = /\/products\/([^/?#]+)/.exec(u.pathname);
    if (!m || SKIP_HOST.test(u.hostname)) continue;
    const url = `${u.origin}${u.pathname.slice(0, m.index)}/products/${m[1].replace(/\.(?:js|json)$/, "")}.js`;
    if (seen.has(url)) continue;
    seen.add(url);
    pages.push(url);
    if (pages.length >= 4) break;
  }
  for (const url of pages) {
    const product = await fetchJson(url).catch(() => null);
    const variants: any[] = Array.isArray(product?.variants) ? product.variants : [];
    const variant = variants.find((v) => digits.some((d) => String(v?.barcode ?? "").replace(/\D/g, "").replace(/^0+/, "") === d.replace(/^0+/, "")));
    if (!variant) continue;
    const options: any[] = Array.isArray(product?.options) ? product.options : [];
    const idx = options.findIndex((o) => SIZE_OPTION_NAME.test(String(o?.name ?? o ?? "")));
    const raw = String(
      (idx >= 0 ? variant[`option${idx + 1}`] : options.length <= 1 ? variant.option1 ?? variant.title : null) ?? "",
    ).trim();
    if (!raw || /^default title$/i.test(raw)) continue;
    const eu = euFromBare(raw.replace(/^EU\s*/i, ""));
    if (eu) return { sizeLabel: `EU ${eu}`, sizeEu: eu, sizeUs: null, url };
    const token = normalizeSizeToken(raw);
    if (token.sizeEu || token.sizeUs) return { ...token, url };
  }
  return null;
}

async function defaultFetchJson(url: string): Promise<any | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000), headers: { accept: "application/json" } });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

function sizeBesideGtin(text: string, digits: string[]): ExtractedSize | null {
  // Strongest signal: a size written right before this code with nothing in between ("UK 8.5 2116917472859").
  // Pages list several sizes, each followed by its own code: the neighbour's size must never be taken.
  for (const d of digits) {
    const re = new RegExp(`\\b((?:UK|EU|EUR|FR|US)\\s*\\d{1,2}(?:[.,]\\d)?(?:\\s*[123]\\/[23])?[CYW]?)\\s*[.:|,;-]?\\s*${d}\\b`, "i");
    const m = re.exec(text);
    if (m) return normalizeSizeToken(m[1]);
    // Size tables written "38.5, GTIN 4571633471902 ; 39, GTIN …": a bare number is only trusted as EU (30-52).
    const table = new RegExp(`(?:^|[\\s;,(])(\\d{2}(?:[.,]5)?|\\d{2}\\s?½)\\s*[,:]?\\s*(?:GTIN|EAN|UPC)\\s*[:#]?\\s*${d}\\b`, "i").exec(text);
    if (table) {
      const eu = euFromBare(table[1]);
      if (eu) return { sizeLabel: `EU ${eu}`, sizeEu: eu, sizeUs: null };
    }
  }
  const candidates: Array<{ index: number; len: number; size: ExtractedSize }> = [];
  const patterns: Array<[RegExp, (m: RegExpMatchArray) => ExtractedSize]> = [
    [/\b((?:2[0-9]|3[0-9]|4[0-9])\s*[-–/]\s*(?:2[0-9]|3[0-9]|4[0-9]))\b/g, (m) => ({ sizeLabel: m[1].replace(/\s*[-–/]\s*/, "-"), sizeEu: null, sizeUs: null })],
    [/\b((?:EU|EUR|FR|US|UK)\s*\d{1,2}(?:[.,]\d)?(?:\s*[123]\/[23])?[CYW]?)\b/gi, (m) => normalizeSizeToken(m[1])],
    [/\b(XXS|XS|S\/M|M\/L|L\/XL|S-M|M-L|L-XL|XXL|2XL|3XL|XL|ONE\s*SIZE|TAILLE\s*UNIQUE)\b/gi, (m) => normalizeSizeToken(m[1].toUpperCase())],
    [/\b(\d{2,3}\s*cm)\b/gi, (m) => ({ sizeLabel: m[1].replace(/\s+/g, ""), sizeEu: null, sizeUs: null })],
  ];
  for (const [re, build] of patterns) {
    for (const m of text.matchAll(re)) {
      if (m.index === undefined) continue;
      candidates.push({ index: m.index, len: m[0].length, size: build(m) });
    }
  }
  let best: { dist: number; size: ExtractedSize } | null = null;
  for (const d of digits) {
    let from = 0;
    while (from < text.length) {
      const i = text.indexOf(d, from);
      if (i < 0) break;
      from = i + d.length;
      for (const c of candidates) {
        const dist = Math.min(Math.abs(c.index + c.len - i), Math.abs(c.index - (i + d.length)));
        if (dist > 24) continue;
        if (!best || dist < best.dist) best = { dist, size: c.size };
      }
    }
  }
  return best?.size ?? null;
}

function sizeFromBlob(text: string): ExtractedSize {
  // 1. Sock / EU ranges like 38-42, 42-46, 34-38
  const range = text.match(/\b((?:2[0-9]|3[0-9]|4[0-9])\s*[-–]\s*(?:2[0-9]|3[0-9]|4[0-9]))\b/);
  if (range) {
    const [a, b] = range[1].split(/\s*[-–]\s*/).map(Number);
    if (a < b && b - a <= 8) return { sizeLabel: `${a}-${b}`, sizeEu: null, sizeUs: null };
  }
  // 2. Explicit EU / US / UK / FR shoe size
  const euUs = text.match(/\b((?:EU|EUR|FR|US)\s*\d{1,2}(?:[.,]\d)?(?:\s*[123]\/[23])?[CYW]?)\b/i);
  if (euUs) return normalizeSizeToken(euUs[1]);
  // 3. Labeled size ("Size M", "Taille 42", "Größe XL", "Size: 10")
  const labeled = text.match(/\b(?:size|taille|gr[oö][ßs]e|pointure|rozmiar|taglia|talla|tamanho|maat|storlek|st[øo]rrelse|koko|velikost|ve[lľ]kos[tť]|m[ée]ret)\s*[,:#]?\s*(XXS|XS|S\/M|M\/L|L\/XL|S-M|M-L|L-XL|XXL|2XL|3XL|XL|S|M|L|ONE\s*SIZE|TAILLE\s*UNIQUE|\d{2}(?:[.,]\d)?(?:\s*-\s*\d{2})?)\b/i);
  if (labeled) {
    const val = labeled[1].trim();
    if (/^\d{2}(?:[.,]\d)?$/.test(val) && Number(val.replace(",", ".")) >= 30 && Number(val.replace(",", ".")) <= 52) {
      return normalizeSizeToken(`EU ${val}`);
    }
    return normalizeSizeToken(val.toUpperCase());
  }
  // 4. Unambiguous apparel / accessory tokens
  const apparel = text.match(/\b(ONE\s*SIZE|TAILLE\s*UNIQUE|S\/M|M\/L|L\/XL|S-M|M-L|L-XL|XXS|XS|XXL|2XL|3XL)\b/i);
  if (apparel) return normalizeSizeToken(apparel[1].toUpperCase());
  // 5. Laces / strap length ("120cm", "140 cm")
  const len = text.match(/\b((?:60|70|80|90|100|110|120|130|140|150|160|180|200)\s*cm)\b/i);
  if (len) return { sizeLabel: len[1].replace(/\s+/g, "").toLowerCase(), sizeEu: null, sizeUs: null };
  return { sizeLabel: null, sizeEu: null, sizeUs: null };
}

function extractStyleCode(blob: string): string | null {
  const nikeStyle = blob.match(/\b([A-Z]{1,2}\d{4,5})[-\s](\d{3})\b/i);
  if (nikeStyle) return `${nikeStyle[1]}-${nikeStyle[2]}`.toUpperCase();
  const labeled = blob.match(/\b(?:style(?:\s+number|\s+code)?|producer\s+code|mpn|art\.?-?nr\.?|model(?:\s+number)?|r[eé]f[eé]rence|sku)\s*[,:#.]\s*([A-Z0-9]{4,14}(?:-[A-Z0-9]{1,5})?)\b/i);
  if (labeled && /[A-Z]/i.test(labeled[1]) && /\d/.test(labeled[1])) return labeled[1].toUpperCase();
  // Code written just before its label: "HQ4540. Producer code." / "HQ4540 Style Number".
  const beforeLabel = blob.match(/\b([A-Z]{1,3}\d{3,5}[A-Z]?)\s*[.,:]?\s*(?:Producer\s+code|Style\s+(?:Number|Code)|Art\.?-?Nr\.?)\b/i);
  if (beforeLabel) return beforeLabel[1].toUpperCase();
  return null;
}

export type GtinSearchProduct = {
  name: string;
  brand: string | null;
  styleCode: string | null;
  sizeLabel: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  imageUrl: string | null;
};

/**
 * A page that literally contains this barcode (or a Google Shopping result for it).
 * Used when KickDB and Barcodes.gg miss — works for any article (shoes, socks, laces, beanies, games, cups…).
 */
export function productFromGtinSearch(gtin: string, results: SearchResult[]): GtinSearchProduct | null {
  const digits = gtinSearchVariants(gtin);
  const validResults = results.filter((r) => {
    try {
      if (SKIP_HOST.test(new URL(r.link).hostname)) return false;
    } catch {
      return false;
    }
    if (GENERIC_DIRECTORY_TITLE.test(r.title ?? "")) return false;
    return true;
  });
  const hits = validResults.filter((r) => {
    if (r.isShopping) return true;
    const text = `${r.title ?? ""} ${r.snippet ?? ""} ${decodeURIComponent(r.link)}`;
    return digits.some((d) => text.includes(d));
  });
  if (!hits.length) return null;

  const blob = hits.map((r) => `${r.title ?? ""} ${r.snippet ?? ""}`).join(" \n ");
  const brand = detectAnyBrand(blob);
  const styleCode = extractStyleCode(blob);

  // Extract a clean, descriptive name: prefer a brand-prefixed phrase in snippets/titles, else best cleaned title.
  let named: string | null = null;
  if (brand) {
    const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = blob.match(new RegExp(`(${escaped}\\s+[^|\\n.]{6,90})`, "i"));
    if (m) {
      const cleaned = cleanResultTitle(m[1], digits);
      if (cleaned.length >= 8) named = cleaned;
    }
  }
  // Prefer a title from a hit that literally mentions THIS barcode (avoids neighbour flavour / wrong SKU).
  const titles = hits
    .map((r) => {
      const text = `${r.title ?? ""} ${r.snippet ?? ""}`;
      const mentionsGtin = digits.some((d) => text.includes(d));
      return { title: cleanResultTitle(r.title ?? "", digits), mentionsGtin };
    })
    .filter((t) => t.title.length >= 4 && !digits.includes(t.title.replace(/\D/g, "")));
  const ranked = [...titles].sort((a, b) => {
    const brandBoost = (t: string) => (brand && t.toLowerCase().includes(brand.toLowerCase()) ? 2 : 0);
    const score = (row: { title: string; mentionsGtin: boolean }) =>
      (row.mentionsGtin ? 200 : 0) + brandBoost(row.title) * 100 + titleScriptScore(row.title) * 50 + Math.min(row.title.length, 80) / 80;
    return score(b) - score(a);
  });
  const bestTitle =
    ranked.find((t) => t.mentionsGtin && brand && t.title.toLowerCase().includes(brand.toLowerCase()) && titleScriptScore(t.title) >= 0.5)?.title ??
    ranked.find((t) => t.mentionsGtin && titleScriptScore(t.title) >= 0.5)?.title ??
    ranked.find((t) => brand && t.title.toLowerCase().includes(brand.toLowerCase()) && titleScriptScore(t.title) >= 0.6)?.title ??
    ranked.find((t) => titleScriptScore(t.title) >= 0.6)?.title ??
    ranked[0]?.title ??
    "";
  const name = named ?? bestTitle;
  if (name.length < 3 || digits.includes(name.replace(/\D/g, ""))) return null;

  const size = sizeBesideGtin(blob, digits) ?? sizeFromBlob(blob);
  // Prefer Google Shopping thumbnails (correct colourway). Organic only when there is no shopping hit —
  // typical for toys/accessories where Shopping returns nothing for the raw GTIN.
  const imageUrl =
    hits.find((r) => r.isShopping && r.thumbnail)?.thumbnail ??
    (!size.sizeEu && !size.sizeUs ? hits.find((r) => r.thumbnail)?.thumbnail ?? null : null);

  return {
    name,
    brand,
    styleCode,
    sizeLabel: size.sizeLabel,
    sizeEu: size.sizeEu,
    sizeUs: size.sizeUs,
    imageUrl,
  };
}

/** Keep only pages that literally mention this barcode (padded OR junk from Google otherwise pollutes the vote). */
function resultsMentioningGtin(results: SearchResult[], gtin: string): SearchResult[] {
  const digits = gtinSearchVariants(gtin);
  return results.filter((r) => {
    const text = `${r.title ?? ""} ${r.snippet ?? ""} ${decodeURIComponent(r.link)}`;
    return digits.some((d) => text.includes(d));
  });
}

export async function findBrandPageByGtin(
  gtin: string,
  search: SearchFn,
  options: { resolveOfficialPage?: boolean } = {}
): Promise<FindBrandPageResult> {
  const evidence: string[] = [];
  const variants = gtinSearchVariants(gtin).filter((v, idx) => idx === 0 || v.length <= 13);
  const primary = variants[0];
  if (!primary) return { ok: false, brand: null, styleCode: null, url: null, evidence: ["empty gtin"], error: "brand_not_found", results: [] };

  // ONE SerpAPI call on the scanned / 12-digit code. An `"upc" OR "0upc" OR "00upc"` query returns
  // unrelated catalogue noise and never falls through to the real Amazon/Adidas hit.
  let found = await search(`"${primary}"`);
  evidence.push(`search "${primary}": ${found.length} résultats`);
  if (found.length === 0) {
    found = await search(primary);
    evidence.push(`search unquoted ${primary}: ${found.length} résultats`);
  }
  const relevant = resultsMentioningGtin(found, gtin);
  if (relevant.length) found = relevant;
  else evidence.push("aucun résultat ne cite le GTIN tel quel");

  const brand = detectBrand(found);
  if (!brand) return { ok: false, brand: null, styleCode: null, url: null, evidence, error: "brand_not_found", results: found };
  const styleCode = voteStyleCode(found, brand);
  if (!styleCode) return { ok: false, brand: brand.key, styleCode: null, url: null, evidence, error: "style_code_not_found", results: found };
  evidence.push(`brand=${brand.key} styleCode=${styleCode}`);

  if (brand.directUrl) {
    evidence.push("official page via direct style URL (0 search call)");
    return { ok: true, brand: brand.key, styleCode, url: brand.directUrl(styleCode), evidence, results: found };
  }

  if (options.resolveOfficialPage === false) {
    return { ok: true, brand: brand.key, styleCode, url: null, evidence, results: found };
  }

  const official = await search(`${brand.siteQuery} ${styleCode}`);
  const url = pickOfficialPage(official, brand, styleCode);
  if (!url) return { ok: false, brand: brand.key, styleCode, url: null, evidence, error: "official_page_not_found", results: found };
  return { ok: true, brand: brand.key, styleCode, url, evidence, results: found };
}

/** SerpAPI Google web + shopping search. Global scope finds far more UPC/EAN product pages than CH-only. */
export function serpApiSearch(apiKey: string): SearchFn {
  return async (q) => {
    const url =
      `https://serpapi.com/search.json?engine=google&q=${encodeURIComponent(q)}` +
      `&num=10&api_key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
    if (!res.ok) throw new Error(`SerpAPI HTTP ${res.status}`);
    const data = (await res.json()) as {
      organic_results?: Array<{ link: string; title?: string; snippet?: string; thumbnail?: string }>;
      shopping_results?: Array<{ link?: string; product_link?: string; title?: string; source?: string; thumbnail?: string }>;
      error?: string;
    };
    if (data.error && !data.organic_results && !data.shopping_results) {
      if (/hasn't returned any results/i.test(data.error)) return [];
      throw new Error(`SerpAPI: ${data.error}`);
    }
    const shopping: SearchResult[] = (data.shopping_results ?? [])
      .filter((s) => (s.link || s.product_link) && s.title)
      .map((s) => ({
        link: (s.link ?? s.product_link) as string,
        title: s.title,
        snippet: s.source,
        thumbnail: s.thumbnail,
        isShopping: true,
      }));
    const organic: SearchResult[] = (data.organic_results ?? []).map((r) => ({
      link: r.link,
      title: r.title,
      snippet: r.snippet,
      thumbnail: r.thumbnail,
    }));
    return [...shopping, ...organic];
  };
}
