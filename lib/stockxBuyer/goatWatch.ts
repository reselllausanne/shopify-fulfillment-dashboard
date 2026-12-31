/**
 * GOAT price watch. ALERT ONLY: the buyer never buys on GOAT. When GOAT is clearly
 * cheaper than StockX for a pending pair, ping the human so they can buy it by hand.
 * Source: pckt cached GOAT catalog (`/v1/catalog/goat/search` + `/product`, 0.4 credit
 * each, USD, US sizes, `lowest_ask`). The legacy KicksDB v3 `/goat/products` call is kept
 * only when STX_DATA_SOURCE is not `pckt`.
 */
import { spacedReference } from "@/lib/orderbook/articleReference";
import {
  KICKDB_API_BASE_URL,
  KICKDB_API_KEY,
  KICKDB_API_KEY_HEADER,
  KICKDB_API_KEY_PREFIX,
} from "@/galaxus/config";
import { convertEuToUs } from "@/lib/stockxAutoCheckout/sizeUsFallback";
import { pcktClient } from "@/pckt/client";
import { stxDataSource } from "@/pckt/config";

export type GoatVariant = {
  size?: string | number | null;
  lowest_ask?: number | null;
  instant_lowest_ask?: number | null;
  currency?: string | null;
  available?: boolean | null;
};

export type GoatProduct = {
  id?: number | string;
  sku?: string | null;
  slug?: string | null;
  /** The product's page on goat.com (pckt gives it inside an affiliate link). */
  url?: string | null;
  name?: string | null;
  /** men, women, youth…, when the source says it. */
  gender?: string | null;
  variants?: GoatVariant[] | null;
};

/**
 * GOAT all-in to Switzerland (Théo, 2026-12-21): (lowest ask + 50 USD shipping) in CHF, plus 8.1 % Swiss VAT,
 * plus an average import fee (customs clearance), flat. An estimate: the real fees vary per parcel.
 */
export type GoatCostModel = {
  /** USD→CHF. Env GOAT_USD_CHF, else the rate of the day (goatCostModel), else 0.87 (0.8648 on 2026-12-24). */
  usdChf: number;
  /** Flat GOAT shipping to CH in USD. Env GOAT_SHIP_USD, default 50. */
  shipUsd: number;
  /** Swiss import VAT on goods + shipping. Env GOAT_IMPORT_VAT, default 0.081. */
  vat: number;
  /** Average import fee per parcel in CHF, flat. Env GOAT_IMPORT_FEE_CHF, default 20. */
  importFeeChf: number;
  /** Alert only if GOAT all-in is at least this much below StockX all-in. */
  minSavingChf: number;
  minSavingPct: number;
};

export function goatCostModelFromEnv(env: NodeJS.ProcessEnv = process.env): GoatCostModel {
  const n = (v: string | undefined, d: number) => {
    const x = Number(v);
    return Number.isFinite(x) && x >= 0 ? x : d;
  };
  return {
    usdChf: n(env.GOAT_USD_CHF, 0.87),
    shipUsd: n(env.GOAT_SHIP_USD, 50),
    vat: n(env.GOAT_IMPORT_VAT, 0.081),
    importFeeChf: n(env.GOAT_IMPORT_FEE_CHF, 20),
    minSavingChf: n(env.GOAT_MIN_SAVING_CHF, 30),
    minSavingPct: n(env.GOAT_MIN_SAVING_PCT, 0.12),
  };
}

const RATE_URL = "https://api.frankfurter.dev/v1/latest?base=USD&symbols=CHF";
const RATE_TTL_MS = 12 * 3600_000;
let rate: { at: number; usdChf: number } | null = null;

/** The cost model with the dollar of the day (European Central Bank). GOAT_USD_CHF set: that one. Never throws. */
export async function goatCostModel(env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), fetchImpl: typeof fetch = fetch): Promise<GoatCostModel> {
  const model = goatCostModelFromEnv(env);
  if (Number(env.GOAT_USD_CHF) > 0) return model;
  if (!rate || now - rate.at > RATE_TTL_MS) {
    try {
      const res = await fetchImpl(RATE_URL, { signal: AbortSignal.timeout(4000) });
      const chf = Number(((await res.json()) as { rates?: { CHF?: number } })?.rates?.CHF);
      // Outside this range it is not a rate but an error of the source.
      if (res.ok && chf > 0.6 && chf < 1.3) rate = { at: now, usdChf: chf };
    } catch {
      // keep the last rate, else the default
    }
  }
  return rate ? { ...model, usdChf: rate.usdChf } : model;
}

