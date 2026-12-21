/**
 * Price observations: every price seen for an article (Google Shopping, a shop page, a price noted in a physical
 * store, a partner CSV line), in one shape. Pure: no database, no network; safe to import from a page.
 */

/** `goat`: the lowest GOAT ask of one size, in USD (lib/orderbook/elsewhereFill.ts); price null when none. */
export const SOURCE_KINDS = ["google_shopping", "shop_page", "store_manual", "supplier_csv", "goat"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  google_shopping: "Google Shopping",
  shop_page: "Boutique en ligne",
  store_manual: "Magasin",
  supplier_csv: "Fournisseur",
  goat: "GOAT",
};

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** One observation ready to be written (the database adds id and createdAt). */
export type ObservationRow = {
  gtin: string | null;
  sku: string | null;
  size: string | null;
  title: string | null;
  sourceKind: SourceKind;
  sourceName: string;
  url: string | null;
  price: number | null;
  currency: string | null;
  inStock: boolean | null;
  observedAt: Date;
  observedBy: string | null;
  notes: string | null;
  details: JsonValue | null;
};

/** What the screens receive. */
export type PriceObservationView = {
  id: string;
  gtin: string | null;
  sku: string | null;
  size: string | null;
  title: string | null;
  sourceKind: SourceKind;
  sourceName: string;
  url: string | null;
  price: number | null;
  currency: string | null;
  inStock: boolean | null;
  observedAt: string;
  observedBy: string | null;
  notes: string | null;
  /** Our own shop (seen by "Où acheter"). */
  isSelf: boolean;
};

// ───────────────────────────── Barcodes ─────────────────────────────

/**
 * One form per article, whatever the scanner or the shop wrote: digits only, EAN-13 for anything up to 13 digits
 * (a UPC-12 gains its leading 0, a GTIN-14 starting with 0 loses it), GTIN-14 kept only for a packaging code.
 * Null when it is not 8, 12, 13 or 14 digits. The check digit is not verified here (see isValidGtin).
 */
export function normalizeGtin(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  // Spaces and dashes are how people group a barcode; any other character means it is not one ("DD1391-100").
  if (!text || /[^0-9\s-]/.test(text)) return null;
  const digits = text.replace(/\D/g, "");
  if (![8, 12, 13, 14].includes(digits.length)) return null;
  const stripped = digits.replace(/^0+/, "");
  if (!stripped) return null;
  return stripped.length > 13 ? stripped : stripped.padStart(13, "0");
}

/** GS1 check digit (mod 10, weights 3-1 from the right). Leading zeros change nothing, so any form works. */
export function isValidGtin(code: string | null | undefined): boolean {
  const s = String(code ?? "");
  if (!/^\d{8,14}$/.test(s)) return false;
  const digits = s.split("").map(Number);
  const check = digits.pop() as number;
  let sum = 0;
  for (let i = digits.length - 1, w = 3; i >= 0; i -= 1, w = w === 3 ? 1 : 3) sum += digits[i] * w;
  return (10 - (sum % 10)) % 10 === check;
}

// ───────────────────────────── Prices ─────────────────────────────

const MAX_PRICE = 100_000;
const CURRENCY_WORD = /^(?:chf|sfr\.?|fr\.?|eur|€|usd|\$|gbp|£)\s*|\s*(?:chf|sfr\.?|fr\.?|eur|€|usd|\$|gbp|£)$/gi;

/**
 * A price as people and shops write it: 129.90, 129,90, CHF 129.–, 129.-, 1'299.90, 1’299,90, 1 299,90,
 * 1.299,90, 1,299.90. Rounded to the centime. Null when unreadable, zero, negative or absurd (> 100 000).
 */
