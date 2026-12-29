/**
 * The Tally Weijl shop (tally-weijl.com/de_CH), read whole in about ten requests: its own pages are drawn from a product
 * search that answers with every article, size, barcode, price and exact stock. For Galaxus only, never the website.
 *
 * Two lists come from that search and must say the same thing: the articles with their sizes, and the sizes alone.
 */
import { GALAXUS_SHELF_OVER_NET } from "@/app/lib/companysOffers";
import { germanText, isValidEan13, offerDescription, offeredPieces, type ScrapedOffer } from "@/app/lib/scrapedShop";
import { galaxusSizes, tallyKind } from "@/app/lib/scrapedShopKinds";
import { scraperMarginPercent } from "@/app/lib/scraperCheapFloor";
import { scraperFetchText } from "@/app/lib/scraperProxy";

export const TALLY_SUPPLIER_KEY = "tly";
const SHOP_URL = "https://www.tally-weijl.com/de_CH";
const SEARCH_URL = "https://www.tally-weijl.com/api/catalog/vue_storefront_magento_25/product/_search";
const PHOTO_URL = "https://www.tally-weijl.com/img/1200/1800/resize";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

/** Purchases are grouped: the basket is delivered free above this (seen in the basket on 2026-12-28), 7.95 below. */
export const TALLY_FREE_SHIPPING_ABOVE_CHF = 70;
export const TALLY_MIN_MARGIN_CHF = 10;

export type TallySize = {
  sku: string;
  gtin: string | null;
  size: string;
  stock: number;
  priceChf: number;
  /** The same size in the shop's second list; null = not in stock there. */
  second: { gtin: string | null; stock: number; priceChf: number } | null;
};

export type TallyProduct = {
  sku: string;
  title: string;
  description: string | null;
  url: string;
  shelves: string[];
  family: string | null;
  color: string | null;
  composition: string | null;
  images: string[];
  priceChf: number;
  normalPriceChf: number;
  /** Gift card, « coming soon », « only in our stores ». */
  notForSale: boolean;
  sizes: TallySize[];
};

// ------------------------------------------------------------------- parsing

type Stock = { qty?: number | null; is_in_stock?: boolean } | null;
type RawSize = {
  sku: string; name?: string; size?: number | string; status?: number; stock?: Stock;
  final_price?: number; regular_price?: number; original_price?: number;
};
export type RawTallyProduct = RawSize & {
  id: number;
  description?: string | null;
  url_path?: string;
  hierfamily?: string | null;
  main_color_select?: string | null;
  special_free_text?: string | null;
  category?: Array<{ name?: string }> | null;
  media_gallery?: Array<{ typ?: string; image?: string; pos?: number }> | null;
  configurable_options?: Array<{ values?: Array<{ value_index: string | number; label: string }> }> | null;
  configurable_children?: RawSize[] | null;
  /** Unix seconds: when the shop last refreshed this article in its search. */
  tsk?: number;
} & { [K in `material_type${1 | 2 | 3 | 4 | 5 | 6}`]?: string | null };

const PRODUCT_FIELDS = [
  "sku", "id", "name", "description", "url_path", "hierfamily", "main_color_select", "special_free_text", "tsk",
  "category.name", "media_gallery.typ", "media_gallery.image", "media_gallery.pos", "material_type*", "stock.qty",
  "stock.is_in_stock", "final_price", "regular_price", "original_price", "configurable_options.values",
  ...["sku", "name", "size", "status", "stock.qty", "stock.is_in_stock", "final_price", "regular_price", "original_price"]
    .map((f) => `configurable_children.${f}`),
].join(",");
const SIZE_FIELDS = "sku,name,status,stock.qty,stock.is_in_stock,final_price";

/** The shop writes the barcode at the end of the size's internal name: "JERSEY BODYCON DRESS HH M 7612958160328". */
export function tallyBarcode(name: string | undefined): string | null {
  const code = /(?:^|\D)(\d{13})\s*$/.exec(name ?? "")?.[1];
  return code && isValidEan13(code) ? code : null;
}

