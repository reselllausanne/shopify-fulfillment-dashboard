import { STX_CH_LIST_MULTIPLIER_BEFORE_SHIPPING } from "@/galaxus/stx/chfStockxBuyPrice";
import { getLegoInboundShippingChf, resolveStxShippingCHF } from "@/galaxus/stx/legoShipping";

export type SuggestedSellCategory = "sneakers" | "clothing" | "lego";

const MARGIN_BANDS: Record<SuggestedSellCategory, Array<[cap: number, pct: number]>> = {
  sneakers: [
    [80, 20],
    [120, 45],
    [180, 40],
    [280, 35],
    [400, 31],
    [600, 30],
    [900, 29],
    [1400, 28],
    [3000, 27],
    [999999, 26],
  ],
  clothing: [
    [80, 20],
    [120, 45],
    [180, 45],
    [280, 40],
    [400, 36],
    [600, 35],
    [900, 34],
    [1400, 33],
    [3000, 31],
    [999999, 30],
  ],
  lego: [[999999, 33]],
};

const CLOTHING_TOKENS = [
  "jersey",
  "tee",
  "t-shirt",
  "tshirt",
  "hoodie",
  "sweatshirt",
  "jacket",
  "coat",
  "pants",
  "trouser",
  "shorts",
  "shirt",
  "apparel",
  "crewneck",
  "pullover",
  "track pant",
  "jogger",
  "beanie",
  " hat",
  " cap",
  "backpack",
  "short sleeve",
  "long sleeve",
  "windbreaker",
  "bomber",
  "fleece",
  "polo",
  "tank",
  "boxer",
  "sock",
  "underwear",
  "belt",
  "watch",
  "glasses",
  "figure",
  "collectible",
  "skateboard",
];

export { getLegoInboundShippingChf } from "@/galaxus/stx/legoShipping";

export function marginPct(stockxRaw: number, category: SuggestedSellCategory): number {
  for (const [cap, pct] of MARGIN_BANDS[category]) {
    if (stockxRaw < cap) return pct;
  }
  return MARGIN_BANDS[category][MARGIN_BANDS[category].length - 1][1];
}

export function psychRoundUp(price: number): number {
  const endings = [9, 19, 29, 39, 49, 59, 69, 79, 89, 99];
  const base = Math.floor(price / 100) * 100;
  for (const ending of endings) {
    const candidate = base + ending;
    if (candidate >= price) return candidate;
  }
  return base + 109;
}

export function classifySuggestedSellCategory(input: {
  productHandle?: string | null;
  productName?: string | null;
}): SuggestedSellCategory {
  const handle = String(input.productHandle ?? "").toLowerCase();
  const name = String(input.productName ?? "").toLowerCase();
  const haystack = `${handle} ${name}`;
  if (haystack.includes("lego")) return "lego";
  if (CLOTHING_TOKENS.some((token) => haystack.includes(token))) return "clothing";
  return "sneakers";
}

/** Reverse stored STX buy price back to StockX raw ask (CHF, before suggested-sell fee stack). */
export function deriveStockxRawAskFromStoredBuyPrice(
  storedBuyPriceChf: number,
  product: { slug?: string | null; urlKey?: string | null; name?: string | null } | null
): number | null {
  if (!Number.isFinite(storedBuyPriceChf) || storedBuyPriceChf <= 0) return null;
  const shippingChf = resolveStxShippingCHF(product);
  const raw = (storedBuyPriceChf - shippingChf) / STX_CH_LIST_MULTIPLIER_BEFORE_SHIPPING;
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.round(raw * 100) / 100;
}

export type CalcSuggestedSellPriceInput = {
  stockxRaw: number;
  category: SuggestedSellCategory;
  productHandle?: string | null;
  isExpress?: boolean;
};