export function normalizePrice(raw: unknown): number | null {
  let n: number;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string") {
    let s = raw.trim().replace(CURRENCY_WORD, "").trim();
    s = s.replace(/[.,]\s*[-–—]+$/, ""); // "129.–" = 129.00
    s = s.replace(/[\s'’`]/g, ""); // thousands written with a space or an apostrophe
    s = s.replace(/[.,]$/, "");
    if (!/^\d+(?:[.,]\d+)*$/.test(s)) return null;
    const groups = s.split(/[.,]/);
    if (groups.length === 1) n = Number(s);
    else {
      const last = groups[groups.length - 1];
      const head = groups.slice(0, -1);
      // Every group after the first must be a group of three: "1.29.90" is no price.
      if (head.slice(1).some((g) => g.length !== 3)) return null;
      if (last.length === 3) n = Number(groups.join("")); // "1.299", "1,299": thousands
      else if (last.length <= 2) n = Number(`${head.join("")}.${last}`);
      else return null;
    }
  } else return null;
  if (!Number.isFinite(n) || n <= 0 || n > MAX_PRICE) return null;
  return Math.round(n * 100) / 100;
}

const CURRENCY_ALIASES: Record<string, string> = {
  chf: "CHF",
  fr: "CHF",
  "fr.": "CHF",
  sfr: "CHF",
  "sfr.": "CHF",
  "€": "EUR",
  eur: "EUR",
  euro: "EUR",
  euros: "EUR",
  $: "USD",
  usd: "USD",
  "£": "GBP",
  gbp: "GBP",
};

/** ISO currency code (CHF, EUR…), or null when absent or unknown. */
export function normalizeCurrency(raw: unknown): string | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  return CURRENCY_ALIASES[s] ?? (/^[a-z]{3}$/.test(s) ? s.toUpperCase() : null);
}

/** A Prisma Decimal, a number or a numeric string, as a number. */
export function decimalToNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(String(value));
  return Number.isFinite(n) ? n : null;
}

// ───────────────────────────── Text ─────────────────────────────

/** Trimmed, one space between words, no control characters, at most `max` characters; null when empty. */
export function normalizeText(raw: unknown, max: number): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s.slice(0, max).trim() : null;
}

/** A size as written, with a decimal point: "42,5" → "42.5". */
export function normalizeSize(raw: unknown): string | null {
  const s = normalizeText(raw, 30);
  return s ? s.replace(/(\d),(\d)/g, "$1.$2") : null;
}

/** An http(s) link, or null. */
export function normalizeUrl(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 2048) return null;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export function normalizeSourceKind(raw: unknown): SourceKind | null {
  const s = String(raw ?? "").trim().toLowerCase();
  return (SOURCE_KINDS as readonly string[]).includes(s) ? (s as SourceKind) : null;
}

function normalizeBool(raw: unknown): boolean | null {
  if (raw === true || raw === "true" || raw === 1 || raw === "1") return true;
  if (raw === false || raw === "false" || raw === 0 || raw === "0") return false;
  return null;
}

// ───────────────────────────── Input from a person ─────────────────────────────

const given = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== "";

/**
 * One observation typed by a person (or sent by an import), checked: a barcode that reads (check digit included)
 * or a reference, a price, a shop or store name. The source defaults to a store price.
 */
