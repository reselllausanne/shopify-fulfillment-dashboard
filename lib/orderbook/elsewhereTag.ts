import { decimalToNumber, normalizeGtin } from "@/lib/priceObservations/normalize";
import type { PriceDb } from "@/lib/priceObservations/store";
import { goatAllInChf, goatCostModel, goatStyleId, normSku, type GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { MAX_LOSS_PCT } from "@/lib/stockxAutoCheckout/types";
import { bestElsewhere, ELSEWHERE_TTL_MS } from "@/lib/unbuyableRefund/elsewhere";
import { exactOffers, type BuyableOffer } from "./buyElsewhere";
import { goatSalesOf, goatSizeWords, type GoatSale } from "./goatSale";
import { shopSalesOf, type ShopSale } from "./shopSale";
import { selectFreshSearch, whereToBuyKey, within, type StoredRow } from "./buyElsewhereStore";

/**
 * Where else a pair StockX cannot supply was seen, as one tag on its row of « À acheter »: « Trouvée : <shop> 123 CHF »
 * or « GOAT ≈ 121 CHF », with the link. Read from what is already stored (the searches of « Où acheter ailleurs »
 * and of the background fill, the GOAT asks of the fill), in two queries: the list never searches by itself.
 * A pair on sale at a GOAT price says « À acheter sur GOAT » before anything else (goatSale.ts).
 */

/** Seen at most this long ago, or not shown (the shop searches are reused as long, see elsewhere.ts). */
export const TAG_MAX_AGE_MS = ELSEWHERE_TTL_MS;

export type ElsewhereTag = {
  source: "shop" | "goat";
  /** What the row shows. */
  label: string;
  /** The offer, or the GOAT product. */
  url: string;
  /** All-in in CHF: the shop's price and its shipping when known; for GOAT, the estimate. */
  totalChf: number;
  /** At most the sale + 10 %; null when the sale price is unknown. */
  fits: boolean | null;
  /** The hover line: how the price is made, when it was seen. */
  title: string;
  at: string;
};

/** Pure: the tag of a pair sold at a GOAT price: that is where it is to be bought. */
export function goatSaleTag(s: GoatSale, saleChf: number | null, at: Date): ElsewhereTag {
  const cap = saleChf != null && saleChf > 0 ? saleChf * (1 + MAX_LOSS_PCT) : null;
  const fits = cap == null ? null : s.chf <= cap + 0.005;
  return {
    source: "goat",
    // An old order, sold before GOAT got dearer: GOAT has the pair, it is not the place to buy it.
    label: `${fits === false ? "GOAT" : "À acheter sur GOAT"} ≈ ${Math.round(s.chf)} CHF · ${goatSizeWords(s.sizeUs)}`,
    url: s.url,
    totalChf: s.chf,
    fits,
    title: `En vente au prix GOAT : ${Math.round(s.usd)} USD, soit environ ${Math.round(s.chf)} CHF avec port, TVA et import`,
    at: at.toISOString(),
  };
}

/** Pure: the tag of an article sold from a shop we read each night: its own page there. */
export function shopSaleTag(s: ShopSale, saleChf: number | null, at: Date): ElsewhereTag {
  return {
    source: "shop",
    label: `À acheter chez ${s.shop} ${Math.round(s.buyChf)} CHF${s.shopSize ? ` · ${s.shopSize}` : ""}`,
    url: s.url,
    totalChf: s.buyChf,
    fits: saleChf != null && saleChf > 0 ? s.buyChf <= saleChf * (1 + MAX_LOSS_PCT) + 0.005 : null,
    title: `${s.shop}, ${s.buyChf.toFixed(2)} CHF sans la livraison · ${s.onSale ? "en stock" : "stock bas ou épuisé"} à la lecture du ${when(s.readAt ?? "")}`,
    at: s.readAt ?? at.toISOString(),
  };
}

/** The GOAT ask stored for one pair (USD; null when GOAT has none at this size). */
export type GoatSeen = { askUsd: number | null; url: string; at: string };

const squash = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const round2 = (n: number) => Math.round(n * 100) / 100;
const when = (iso: string) =>
  iso ? new Date(iso).toLocaleString("fr-CH", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zurich" }) : "?";
const short = (s: string, max = 24) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** Pure: the key a GOAT ask is kept under: the barcode, else the style id and the size. */
export function goatKeyOf(u: { gtin: string | null; sku: string | null; sizeLabel: string | null }): string | null {
  const gtin = normalizeGtin(u.gtin);
  if (gtin) return `g:${gtin}`;
  const style = /^[a-z]{2,4}_/i.test(String(u.sku ?? "")) ? "" : normSku(goatStyleId(u.sku));
  return style ? `s:${style}|${squash(u.sizeLabel)}` : null;
}

/**
 * Pure: the one tag of a row. A shop offer that `bestElsewhere` keeps (sure, delivers CH/FR, at most the sale + 10 %;
 * the sale unknown: the cheapest sure one), or GOAT. What fits the sale + 10 % first, then the cheapest; GOAT above
 * it is still shown, greyed. Null when nothing is known.
 */
export function chooseElsewhereTag(input: { offers: BuyableOffer[]; offersAt: string | null; goat: GoatSeen | null; saleChf: number | null; model: GoatCostModel }): ElsewhereTag | null {
  const sale = input.saleChf != null && input.saleChf > 0 ? input.saleChf : null;
  const cap = sale != null ? sale * (1 + MAX_LOSS_PCT) : null;
  const fits = (total: number) => (cap == null ? null : total <= cap + 0.005);
  const over = (f: boolean | null) => (f === false ? " · au-dessus de la vente + 10 %" : "");
  const options: ElsewhereTag[] = [];

  const shop = bestElsewhere(input.offers, sale ?? Number.POSITIVE_INFINITY);
  if (shop) {
    const total = round2(shop.priceChf + (shop.shipChf ?? 0));
    const f = fits(total);
    const ship = shop.shipChf != null ? `port ${Math.round(shop.shipChf)} CHF compris` : "port inconnu";
    options.push({
      source: "shop",
      label: `Trouvée : ${short(shop.seller)} ${Math.round(total)} CHF`,
      url: shop.url,
      totalChf: total,
      fits: f,
      title: `${shop.seller}, ${ship}, livre en ${shop.where === "CH" ? "Suisse" : "France"} · vu le ${when(input.offersAt ?? "")}${over(f)}`,
      at: input.offersAt ?? "",
    });
  }

  const ask = input.goat?.askUsd;
  if (input.goat && ask != null && ask > 0) {
    const m = input.model;
    const total = goatAllInChf(ask, m);
    const f = fits(total);
    options.push({
      source: "goat",
      label: `GOAT ≈ ${Math.round(total)} CHF`,
      url: input.goat.url,
      totalChf: total,
      fits: f,
      title: `Estimation : ${Math.round(ask)} USD + port ${Math.round(m.shipUsd)} USD, TVA ${Math.round(m.vat * 1000) / 10} %, import ~${Math.round(m.importFeeChf)} CHF · vu le ${when(input.goat.at)}${over(f)}`,
      at: input.goat.at,
    });
  }

  const rank = (t: ElsewhereTag) => (t.fits === true ? 0 : t.fits === null ? 1 : 2);
  return options.sort((a, b) => rank(a) - rank(b) || a.totalChf - b.totalChf)[0] ?? null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Pure: the newest stored GOAT ask of each key (rows newest first). */
export function latestGoat(rows: Array<{ url: string | null; price: unknown; observedAt: Date; details: unknown }>): Map<string, GoatSeen> {
  const out = new Map<string, GoatSeen>();
  for (const r of rows) {
    const key = isObj(r.details) && r.details.goat === 1 && typeof r.details.key === "string" ? r.details.key : null;
    if (!key || out.has(key)) continue;
    out.set(key, { askUsd: decimalToNumber(r.price), url: r.url ?? "https://www.goat.com", at: r.observedAt.toISOString() });
  }
  return out;
}

/** The GOAT asks stored since `since`, by key (rows of kind "goat", on its index). */
export async function readGoatSeen(db: PriceDb, since: Date): Promise<Map<string, GoatSeen>> {
  const rows = await db.priceObservation.findMany({
    where: { sourceKind: "goat", observedAt: { gte: since } },
    orderBy: { observedAt: "desc" },
    take: 4000,
    select: { url: true, price: true, observedAt: true, details: true },
  });
  return latestGoat(rows);
}

export type TagUnit = { id: string; gtin: string | null; sku: string | null; productName: string; sizeLabel: string | null; saleChf: number | null; /** An express sale does not wait for GOAT. */ express?: boolean };

/**
 * The tag of each unit, from what is stored. Best effort: a slow or failing database gives no tag at all
 * (`timeoutMs`, 2.5 s by default), never an error.
 */
export async function loadElsewhereTags(db: PriceDb, units: TagUnit[], opts: { now?: Date; timeoutMs?: number; model?: GoatCostModel } = {}): Promise<Map<string, ElsewhereTag>> {
  const out = new Map<string, ElsewhereTag>();
  if (!units.length) return out;
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - TAG_MAX_AGE_MS);
  const gtins = [...new Set(units.map((u) => normalizeGtin(u.gtin)).filter((g): g is string => Boolean(g)))];
  const noGtin = units.some((u) => !normalizeGtin(u.gtin));
  const searches = db.priceObservation.findMany({
    where: {
      sourceKind: { in: ["shop_page", "google_shopping"] },
      observedAt: { gte: since },
      OR: [...(gtins.length ? [{ gtin: { in: gtins } }] : []), ...(noGtin ? [{ gtin: null }] : [])],
    },
    orderBy: { observedAt: "desc" },
    take: 4000,
    select: { sourceKind: true, sourceName: true, title: true, url: true, price: true, currency: true, notes: true, observedAt: true, details: true },
  });
  const sold = goatSalesOf(db, units.filter((u) => !u.express)).catch(() => new Map<string, GoatSale>());
  const fromShops = shopSalesOf(db, units).catch(() => new Map<string, ShopSale>());
  const read = await within(Promise.all([searches, readGoatSeen(db, since), sold, fromShops]), opts.timeoutMs ?? 2_500);
  if (!read) return out;
  const [rows, goat, sales, shopSales] = read;
  const bySearch = new Map<string, StoredRow[]>();
  for (const r of rows) {
    const key = isObj(r.details) && typeof r.details.search === "string" ? r.details.search : null;
    if (!key) continue;
    const list = bySearch.get(key);
    if (list) list.push(r);
    else bySearch.set(key, [r]);
  }
  const model = opts.model ?? (await goatCostModel());
  for (const u of units) {
    const shopSale = shopSales.get(u.id);
    if (shopSale) {
      out.set(u.id, shopSaleTag(shopSale, u.saleChf, now));
      continue;
    }
    const sale = sales.get(u.id);
    if (sale) {
      out.set(u.id, goatSaleTag(sale, u.saleChf, now));
      continue;
    }
    const key = whereToBuyKey({ gtin: u.gtin, name: u.productName, size: u.sizeLabel });
    const stored = bySearch.has(key) ? selectFreshSearch(bySearch.get(key)!, key, now.getTime(), TAG_MAX_AGE_MS) : null;
    const goatKey = goatKeyOf(u);
    const tag = chooseElsewhereTag({
      offers: stored ? exactOffers(stored.offers, { gtin: u.gtin, name: u.productName }) : [],
      offersAt: stored?.at ?? null,
      goat: goatKey ? (goat.get(goatKey) ?? null) : null,
      saleChf: u.saleChf,
      model,
    });
    if (tag) out.set(u.id, tag);
  }
  return out;
}
