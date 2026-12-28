/**
 * GOAT as one more "standard" offer on a StockX size (Théo, 2026-12-28: « le même système que StockX »).
 *
 * The stored StockX payload keeps one price row per lane. When GOAT is at least 12 % cheaper, all costs in, than every
 * StockX lane we can buy, or when StockX has nobody selling the size, the `standard` row carries the GOAT offer
 * instead, marked `source: "goat"`. Its `price` is written as the StockX ask that would cost us the same, so every
 * reader of the row (Galaxus, Shopify, Decathlon, the Python page creator) prices it with no change of its own.
 * The StockX row it replaces is kept inside (`stockx`), so taking GOAT away gives the exact StockX row back.
 *
 * Pure: no database, no network. Reading and storing the asks: pckt/goatPrices.ts.
 */
import { pickPersistedKickdbSizes } from "@/galaxus/kickdb/extract";
import { STX_CH_LIST_MULTIPLIER_BEFORE_SHIPPING, estimatedStockxBuyChfFromList } from "@/galaxus/stx/chfStockxBuyPrice";
import { isLegoStxProduct } from "@/galaxus/stx/legoProduct";
import { resolveStxShippingCHF } from "@/galaxus/stx/legoShipping";
import { isStxBuyableLaneType } from "@/galaxus/stx/offerSelection";
import { goatAllInChf, type GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { brandInOtherSizes } from "./goatLink";

export type SizeScale = "men" | "women" | "kids" | "plain" | "alpha" | "waist";
export type GoatSize = { size: string; scale: SizeScale };

const ALPHA: Record<string, string> = { "2xl": "xxl", "3xl": "xxxl", "2xs": "xxs", "3xs": "xxxs" };

/** "US M 9.5", "US W 8", "4Y", "10.5C", "US XL" → the size as GOAT writes it, and whose chart it is. Null: not readable. */
export function goatSizeOf(raw: string | null | undefined): GoatSize | null {
  const t = String(raw ?? "").trim().toLowerCase().replace(/^us\s*/, "").replace(/\s+/g, " ");
  const adult = /^([mw])\s+(\d{1,2}(?:\.5)?)$/.exec(t);
  if (adult) return { size: adult[2]!, scale: adult[1] === "w" ? "women" : "men" };
  const num = /^(\d{1,2}(?:\.5)?)([wyck])?$/.exec(t);
  // Trousers ("32") carry no letter either; no shoe in US sizes goes that high.
  if (num) return { size: num[1]!, scale: num[2] === "w" ? "women" : num[2] ? "kids" : Number(num[1]) >= 24 ? "waist" : "plain" };
  if (/^(x{0,3}s|m|l|x{1,3}l|[2-6]xl|[23]xs)$/.test(t)) return { size: ALPHA[t] ?? t, scale: "alpha" };
  return null;
}

/** GOAT's own size label → the key used above ("4Y" → "4", "10W" → "10"). */
export function goatKeyOfSize(raw: string | number | null | undefined): string {
  const t = String(raw ?? "").trim().toLowerCase().replace(/^us\s*/, "").replace(/\s+/g, "");
  return ALPHA[t] ?? (/^\d/.test(t) ? t.replace(/[wyck]$/, "") : t);
}

const WOMEN = /\b(wmns|women'?s?)\b/i;
const KIDS = /\b(gs|ps|td|tdv|infants?|toddlers?|kids?|juniors?|youth|little kids?|big kids?)\b/i;

/**
 * Same style id, same chart? GOAT sells a women's style either in women's sizes ("Wmns" in its name) or in men's sizes:
 * without the word, its 8 is not our women's 8. A men's style must not be a "Wmns" one, plain numbers are only trusted
 * on a kids' model.
 */
export function sameSizeChart(scales: SizeScale[], goatName: string | null | undefined): boolean {
  const name = String(goatName ?? "").replace(/-/g, " ");
  const has = (s: SizeScale) => scales.includes(s);
  if (!scales.length || (has("men") && has("women"))) return false;
  if (has("women")) return WOMEN.test(name);
  if (has("men")) return !WOMEN.test(name) && !KIDS.test(name);
  if (has("plain")) return has("kids") || KIDS.test(name);
  if (has("alpha") || has("waist")) return !KIDS.test(name) || has("kids");
  return true;
}

export type GoatAskEntry = {
  /** New pair, good box, delivered to Switzerland, in USD, before shipping and import. */
  usd: number;
  /** Read from GOAT itself for Switzerland (else estimated from the daily catalogue). */
  live?: boolean;
};
export type GoatOffer = { goatId: number; name: string | null; slug: string | null; asks: Record<string, GoatAskEntry> };

export type GoatRule = {
  /** GOAT must cost at least this share less than the cheapest StockX lane. */
  minSavingPct: number;
  /** A GOAT ask under this share of the model's middle price is a mistake (wrong pair, typo), not a bargain. */
  minShareOfMedian: number;
  /** Over this many times the model's middle price nobody buys: a lone seller's dream price, not an offer. */
  maxShareOfMedian: number;
};
export const GOAT_RULE: GoatRule = { minSavingPct: 0.12, minShareOfMedian: 0.35, maxShareOfMedian: 2.5 };

/** GOAT_OFFERS=0 takes GOAT out of every price (the StockX rows come back at the next read). */
export function goatOffersOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "off", "false", "no"].includes(String(env.GOAT_OFFERS ?? "").trim().toLowerCase());
}