export function parseObservationInput(
  body: Record<string, unknown>,
  opts: { now: Date; defaultKind?: SourceKind }
): { ok: true; value: ObservationRow } | { ok: false; error: string } {
  const sourceKind = given(body.sourceKind) ? normalizeSourceKind(body.sourceKind) : (opts.defaultKind ?? "store_manual");
  if (!sourceKind) return { ok: false, error: "Type de source inconnu." };

  let gtin: string | null = null;
  if (given(body.gtin)) {
    gtin = normalizeGtin(body.gtin);
    if (!gtin) return { ok: false, error: "Code-barres illisible : 8, 12, 13 ou 14 chiffres." };
    if (!isValidGtin(gtin)) return { ok: false, error: "Code-barres faux : un chiffre est mal lu ou mal tapé (le dernier chiffre ne correspond pas)." };
  }
  const sku = normalizeText(body.sku, 64);
  if (!gtin && !sku) return { ok: false, error: "Code-barres ou référence manquant." };

  const price = normalizePrice(body.price);
  if (price === null) return { ok: false, error: "Prix manquant ou illisible." };

  const sourceName = normalizeText(body.sourceName, 120);
  if (!sourceName) return { ok: false, error: sourceKind === "store_manual" ? "Nom du magasin manquant." : "Nom de la source manquant." };

  let currency = "CHF";
  if (given(body.currency)) {
    const c = normalizeCurrency(body.currency);
    if (!c) return { ok: false, error: "Devise inconnue." };
    currency = c;
  }

  let observedAt = opts.now;
  if (given(body.observedAt)) {
    const d = new Date(String(body.observedAt));
    if (Number.isNaN(d.getTime())) return { ok: false, error: "Date du relevé illisible." };
    if (d.getTime() > opts.now.getTime() + 5 * 60_000) return { ok: false, error: "Date du relevé dans le futur." };
    if (opts.now.getTime() - d.getTime() > 366 * 86_400_000) return { ok: false, error: "Date du relevé de plus d'un an." };
    observedAt = d;
  }

  let url: string | null = null;
  if (given(body.url)) {
    url = normalizeUrl(body.url);
    if (!url) return { ok: false, error: "Lien illisible (http ou https)." };
  }

  return {
    ok: true,
    value: {
      gtin,
      sku,
      size: normalizeSize(body.size),
      title: normalizeText(body.title, 200),
      sourceKind,
      sourceName,
      url,
      price,
      currency,
      inStock: normalizeBool(body.inStock),
      observedAt,
      observedBy: normalizeText(body.observedBy, 80),
      notes: normalizeText(body.notes, 500),
      details: null,
    },
  };
}

// ───────────────────────────── Reading back ─────────────────────────────

type StoredLike = {
  id: string;
  gtin: string | null;
  sku: string | null;
  size: string | null;
  title: string | null;
  sourceKind: string;
  sourceName: string;
  url: string | null;
  price: unknown;
  currency: string | null;
  inStock: boolean | null;
  observedAt: Date;
  observedBy: string | null;
  notes: string | null;
  details: unknown;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function toView(r: StoredLike): PriceObservationView {
  return {
    id: r.id,
    gtin: r.gtin,
    sku: r.sku,
    size: r.size,
    title: r.title,
    sourceKind: normalizeSourceKind(r.sourceKind) ?? "store_manual",
    sourceName: r.sourceName,
    url: r.url,
    price: decimalToNumber(r.price),
    currency: r.currency,
    inStock: r.inStock,
    observedAt: r.observedAt.toISOString(),
    observedBy: r.observedBy,
    notes: r.notes,
    isSelf: isObj(r.details) && r.details.isSelf === true,
  };
}

const time = (v: Date | string) => (typeof v === "string" ? Date.parse(v) : v.getTime());

/**
 * The price history of one article as a person wants to read it: the latest priced sighting of each source
 * (one line per shop, store or supplier, whatever the number of times it was seen), cheapest first. When one
 * search saw the same source twice (two Google Shopping listings of one seller), its cheaper price is kept,
 * whatever order the database returned them in.
 */
export function latestPerSource<T extends { sourceKind: string; sourceName: string; observedAt: Date | string; price: number | null }>(rows: T[], limit = 30): T[] {
  const latest = new Map<string, T>();
  for (const r of rows) {
    if (r.price === null || !Number.isFinite(r.price)) continue;
    const key = `${r.sourceKind}|${r.sourceName.trim().toLowerCase()}`;
    const prev = latest.get(key);
    const at = time(r.observedAt);
    const prevAt = prev ? time(prev.observedAt) : Number.NaN;
    if (!prev || at > prevAt || (at === prevAt && r.price < (prev.price as number))) latest.set(key, r);
  }
  return [...latest.values()].sort((a, b) => (a.price as number) - (b.price as number) || time(b.observedAt) - time(a.observedAt)).slice(0, limit);
}