/** Pure: GOAT estimated all-in in CHF for one lowest ask (USD). */
export function goatAllInChf(askUsd: number, m: GoatCostModel): number {
  return Math.round(((askUsd + m.shipUsd) * m.usdChf * (1 + m.vat) + m.importFeeChf) * 100) / 100;
}

/** Pure: normalise "DZ5485-612" / "DZ5485 612" for sku compare. */
export function normSku(s: string | null | undefined): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Pure: size "10.5", "10.5W", "3Y", "M" → comparable token. */
export function normGoatSize(s: string | number | null | undefined): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/^us\s*/, "")
    .replace(/\s+/g, "")
    .replace(/[wy]$/, "");
}

/** Pure: pick the available variant for a US size. */
export function pickGoatVariant(p: GoatProduct, sizeUs: string): GoatVariant | null {
  const want = normGoatSize(sizeUs);
  if (!want) return null;
  const hit = (p.variants ?? []).find(
    (v) => normGoatSize(v.size) === want && v.available !== false && Number(v.lowest_ask) > 0
  );
  return hit ?? null;
}

/** Pure: pick the product row whose sku equals the style id (search returns fuzzy rows). */
export function pickGoatProduct(rows: GoatProduct[], sku: string): GoatProduct | null {
  const want = normSku(sku);
  if (!want) return null;
  return rows.find((r) => normSku(r.sku) === want) ?? rows.find((r) => want.startsWith(normSku(r.sku)) && normSku(r.sku).length >= 6) ?? null;
}

export type GoatVerdict =
  | { kind: "goat_cheaper"; goatChf: number; stockxChf: number; savingChf: number; savingPct: number; askUsd: number }
  | { kind: "stockx_ok"; goatChf: number; stockxChf: number }
  | { kind: "no_goat"; reason: string };

/** Pure: decide whether to alert. */
export function compareGoat(input: {
  stockxAllInChf: number | null;
  askUsd: number | null;
  model: GoatCostModel;
}): GoatVerdict {
  if (input.askUsd == null || !(input.askUsd > 0)) return { kind: "no_goat", reason: "no_ask" };
  const goatChf = goatAllInChf(input.askUsd, input.model);
  if (input.stockxAllInChf == null || !(input.stockxAllInChf > 0)) {
    return { kind: "no_goat", reason: "no_stockx_reference" };
  }
  const saving = Math.round((input.stockxAllInChf - goatChf) * 100) / 100;
  const pct = saving / input.stockxAllInChf;
  if (saving >= input.model.minSavingChf && pct >= input.model.minSavingPct) {
    return {
      kind: "goat_cheaper",
      goatChf,
      stockxChf: input.stockxAllInChf,
      savingChf: saving,
      savingPct: Math.round(pct * 1000) / 1000,
      askUsd: input.askUsd,
    };
  }
  return { kind: "stockx_ok", goatChf, stockxChf: input.stockxAllInChf };
}

/** GOAT market the cached catalog is read in (prices in USD, US sizes). */
const GOAT_MARKET = (process.env.GOAT_CATALOG_MARKET ?? "US").toUpperCase();

type PcktGoatSearchRow = { id?: number | string; sku?: string | null; slug?: string | null; title?: string | null; lowest_ask?: number | null; link?: string | null };

/** Pure: the goat.com page behind pckt's link (an affiliate redirect carrying it in `u`), or null. */
export function goatLinkTarget(link: string | null | undefined): string | null {
  const isGoat = (u: URL) => /(^|\.)goat\.com$/i.test(u.hostname) && u.protocol === "https:";
  try {
    const u = new URL(String(link ?? ""));
    if (isGoat(u)) return u.toString();
    const inner = new URL(u.searchParams.get("u") ?? "");
    return isGoat(inner) ? inner.toString() : null;
  } catch {
    return null;
  }
}
type PcktGoatProduct = {
  goat_id?: number | string;
  sku?: string | null;
  slug?: string | null;
  title?: string | null;
  gender?: string | null;
  variants?: Array<{ size?: string | number | null; lowest_ask?: number | null; instant_lowest_ask?: number | null; available?: boolean | null; market?: string | null }> | null;
};