export function goatRuleFromEnv(env: NodeJS.ProcessEnv = process.env): GoatRule {
  const pct = Number(env.GOAT_OFFER_MIN_SAVING_PCT);
  return { ...GOAT_RULE, ...(Number.isFinite(pct) && pct > 0 && pct < 0.9 ? { minSavingPct: pct } : {}) };
}

type Row = Record<string, unknown>;
export type GoatPriceRow = Row & {
  type: "standard";
  price: number;
  asks: 1;
  source: "goat";
  goat: { id: number; size: string; ask_usd: number; cost_chf: number; live: boolean; slug: string | null };
  /** The StockX standard row this one stands in for; null when nobody sells the size there. */
  stockx: Row | null;
};

const rowsOf = (v: Row): Row[] => (Array.isArray(v.prices) ? (v.prices as Row[]) : []);
export const isGoatRow = (r: unknown): r is GoatPriceRow => (r as Row | null)?.source === "goat";
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

/** The StockX rows alone: a GOAT row gives back the StockX row it stands in for. */
export function stockxRowsOf(rows: Row[]): Row[] {
  return rows.flatMap((r) => (isGoatRow(r) ? (r.stockx ? [r.stockx] : []) : [r]));
}

/** The GOAT offer in use on a size of a stored payload, or null. */
export function goatRowOf(variant: unknown): GoatPriceRow | null {
  return rowsOf((variant ?? {}) as Row).find(isGoatRow) ?? null;
}

/** A GOAT cost moving less than this keeps the row already published (the dollar moves every day, asks do not). */
const KEEP_WITHIN = 0.01;

/**
 * The payload with GOAT on the sizes where it wins, and only there. `offer` null (no link, too old, switched off): the
 * payload with StockX alone. `previous` = the payload stored before, to keep a row whose price did not really move.
 * Running it twice changes nothing.
 */