export function calcSuggestedSellPrice(input: CalcSuggestedSellPriceInput): number {
  const stockxRaw = input.stockxRaw;
  const category = input.category;
  const productHandle = input.productHandle ?? "";
  const isExpress = Boolean(input.isExpress);
  const outbound = isExpress ? 15 : 7;
  const inboundFixed = 20;

  let sellRaw: number;

  if (category === "lego") {
    const inbound = getLegoInboundShippingChf(productHandle);
    const base = stockxRaw * 1.1 + inbound + outbound;
    sellRaw = base * (1 + marginPct(stockxRaw, "lego") / 100);
  } else {
    const C = stockxRaw * 1.08 + inboundFixed;
    const base = C + outbound;
    sellRaw = base * (1 + marginPct(stockxRaw, category) / 100);
    if (C <= 100) {
      const fulfil = isExpress ? 15 : 13;
      sellRaw = Math.max(sellRaw, C + 50 + fulfil);
    }
  }

  return psychRoundUp(sellRaw);
}

/** Galaxus offer feed `SuggestedRetailPriceInclVat_CHF` (CHF, psych-rounded). */
export function calcSuggestedRetailPriceInclVatChf(input: CalcSuggestedSellPriceInput): number {
  return calcSuggestedSellPrice(input);
}

/** Compute suggested retail from live StockX raw ask (used on STX price sync/import). */
export function calcSuggestedRetailFromStxOffer(input: {
  stockxRaw: number;
  productHandle?: string | null;
  productName?: string | null;
  deliveryType?: string | null;
}): number | null {
  if (!Number.isFinite(input.stockxRaw) || input.stockxRaw <= 0) return null;
  const productHandle = input.productHandle ?? "";
  const category = classifySuggestedSellCategory({
    productHandle,
    productName: input.productName,
  });
  const isExpress = String(input.deliveryType ?? "").startsWith("express_");
  return calcSuggestedSellPrice({
    stockxRaw: input.stockxRaw,
    category,
    productHandle,
    isExpress,
  });
}

/** Fallback when DB column not backfilled yet — derives raw ask from stored buy price. */
export function calcSuggestedRetailFromStoredStxBuyPrice(input: {
  storedBuyPriceChf: number;
  productHandle?: string | null;
  productName?: string | null;
  deliveryType?: string | null;
}): number | null {
  const stockxRaw = deriveStockxRawAskFromStoredBuyPrice(input.storedBuyPriceChf, {
    slug: input.productHandle,
    urlKey: input.productHandle,
    name: input.productName,
  });
  if (stockxRaw === null) return null;
  return calcSuggestedRetailFromStxOffer({
    stockxRaw,
    productHandle: input.productHandle,
    productName: input.productName,
    deliveryType: input.deliveryType,
  });
}

/** A suggested price we send may sit at most this far above our own consumer price (Théo, 2026-12-28). */
export const GALAXUS_SUGGESTED_RETAIL_MAX_OVER_OURS = 0.15;

/**
 * Suggested retail for a row whose price is OURS (warehouse pair or manual price), CHF incl. VAT.
 * The stored value follows the StockX ask, not the price we chose: NeeDoh sent at 16 went out with 149 suggested
 * and Galaxus showed 123. Kept between our price incl. VAT and +15 %. No stored value: null, nothing is sent.
 */
export function suggestedRetailNearOurPrice(input: {
  suggestedInclVat: number | null;
  priceExVat: number;
  vatRate: number;
}): number | null {
  const { suggestedInclVat, priceExVat, vatRate } = input;
  if (suggestedInclVat === null || !Number.isFinite(suggestedInclVat) || suggestedInclVat <= 0) return null;
  if (!Number.isFinite(priceExVat) || priceExVat <= 0) return suggestedInclVat;
  const ours = priceExVat * (1 + vatRate);
  const cents = (n: number) => Math.floor(n * 100 + 1e-6) / 100;
  return Math.min(Math.max(suggestedInclVat, cents(ours)), cents(ours * (1 + GALAXUS_SUGGESTED_RETAIL_MAX_OVER_OURS)));
}