/** Fabric codes, named as on the shop's own pages. A code missing here (or a doubtful one) leaves the fabric empty. */
const FABRIC: Record<string, string> = {
  CO: "Baumwolle", PES: "Polyester", EA: "Elasthan", VI: "Viskose", PA: "Polyamid", NY: "Polyamid", PC: "Polyacryl",
  MO: "Modal", LYO: "Lyocell", LIN: "Leinen", WO: "Wolle", WS: "Kaschmir", MA: "Modacryl", PU: "Polyurethan",
  EME: "Elastomultiester", FMT: "Metallfaser", PVC: "Polyvinylchlorid", SYN: "Synthetik", GL: "Glas", ZN: "Zink",
  IR: "Eisen", SS: "Edelstahl", BRA: "Messing", RE: "Kunstharz", EP: "Epoxidharz", PL: "Kunststoff",
};

export function tallyComposition(parts: Array<string | null | undefined>): string | null {
  const out: string[] = [];
  let total = 0;
  for (const part of parts) {
    const m = /^\s*(\d+(?:[.,]\d+)?)\s*%\s*([A-Z0-9]*)\s*$/i.exec(part ?? "");
    const share = Number(m?.[1]?.replace(",", "."));
    if (!m || !share) continue;
    const fabric = FABRIC[m[2]!.toUpperCase()];
    if (!fabric) return null;
    total += share;
    out.push(`${share}% ${fabric}`);
  }
  return Math.abs(total - 100) < 0.5 ? out.join(", ") : null;
}

/** The shop's real shelves, the most precise first; its other « categories » are campaigns (« Black Friday », « New In »). */
const SHELVES = [
  "Jumpsuits", "Röcke - Skort", "Kleider & Röcke", "Leggings", "Bermuda Shorts", "Mini Shorts", "Shorts & Bermudas",
  "Jeans für Damen", "Hosen", "Bodies", "Basic T-Shirts", "Graphic T-Shirts", "Tops & Bodies", "Sweats & Hoodies", "Strick",
  "Jacken & Mäntel", "Activewear", "Schmuck", "Haar-Accessoires", "Sonnenbrillen", "Taschen & Geldbörsen",
  "Mützen, Schals und Handschuhe", "Gürtel", "Accessoires",
];

const text = (value: string | null | undefined): string | null =>
  value?.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim() || null;
const stockOf = (s: { stock?: Stock }) => (s.stock?.is_in_stock ? Math.max(0, Math.floor(Number(s.stock.qty) || 0)) : 0);
const priceOf = (value: number | undefined) => (Number.isFinite(value) ? Math.round(Number(value) * 100) / 100 : 0);

export function parseTallyProduct(raw: RawTallyProduct, second: Map<string, RawSize>): TallyProduct {
  const labels = new Map(
    (raw.configurable_options ?? []).flatMap((o) => (o.values ?? []).map((v) => [String(v.value_index), v.label.trim()] as const))
  );
  const names = new Set((raw.category ?? []).map((c) => c.name?.trim()));
  const priceChf = priceOf(raw.final_price);
  return {
    sku: raw.sku,
    title: text(raw.name) ?? raw.sku,
    description: text(raw.description),
    url: `${SHOP_URL}/${raw.url_path ?? ""}`,
    shelves: SHELVES.filter((s) => names.has(s)),
    family: raw.hierfamily ?? null,
    color: raw.main_color_select ?? null,
    composition: tallyComposition([1, 2, 3, 4, 5, 6].map((i) => raw[`material_type${i as 1}`])),
    images: (raw.media_gallery ?? [])
      .filter((m) => m.typ === "image" && /\.jpe?g$/i.test(m.image ?? ""))
      .sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0))
      .map((m) => `${PHOTO_URL}${m.image}`),
    priceChf,
    normalPriceChf: Math.max(priceChf, priceOf(raw.regular_price), priceOf(raw.original_price)),
    notForSale: /giftcard/i.test(raw.sku) || /coming soon|shop in stores/i.test(raw.special_free_text ?? "") || !raw.url_path,
    sizes: (raw.configurable_children ?? [])
      .filter((s) => s.status === 1)
      .map((s) => {
        const twin = second.get(s.sku);
        return {
          sku: s.sku,
          gtin: tallyBarcode(s.name),
          size: labels.get(String(s.size)) ?? "",
          stock: raw.stock?.is_in_stock ? stockOf(s) : 0,
          priceChf: priceOf(s.final_price),
          second: twin ? { gtin: tallyBarcode(twin.name), stock: stockOf(twin), priceChf: priceOf(twin.final_price) } : null,
        };
      }),
  };
}