export function withGoatOffer<T extends Row>(payload: T, offer: GoatOffer | null, model: GoatCostModel, options: { rule?: GoatRule; previous?: unknown } = {}): T {
  const variants = Array.isArray(payload.variants) ? (payload.variants as Row[]) : [];
  if (!variants.length) return payload;
  const rule = options.rule ?? GOAT_RULE;
  const clean = variants.map((v) => ({ v, rows: stockxRowsOf(rowsOf(v)), had: rowsOf(v).some(isGoatRow) }));
  const back = () => (clean.some((c) => c.had) ? { ...payload, variants: clean.map((c) => (c.had ? { ...c.v, prices: c.rows } : c.v)) } : payload);
  if (!offer || !Object.keys(offer.asks).length || isLegoStxProduct(payload as object)) return back();

  const context = { brand: (payload.brand as string) ?? null, gender: (payload.gender as string) ?? null };
  const otherSizes = brandInOtherSizes(context.brand);
  const sizes = clean.map((c) => {
    const s = c.v.hidden === true ? null : goatSizeOf(pickPersistedKickdbSizes(c.v, context).sizeUs);
    return s && otherSizes && s.scale !== "alpha" ? null : s;
  });
  if (!sameSizeChart([...new Set(sizes.filter((s): s is GoatSize => s !== null).map((s) => s.scale))], `${offer.name ?? ""} ${offer.slug ?? ""}`)) return back();
  const seen = new Map<string, number>();
  for (const s of sizes) if (s) seen.set(s.size, (seen.get(s.size) ?? 0) + 1);

  const shipping = resolveStxShippingCHF(payload as Parameters<typeof resolveStxShippingCHF>[0]);
  const buyable = (r: Row) => isStxBuyableLaneType(r.type) && Number(r.price) > 0 && Number(r.asks) >= 1;
  const stockxMedian = median(clean.flatMap((c) => c.rows.filter(buyable).map((r) => estimatedStockxBuyChfFromList(Number(r.price), shipping))));
  const goatMedian = median(Object.values(offer.asks).map((a) => goatAllInChf(a.usd, model)));
  const reference = stockxMedian ?? goatMedian ?? 0;
  const before = new Map<string, GoatPriceRow>();
  for (const v of ((options.previous as Row | null)?.variants as Row[] | undefined) ?? []) {
    const row = goatRowOf(v);
    if (row) before.set(String(v.id), row);
  }

  let changed = false;
  const next = clean.map((c, i) => {
    const stay = () => (c.had ? ((changed = true), { ...c.v, prices: c.rows }) : c.v);
    const s = sizes[i];
    const ask = s && seen.get(s.size) === 1 ? offer.asks[s.size] : undefined;
    if (!s || !ask || !(ask.usd > 0)) return stay();
    const cost = goatAllInChf(ask.usd, model);
    if (!(cost > shipping) || cost < reference * rule.minShareOfMedian || cost > reference * rule.maxShareOfMedian) return stay();
    const stockxBest = Math.min(...c.rows.filter(buyable).map((r) => estimatedStockxBuyChfFromList(Number(r.price), shipping)), Infinity);
    if (cost > stockxBest * (1 - rule.minSavingPct)) return stay();
    const standard = c.rows.find((r) => String(r.type ?? "").toLowerCase() === "standard") ?? null;
    const prev = before.get(String(c.v.id));
    const keep = prev && Math.abs(prev.goat.cost_chf - cost) <= prev.goat.cost_chf * KEEP_WITHIN;
    const row: GoatPriceRow = {
      type: "standard",
      price: keep ? prev.price : Math.round(((cost - shipping) / STX_CH_LIST_MULTIPLIER_BEFORE_SHIPPING) * 100) / 100,
      asks: 1,
      source: "goat",
      goat: { id: offer.goatId, size: s.size, ask_usd: ask.usd, cost_chf: keep ? prev.goat.cost_chf : cost, live: Boolean(ask.live), slug: offer.slug },
      stockx: standard,
    };
    changed = true;
    return { ...c.v, prices: [row, ...c.rows.filter((r) => r !== standard)] };
  });
  return changed ? { ...payload, variants: next } : payload;
}

/** The dollar peg of the Hong Kong price list. */
const HKD_PER_USD = 7.78;

/**
 * What GOAT asks for a delivery to Switzerland, from its two daily price lists (measured 2026-12-28 on 1,086 sizes read
 * live the same hour). Hong Kong has no VAT and no duty: its price is ours, plus about 20 USD on three pairs out of
 * four. The American one (about 10 USD over ours, much more on what the US taxes) tells the two cases apart.
 * Result: 3.5 % too high in the middle, too low by more than 3 % on 2 % of sizes.
 */
export function swissAskFromCatalog(hkd: number | null | undefined, usd: number | null | undefined): number | null {
  if (!(Number(hkd) > 0)) return null;
  const hk = Number(hkd) / HKD_PER_USD;
  const high = hk * 0.9825;
  const low = (hk - 20) * 0.9825 + 0.5;
  const est = Number(usd) > 0 ? Math.max(low, Math.min(high, Number(usd) - 10)) : high;
  return est > 0 ? Math.round(est) : null;
}