/**
 * pckt cached GOAT catalog: search by style id, then read the matching product's sizes.
 * Search rows carry no variants, so only the sku-matched product costs a second call.
 */
export async function fetchGoatProductsViaPckt(sku: string): Promise<GoatProduct[]> {
  const client = pcktClient();
  const rows = await client.get<PcktGoatSearchRow[] | { items?: PcktGoatSearchRow[] }>("/v1/catalog/goat/search", {
    query: spacedReference(sku),
    market: GOAT_MARKET,
  });
  const list: PcktGoatSearchRow[] = Array.isArray(rows) ? rows : Array.isArray(rows?.items) ? rows.items : [];
  const shaped: GoatProduct[] = list.map((r) => ({ id: r.id, sku: r.sku ?? null, slug: r.slug ?? null, url: goatLinkTarget(r.link), name: r.title ?? null, variants: null }));
  const hit = pickGoatProduct(shaped, sku);
  if (!hit || (hit.id == null && !hit.slug)) return shaped;
  const p = await client.get<PcktGoatProduct>("/v1/catalog/goat/product", { id: String(hit.id ?? hit.slug), market: GOAT_MARKET });
  const variants: GoatVariant[] = (p?.variants ?? []).map((v) => ({
    size: v.size ?? null,
    lowest_ask: v.lowest_ask ?? null,
    instant_lowest_ask: v.instant_lowest_ask ?? null,
    currency: "USD",
    available: v.available ?? null,
  }));
  return [{ id: p?.goat_id ?? hit.id, sku: p?.sku ?? hit.sku, slug: p?.slug ?? hit.slug, url: hit.url ?? null, name: p?.title ?? hit.name, gender: p?.gender ?? null, variants }];
}

type LiveAsk = { sizeOption?: { presentation?: string | null } | null; shoeCondition?: string | null; boxCondition?: string | null; lowestPriceCents?: { amountUsdCents?: number | null } | null };

/** Pure: lowest ask in USD per US size, for a new pair in a good box only. */
export function newPairAsks(rows: LiveAsk[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.shoeCondition !== "new_no_defects" || r.boxCondition !== "good_condition") continue;
    const usd = Number(r.lowestPriceCents?.amountUsdCents ?? 0) / 100;
    const size = normGoatSize(r.sizeOption?.presentation);
    if (!size || !(usd > 0)) continue;
    out.set(size, Math.min(out.get(size) ?? Infinity, usd));
  }
  return out;
}

/**
 * GOAT itself, now, for a delivery to Switzerland (1 credit). The cached catalog is hours old and in American prices,
 * duties included: 19 % too high in the middle on 385 sizes, and a sold pair still on sale (measured 2026-12-26). The
 * Swiss price is without VAT and duty: goatAllInChf adds them.
 */
export async function fetchGoatLiveAsks(productId: number | string): Promise<Map<string, number>> {
  const res = await pcktClient().get<LiveAsk[] | { data?: LiveAsk[] }>("/v1/goat/price", { id: String(productId), country_code: "CH", currency_code: "USD" });
  return newPairAsks(Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : []);
}

export async function fetchGoatProducts(
  sku: string,
  fetchImpl: typeof fetch = fetch
): Promise<GoatProduct[]> {
  if (stxDataSource() === "pckt" && fetchImpl === fetch) return fetchGoatProductsViaPckt(sku);
  if (!KICKDB_API_KEY) throw new Error("Missing KICKDB_API_KEY");
  const url = new URL(`${KICKDB_API_BASE_URL.replace(/\/$/, "")}/goat/products`);
  url.searchParams.set("query", spacedReference(sku));
  url.searchParams.set("limit", "5");
  url.searchParams.set("display[variants]", "true");
  const res = await fetchImpl(url.toString(), {
    headers: { [KICKDB_API_KEY_HEADER]: `${KICKDB_API_KEY_PREFIX}${KICKDB_API_KEY}` },
  });
  if (!res.ok) throw new Error(`KickDB goat ${res.status}`);
  const json = (await res.json()) as { data?: GoatProduct[] };
  return Array.isArray(json.data) ? json.data : [];
}