// ------------------------------------------------------------------- reading

type Page = { hits: { total: { value: number }; hits: Array<{ _index: string; _source: unknown }> } };
const PAGE_SIZE = 500;
const RETRY_WAIT_MS = [2_000, 10_000, 30_000];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function searchPage(filter: unknown[], fields: string, from: number): Promise<Page> {
  const request = JSON.stringify({ query: { bool: { filter: { bool: { must: filter } } } } });
  const url = `${SEARCH_URL}?${new URLSearchParams({
    request, from: String(from), size: String(PAGE_SIZE), sort: "id:asc", _source_include: fields,
  })}`;
  const headers = { "User-Agent": USER_AGENT, "Accept-Language": "de-CH,de;q=0.9", Accept: "application/json" };
  let last: unknown;
  for (let attempt = 0; attempt <= RETRY_WAIT_MS.length; attempt++) {
    if (attempt) await sleep(RETRY_WAIT_MS[attempt - 1]!);
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
      const refused = [403, 429, 503].includes(res.status);
      if (!res.ok && !(attempt && refused)) throw new Error(`HTTP ${res.status}`);
      // Refused twice: the same request through the proxies.
      const body = res.ok ? await res.text() : await scraperFetchText(url, { headers, timeoutMs: 60_000, shopKey: "tly" });
      const page = JSON.parse(body) as Page;
      if (!Array.isArray(page.hits?.hits) || !Number.isFinite(page.hits.total?.value)) throw new Error("not a list of articles");
      return page;
    } catch (error) {
      last = error;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Every answer of one search. The shop rebuilds its search every night: pages of two versions are never mixed. */
async function searchAll<T extends { sku: string }>(filter: unknown[], fields: string): Promise<T[]> {
  const first = await searchPage(filter, fields, 0);
  const total = first.hits.total.value;
  const pages = [first];
  for (let from = PAGE_SIZE; from < total; from += PAGE_SIZE) pages.push(await searchPage(filter, fields, from));
  const hits = pages.flatMap((p) => p.hits.hits);
  const versions = new Set(hits.map((h) => h._index));
  const rows = new Map(hits.map((h) => [(h._source as T).sku, h._source as T]));
  if (versions.size > 1) throw new Error("the shop rebuilt its search during the read");
  if (rows.size !== total) throw new Error(`${rows.size} articles received, ${total} announced`);
  return [...rows.values()];
}

export type TallyRead = { finishedAt: string; refreshedAt: string | null; products: TallyProduct[]; secondList: number };

export async function readTallyCatalog(): Promise<TallyRead> {
  const raw = await searchAll<RawTallyProduct>(
    [{ terms: { visibility: [2, 3, 4] } }, { terms: { status: [1] } }], PRODUCT_FIELDS
  );
  const sizes = await searchAll<RawSize>([{ terms: { type_id: ["simple"] } }, { range: { "stock.qty": { gt: 0 } } }], SIZE_FIELDS);
  const second = new Map(sizes.map((s) => [s.sku, s]));
  const newest = raw.reduce((max, p) => Math.max(max, Number(p.tsk) || 0), 0);
  return {
    finishedAt: new Date().toISOString(),
    refreshedAt: newest ? new Date(newest * 1000).toISOString() : null,
    products: raw.map((p) => parseTallyProduct(p, second)),
    secondList: sizes.length,
  };
}

// -------------------------------------------------------------- is it the shop?

const MAX_DISAGREE_SHARE = 0.02;
const MAX_WITHOUT_BARCODE_SHARE = 0.05;
const MIN_VS_LAST = 0.8;
/** The shop refreshes its search every night. Older than this, its prices and stock are no longer today's. */
const MAX_AGE_H = 36;

/** The shop's two lists say the same thing about this size. A piece sold between the two requests is not a contradiction. */
export function tallyListsAgree(s: TallySize): boolean {
  if (!s.second) return s.stock === 0;
  return s.second.gtin === s.gtin && Math.abs(s.second.priceChf - s.priceChf) < 0.005 && s.second.stock > 0 === s.stock > 0;
}

export type TallyHealth = {
  complete: boolean; reasons: string[]; products: number; sizes: number; sizesInStock: number; pieces: number;
  inStockWithoutBarcode: number; disagree: number; filled: Record<string, number>;
};

export function tallyHealth(read: TallyRead, lastCompleteProducts: number | null, now = Date.now()): TallyHealth {
  const sizes = read.products.flatMap((p) => p.sizes);
  const inStock = sizes.filter((s) => s.stock > 0);
  const disagree = sizes.filter((s) => !tallyListsAgree(s)).length;
  const withoutBarcode = inStock.filter((s) => !s.gtin).length;
  const n = read.products.length;
  const onShelf = read.products.filter((p) => p.sizes.some((s) => s.stock > 0));
  const share = (test: (p: TallyProduct) => boolean) => (onShelf.length ? onShelf.filter(test).length / onShelf.length : 0);
  const ageH = read.refreshedAt ? (now - Date.parse(read.refreshedAt)) / 3_600_000 : Infinity;

  const reasons: string[] = [];
  if (!inStock.length) reasons.push("no size in stock at all");
  if (inStock.length && disagree / inStock.length > MAX_DISAGREE_SHARE) {
    reasons.push(`the shop's two lists disagree on ${disagree} sizes`);
  }
  if (inStock.length && withoutBarcode / inStock.length > MAX_WITHOUT_BARCODE_SHARE) {
    reasons.push(`${withoutBarcode} of ${inStock.length} sizes in stock have no barcode`);
  }
  if (!(ageH <= MAX_AGE_H)) reasons.push(`the shop's list was last refreshed ${read.refreshedAt ?? "at an unknown time"}`);
  if (lastCompleteProducts && n < lastCompleteProducts * MIN_VS_LAST) {
    reasons.push(`only ${n} articles, ${lastCompleteProducts} at the last complete read`);
  }
  return {
    complete: reasons.length === 0, reasons, products: n, sizes: sizes.length, sizesInStock: inStock.length,
    pieces: inStock.reduce((sum, s) => sum + s.stock, 0), inStockWithoutBarcode: withoutBarcode, disagree,
    filled: {
      description: share((p) => Boolean(p.description)), composition: share((p) => Boolean(p.composition)),
      shelf: share((p) => p.shelves.length > 0), color: share((p) => Boolean(p.color)), photo: share((p) => p.images.length > 0),
    },
  };
}

// ---------------------------------------------------------------- what we sell

/**
 * cost   the shop's price: bought in groups, delivered free
 * price  cost + 30 %, at least 10 CHF: what is sent to Galaxus, VAT excluded
 * limit  the Galaxus customer never pays more than the shop's own normal price
 *        (SCRAPER_TLY_MAX_OVER_NORMAL=1.4 would allow 40 % more)
 */
export function tallyPrice(buyChf: number): { landedChf: number; sellChf: number; shelfChf: number } | null {
  if (!Number.isFinite(buyChf) || buyChf <= 0) return null;
  const percent = scraperMarginPercent(process.env.SCRAPER_TLY_MARGIN_PERCENT);
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const sellChf = round2(buyChf + Math.max(TALLY_MIN_MARGIN_CHF, (buyChf * percent) / 100));
  return { landedChf: round2(buyChf), sellChf, shelfChf: round2(sellChf * GALAXUS_SHELF_OVER_NET) };
}

function maxOverNormal(): number {
  const n = Number(process.env.SCRAPER_TLY_MAX_OVER_NORMAL);
  return n >= 1 && n <= 2 ? n : 1;
}

export type TallyRefusal =
  | "not_for_sale" | "sold_out" | "no_barcode" | "barcode_twice" | "lists_disagree" | "last_piece" | "no_photo"
  | "above_normal_price" | "no_category" | "size_unclear";

function refuse(p: TallyProduct, s: TallySize): TallyRefusal | null {
  if (s.stock <= 0) return "sold_out";
  if (p.notForSale) return "not_for_sale";
  if (!s.gtin) return "no_barcode";
  if (!tallyListsAgree(s)) return "lists_disagree";
  if (offeredPieces(s.stock) === 0) return "last_piece";
  if (!p.images.length) return "no_photo";
  const price = tallyPrice(s.priceChf);
  if (!price || price.shelfChf > p.normalPriceChf * maxOverNormal()) return "above_normal_price";
  return null;
}

function toOffer(p: TallyProduct, s: TallySize, gtin: string, kind: string, sizeLabel: string): ScrapedOffer {
  const price = tallyPrice(s.priceChf)!;
  return {
    supplierVariantId: `${TALLY_SUPPLIER_KEY}_${gtin}`,
    providerKey: `${TALLY_SUPPLIER_KEY.toUpperCase()}_${gtin}`,
    gtin,
    supplierSku: p.sku,
    price: price.sellChf,
    stock: offeredPieces(s.stock),
    sizeRaw: sizeLabel,
    supplierBrand: "Tally Weijl",
    supplierProductName: p.title,
    supplierProductType: `kind:${kind}`,
    supplierGender: "women",
    supplierColorway: p.color,
    images: p.images,
    sourceImageUrl: p.images[0]!,
    // "…_landed_cost" + buyChf / landedChf / productUrl: read by lib/profitability.ts and the purchase screens.
    manualNote: JSON.stringify({
      type: "tally_landed_cost",
      productUrl: p.url,
      shopSku: s.sku,
      buyChf: s.priceChf,
      shippingChf: 0,
      landedChf: price.landedChf,
      sellPriceChf: price.sellChf,
      normalPriceChf: p.normalPriceChf,
      shopStock: s.stock,
      shopSize: s.size,
      shopShelf: p.shelves.join(" > ") || null,
      descriptionText: offerDescription(germanText(p.description) ?? `${p.title} von Tally Weijl.`, [["Material", p.composition]]),
      material: p.composition,
      family: p.family,
    }),
  };
}

export function selectTallyOffers(products: TallyProduct[]) {
  const times = new Map<string, number>();
  for (const p of products) for (const s of p.sizes) if (s.gtin) times.set(s.gtin, (times.get(s.gtin) ?? 0) + 1);
  const offers: ScrapedOffer[] = [];
  const notOffered = new Set<string>();
  const refused: Partial<Record<TallyRefusal, number>> = {};
  for (const p of products) {
    const kind = tallyKind(p);
    const labels = kind ? galaxusSizes(p.sizes.map((s) => s.size), kind) : null;
    for (const s of p.sizes) {
      const label = labels?.get(s.size) ?? null;
      const reason =
        refuse(p, s) ??
        (times.get(s.gtin!)! > 1 ? "barcode_twice" : !kind ? "no_category" : !label ? "size_unclear" : null);
      if (!reason) offers.push(toOffer(p, s, s.gtin!, kind!, label!));
      else {
        refused[reason] = (refused[reason] ?? 0) + 1;
        if (s.gtin) notOffered.add(`${TALLY_SUPPLIER_KEY}_${s.gtin}`);
      }
    }
  }
  return { offers, notOffered: [...notOffered], refused };
}