/** Pure: the style id of a sku that may end with its size ("DZ5485-612-44" → "DZ5485-612"). */
export function goatStyleId(sku: string | null | undefined): string {
  return String(sku ?? "")
    .trim()
    .replace(/-(\d{2}(?:\.\d)?|OS)$/i, "");
}

/** Pure: the GOAT page of a product (its slug), else a GOAT search of the style id. */
export function goatUrl(slug: string | null | undefined, styleId: string): string {
  const s = String(slug ?? "").trim();
  return s ? `https://www.goat.com/sneakers/${encodeURIComponent(s)}` : `https://www.goat.com/search?query=${encodeURIComponent(styleId)}`;
}

/** The lowest GOAT ask (USD) of one pair, or why there is none. `failed`: the lookup itself did not work. */
export type GoatAsk =
  | { kind: "ask"; askUsd: number; styleId: string; sizeUs: string; product: string | null; slug: string | null; url: string }
  | { kind: "none"; reason: "no_sku" | "no_us_size" | "no_product" | "no_ask"; styleId?: string; sizeUs?: string; product?: string | null; slug?: string | null; url?: string }
  | { kind: "failed"; reason: string };

/** Pure: the ask of one size in a product already read. */
export function goatAskIn(product: GoatProduct, input: { styleId: string; sizeEU: string; title?: string | null; slug?: string | null }): GoatAsk {
  const { styleId } = input;
  const sizeUs = convertEuToUs(input.sizeEU, { title: input.title, slug: input.slug });
  if (!sizeUs) return { kind: "none", reason: "no_us_size", styleId };
  // GOAT names a women's style "Wmns" where our title may not: its US size is then on the women's chart.
  const women = /\b(wmns|women'?s?)\b/i;
  const sizeUsHere = women.test(product.name ?? "") && !women.test(`${input.title ?? ""} ${input.slug ?? ""}`) ? (convertEuToUs(input.sizeEU, { title: input.title, slug: input.slug, genderHint: "women" }) ?? sizeUs) : sizeUs;
  const variant = pickGoatVariant(product, sizeUsHere);
  const found = { styleId, sizeUs: sizeUsHere, product: product.name ?? null, slug: product.slug ?? null, url: product.url ?? goatUrl(product.slug, styleId) };
  return variant ? { kind: "ask", askUsd: Number(variant.lowest_ask), ...found } : { kind: "none", reason: "no_ask", ...found };
}

/** One pair on GOAT: product by style id, variant by US size. Never throws, never cached (the callers cache). */
export async function lookupGoatAsk(input: {
  sku: string | null | undefined;
  sizeEU: string;
  title?: string | null;
  slug?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<GoatAsk> {
  const styleId = goatStyleId(input.sku);
  if (!styleId) return { kind: "none", reason: "no_sku" };
  try {
    const sizeUs = convertEuToUs(input.sizeEU, { title: input.title, slug: input.slug });
    if (!sizeUs) return { kind: "none", reason: "no_us_size", styleId };
    const product = pickGoatProduct(await fetchGoatProducts(styleId, input.fetchImpl), styleId);
    if (!product) return { kind: "none", reason: "no_product", styleId, sizeUs };
    const a = goatAskIn(product, { styleId, sizeEU: input.sizeEU, title: input.title, slug: input.slug });
    // The catalogue is American and up to a day old: GOAT itself has the last word for Switzerland (1 credit).
    if (a.kind !== "ask" || product.id == null || input.fetchImpl) return a;
    const live = await fetchGoatLiveAsks(product.id).catch(() => new Map<string, number>());
    if (!live.size) return a;
    const usd = live.get(normGoatSize(a.sizeUs));
    return usd ? { ...a, askUsd: usd } : { kind: "none", reason: "no_ask", styleId: a.styleId, sizeUs: a.sizeUs, product: a.product, slug: a.slug, url: a.url };
  } catch (e) {
    return { kind: "failed", reason: String((e as Error)?.message || e).slice(0, 80) };
  }
}

/** What the buyer does with a pair GOAT sells for less. */
export type GoatPlan = "none" | "pause" | "by_hand";
/** How long a pair waits for a person to buy it on GOAT before StockX is accepted after all. */
export const GOAT_BY_HAND_MS = 48 * 3_600_000;

/**
 * Pure. Since 2026-12-28 we also sell at GOAT prices (pckt/goatLane.ts): such a sale leaves nothing, or a loss, when the
 * pair is bought on StockX. `by_hand`: the size is on sale at a GOAT price (`soldAtGoat`), GOAT is at least 12 % and
 * 15 CHF cheaper and StockX would leave under 5 % of the sale: no StockX buy, a person buys it on GOAT (48 h).
 * Otherwise the old rule: `pause` (alert, 30 minutes) when GOAT is clearly cheaper, then StockX.
 * `mayWait` false (express, a cancelled pair bought again, an order already old): never `by_hand`.
 */
export function goatPlan(input: { verdict: GoatVerdict; stockxChf: number | null; stockxMarginPct: number | null; soldAtGoat: boolean; mayWait: boolean; firstSeenAt: number | null; now: number }): GoatPlan {
  const goat = input.verdict.kind === "no_goat" ? null : input.verdict.goatChf;
  const stockx = input.stockxChf;
  if (goat != null && stockx != null && input.soldAtGoat && input.mayWait && input.stockxMarginPct != null && input.stockxMarginPct < 5) {
    const saving = stockx - goat;
    if (saving >= 15 && saving / stockx >= 0.12 && (input.firstSeenAt == null || input.now - input.firstSeenAt < GOAT_BY_HAND_MS)) return "by_hand";
  }
  return input.verdict.kind === "goat_cheaper" && input.firstSeenAt == null ? "pause" : "none";
}

const cache = new Map<string, { at: number; v: GoatVerdict }>();
const CACHE_MS = 6 * 3600_000;

/**
 * Check one pair. Never throws: a failed GOAT lookup must not block a StockX buy.
 * `stockxAllInChf` comes from our own StockX precheck (SupplierVariant lane price).
 */
export async function checkGoat(input: {
  sku: string | null | undefined;
  sizeEU: string;
  title?: string | null;
  slug?: string | null;
  stockxAllInChf: number | null;
  model?: GoatCostModel;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<GoatVerdict & { product?: string; sizeUs?: string; url?: string }> {
  const sku = String(input.sku ?? "").trim();
  if (!sku) return { kind: "no_goat", reason: "no_sku" };
  const now = input.now ?? Date.now();
  const ck = `${normSku(sku)}|${input.sizeEU}`;
  const hit = cache.get(ck);
  if (hit && now - hit.at < CACHE_MS) return hit.v;
  const a = await lookupGoatAsk({ sku, sizeEU: input.sizeEU, title: input.title, slug: input.slug, fetchImpl: input.fetchImpl });
  if (a.kind === "failed") return { kind: "no_goat", reason: `lookup_failed:${a.reason}` };
  // No size, no product: not cached (as before). No ask at this size: cached like any answer.
  if (a.kind === "none" && a.reason !== "no_ask") return { kind: "no_goat", reason: a.reason };
  const v = compareGoat({
    stockxAllInChf: input.stockxAllInChf,
    askUsd: a.kind === "ask" ? a.askUsd : null,
    model: input.model ?? (await goatCostModel()),
  });
  const out = { ...v, product: a.product ?? undefined, sizeUs: a.sizeUs, url: a.url };
  cache.set(ck, { at: now, v: out });
  return out;
}

/** Pure: alert text for Slack / mail. */
export function goatAlertText(input: {
  orderRef: string;
  title: string;
  sizeEU: string;
  verdict: Extract<GoatVerdict, { kind: "goat_cheaper" }>;
  sizeUs?: string;
  slug?: string | null;
  holdMinutes?: number;
}): string {
  const v = input.verdict;
  const holdMinutes = input.holdMinutes ?? 30;
  return (
    `GOAT moins cher: ${input.orderRef} ${input.title} EU ${input.sizeEU}${input.sizeUs ? ` (US ${input.sizeUs})` : ""}\n` +
    `StockX ~${v.stockxChf} CHF vs GOAT ~${v.goatChf} CHF (ask ${v.askUsd} USD + port + TVA + import). ` +
    `Gain ~${v.savingChf} CHF (${Math.round(v.savingPct * 100)}%).\n` +
    `Achat StockX en pause ${holdMinutes} min. GOAT a la main: buyer_hold (bloque pour de bon). ` +
    `Sinon StockX reprend tout seul.`
  );
}
