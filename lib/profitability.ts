import { DECATHLON_FULFILMENT_COST_CHF, DECATHLON_MARKETPLACE_COMMISSION_RATE, DECATHLON_VAT_RATE } from "@/decathlon/orders/margin";
import {
  GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF,
  GALAXUS_STX_MARKETPLACE_COMMISSION_RATE,
  GALAXUS_STX_VAT_FLAT_RATE,
  isGldGalaxusSupplierKey,
  resolveGldLandedCostChf,
} from "@/galaxus/exports/pricing";
import { SHOPIFY_BLENDED_PAYMENT_COST_RATE, SHOPIFY_FIXED_FULFILLMENT_AND_SHIPPING_CHF, SHOPIFY_VAT_FLAT_RATE } from "@/shopify/pricing/calcShopifySellPrice";

/**
 * Net margin of one sold unit, whatever the channel and wherever the pair is bought. Pure: no I/O.
 *
 *   net margin = sale price
 *              − channel fees (commission, payment)
 *              − VAT the shop owes on the sale
 *              − purchase price
 *              − shipping (supplier → us, us → customer, box)
 *              − customs and import VAT on the purchase
 *
 * Every rate below is the one the locked price formulas already use, imported from them, so the margin shown
 * here and the prices we publish never disagree:
 *   - Shopify (shopify/pricing/calcShopifySellPrice.ts): the customer pays the price VAT included. Payment cost
 *     2.9 % of the sale (Shopify payouts = 97.1 % of net sales: fees and refunds), VAT at the saldo rate 2.1 %
 *     of the VAT-inclusive sale, fulfilment + postage + apps 14.50 CHF per order. Paid ads (15 % of the sale in
 *     the price formula) are left out on purpose: the sale is made, the ad is already paid.
 *   - Galaxus (galaxus/exports/pricing.ts): Galaxus pays the line price excluding VAT. No commission, VAT saldo
 *     2.3 % of that price (2.1 % of the VAT-inclusive turnover), box and shipping 1.60 CHF per pair. The VAT
 *     Galaxus adds on top is not counted, with the same prudence as the price formula.
 *   - Decathlon (decathlon/orders/margin.ts): Mirakl price VAT included, commission 17 %, taxes 8 %, fulfilment
 *     13 CHF per pair (the existing payout estimate of the Decathlon screens).
 *
 * Purchase side, per supplier: SupplierVariant.price does not mean the same thing everywhere.
 *   - StockX (stx): the stored price is the Swiss checkout total, ask × 1.1065 (processing) + 20 CHF shipping to
 *     us (galaxus/stx/chfStockxBuyPrice.ts). Nothing is added.
 *   - Golden (gld / golden): price + PL→CH shipping share + Swiss import VAT + customs share
 *     (resolveGldLandedCostChf, galaxus/exports/pricing.ts).
 *   - Scraped shops whose manualNote carries their landed cost (`*_landed_cost` JSON): the shop's own price and
 *     its shipping, without the resale margin baked into the stored price. Without that note the stored price is
 *     the shop's price plus our margin (galaxus/exports/pricing.ts): the cost is then overstated, never understated.
 *   - Anyone else (partners such as NER or THE, other feeds): the stored price as is, no shipping or VAT added.
 */

export type SaleChannel = "SHOPIFY" | "GALAXUS" | "DECATHLON";

export type ChannelEconomics = {
  channel: SaleChannel;
  label: string;
  /** TTC: the sale price includes VAT (the customer pays it). HT: it does not (Galaxus pays ex VAT). */
  priceBasis: "TTC" | "HT";
  commissionRate: number;
  paymentFeeRate: number;
  paymentFeeFixedChf: number;
  /** VAT the shop owes, as a share of the sale price (saldo method). */
  vatRate: number;
  /** Box, label, postage and fulfilment for one unit sent. */
  outboundShippingChf: number;
  /** What the rule leaves out, in the shop owner's words. */
  note: string | null;
};

export const CHANNEL_ECONOMICS: Record<SaleChannel, ChannelEconomics> = {
  SHOPIFY: {
    channel: "SHOPIFY",
    label: "Shopify",
    priceBasis: "TTC",
    commissionRate: 0,
    paymentFeeRate: SHOPIFY_BLENDED_PAYMENT_COST_RATE,
    paymentFeeFixedChf: 0,
    vatRate: SHOPIFY_VAT_FLAT_RATE,
    outboundShippingChf: SHOPIFY_FIXED_FULFILLMENT_AND_SHIPPING_CHF,
    note: "publicité non comptée (la vente est faite)",
  },
  GALAXUS: {
    channel: "GALAXUS",
    label: "Galaxus",
    priceBasis: "HT",
    commissionRate: GALAXUS_STX_MARKETPLACE_COMMISSION_RATE,
    paymentFeeRate: 0,
    paymentFeeFixedChf: 0,
    vatRate: GALAXUS_STX_VAT_FLAT_RATE,
    outboundShippingChf: GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF,
    note: "TVA ajoutée par Galaxus non comptée (prudence)",
  },
  DECATHLON: {
    channel: "DECATHLON",
    label: "Decathlon",
    priceBasis: "TTC",
    commissionRate: DECATHLON_MARKETPLACE_COMMISSION_RATE,
    paymentFeeRate: 0,
    paymentFeeFixedChf: 0,
    vatRate: DECATHLON_VAT_RATE,
    outboundShippingChf: DECATHLON_FULFILMENT_COST_CHF,
    note: null,
  },
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const finite = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Order book channels (SHOPIFY, GALAXUS_DIRECT, GALAXUS_WAREHOUSE, DECATHLON) and buyer channels (galaxus_dd…) → sale channel. */
export function saleChannelOf(channel: string | null | undefined): SaleChannel | null {
  const c = String(channel ?? "").trim().toUpperCase();
  if (c === "SHOPIFY") return "SHOPIFY";
  if (c.startsWith("GALAXUS")) return "GALAXUS";
  if (c === "DECATHLON") return "DECATHLON";
  return null;
}

export type NetSale = {
  channel: SaleChannel;
  saleChf: number;
  commissionChf: number;
  paymentFeesChf: number;
  vatChf: number;
  /** What the sale leaves once the channel and the tax office took their share. */
  netChf: number;
};

/** The sale price net of channel fees and of the VAT owed. Null for a price that is not a positive number. */
export function netSale(channel: SaleChannel, saleChf: number, economics: ChannelEconomics = CHANNEL_ECONOMICS[channel]): NetSale | null {
  if (!Number.isFinite(saleChf) || saleChf <= 0) return null;
  const commission = saleChf * economics.commissionRate;
  const payment = saleChf * economics.paymentFeeRate + economics.paymentFeeFixedChf;
  const vat = saleChf * economics.vatRate;
  return {
    channel,
    saleChf: round2(saleChf),
    commissionChf: round2(commission),
    paymentFeesChf: round2(payment),
    vatChf: round2(vat),
    netChf: round2(saleChf - commission - payment - vat),
  };
}

// ───────────────────────────── Purchase side ─────────────────────────────

/**
 * CHECKOUT: StockX checkout total, fees and shipping included. LANDED: price + shipping + import VAT + customs.
 * SHOP_NOTE: the shop's own price + shipping, read from the scraper's note. SHELF: a scraped shop's stored price,
 * our resale margin included (cost overstated). PRICE: the stored price as is.
 */
export type CostBasis = "CHECKOUT" | "LANDED" | "SHOP_NOTE" | "SHELF" | "PRICE";

export type PurchaseCost = {
  buyChf: number;
  /** Shipping from the supplier to us, when it is not in the price. */
  inboundShippingChf: number;
  /** Customs and import VAT. */
  customsChf: number;
  totalChf: number;
  basis: CostBasis;
};

/** Scraped shops whose stored price is their own price + shipping + our resale margin (galaxus/exports/pricing.ts). */
const SHELF_PRICE_SUPPLIER_KEYS = new Set(["rei", "wrk", "fan", "haw", "exl", "bae", "ven", "tus", "alt", "cpy", "tly"]);

/**
 * Supplier code of a SupplierVariant: the prefix of its id before the first ":" or "_" (`stx_…`, `ner:…`), the
 * same reading as the Prisma client extension; else the prefix of its provider key (`STX_0194…`). Lower case.
 */
export function supplierKeyOf(supplierVariantId: string | null | undefined, providerKey?: string | null): string | null {
  const id = String(supplierVariantId ?? "").trim();
  const colon = id.indexOf(":");
  const underscore = id.indexOf("_");
  const cut = colon > 0 && (underscore < 0 || colon < underscore) ? colon : underscore;
  if (cut > 0) return id.slice(0, cut).toLowerCase();
  const pk = String(providerKey ?? "").trim();
  const idx = pk.indexOf("_");
  return idx > 0 ? pk.slice(0, idx).toLowerCase() : null;
}

export type LandedNote = { buyChf: number; shippingChf: number; landedChf: number; url: string | null };

/** The landed cost a scraper wrote in manualNote (`{"type":"…_landed_cost","buyChf":…,"shippingChf":…,"landedChf":…}`). */
export function readLandedNote(manualNote: string | null | undefined): LandedNote | null {
  const raw = String(manualNote ?? "").trim();
  if (!raw.startsWith("{")) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !/_landed_cost$/.test(String(parsed.type ?? ""))) return null;
  const landed = finite(parsed.landedChf);
  if (landed == null || landed <= 0) return null;
  const shipping = Math.max(0, finite(parsed.shippingChf) ?? 0);
  const buy = finite(parsed.buyChf) ?? landed - shipping;
  if (!(buy > 0) || buy > landed + 0.01) return null;
  const url = typeof parsed.productUrl === "string" && /^https?:\/\//i.test(parsed.productUrl) ? parsed.productUrl : null;
  return { buyChf: round2(buy), shippingChf: round2(landed - buy), landedChf: round2(landed), url };
}

/** What one pair costs us once it is here, by supplier. Null for a price that is not a positive number. */
export function purchaseCost(input: { supplierKey: string | null; priceChf: number; manualNote?: string | null }): PurchaseCost | null {
  const price = input.priceChf;
  if (!Number.isFinite(price) || price <= 0) return null;
  const key = String(input.supplierKey ?? "").toLowerCase();
  if (key === "stx") return { buyChf: round2(price), inboundShippingChf: 0, customsChf: 0, totalChf: round2(price), basis: "CHECKOUT" };
  if (isGldGalaxusSupplierKey(key)) {
    const g = resolveGldLandedCostChf(price);
    return {
      buyChf: round2(price),
      inboundShippingChf: round2(g.shipPerPairChf),
      customsChf: round2(g.importVatChf + g.douanePerPairChf),
      totalChf: round2(g.landedChf),
      basis: "LANDED",
    };
  }
  const note = readLandedNote(input.manualNote);
  if (note) return { buyChf: note.buyChf, inboundShippingChf: note.shippingChf, customsChf: 0, totalChf: note.landedChf, basis: "SHOP_NOTE" };
  return { buyChf: round2(price), inboundShippingChf: 0, customsChf: 0, totalChf: round2(price), basis: SHELF_PRICE_SUPPLIER_KEYS.has(key) ? "SHELF" : "PRICE" };
}

// ───────────────────────────── Margin ─────────────────────────────

export type MarginBreakdown = NetSale & {
  /** Purchase price, without the shipping and customs listed apart. */
  purchaseChf: number;
  /** Supplier → us (when not in the price) + us → customer. */
  shippingChf: number;
  customsChf: number;
  marginChf: number;
  /** Margin as a share of the sale price, in % (one decimal). */
  marginPct: number | null;
};

/** net margin = sale − channel fees − VAT owed − purchase − shipping − customs. */
export function netMargin(input: { channel: SaleChannel; saleChf: number; purchase: PurchaseCost; outboundShippingChf?: number }): MarginBreakdown | null {
  const economics = CHANNEL_ECONOMICS[input.channel];
  const sale = netSale(input.channel, input.saleChf, economics);
  if (!sale) return null;
  const outbound = input.outboundShippingChf ?? economics.outboundShippingChf;
  const shipping = input.purchase.inboundShippingChf + outbound;
  const margin = sale.netChf - input.purchase.buyChf - shipping - input.purchase.customsChf;
  return {
    ...sale,
    purchaseChf: round2(input.purchase.buyChf),
    shippingChf: round2(shipping),
    customsChf: round2(input.purchase.customsChf),
    marginChf: round2(margin),
    marginPct: sale.saleChf > 0 ? Math.round((margin / sale.saleChf) * 1000) / 10 : null,
  };
}

const pct = (rate: number) => `${String(Math.round(rate * 1000) / 10).replace(".", ",")} %`;
const chf = (v: number) => `${v.toFixed(2).replace(".", ",")} CHF`;

/** The rule of one channel in the shop owner's words, built from the constants above. */
export function describeChannelEconomics(channel: SaleChannel): string {
  const e = CHANNEL_ECONOMICS[channel];
  const parts = [
    e.priceBasis === "HT" ? "prix hors TVA payé par le canal" : "prix TVA comprise payé par le client",
    e.commissionRate > 0 ? `commission ${pct(e.commissionRate)}` : "sans commission",
    e.paymentFeeRate > 0 ? `paiement ${pct(e.paymentFeeRate)}` : null,
    `TVA due ${pct(e.vatRate)}`,
    `carton, préparation et envoi ${chf(e.outboundShippingChf)}`,
    e.note,
  ].filter(Boolean);
  return `${e.label} : ${parts.join(", ")}.`;
}

export const MARGIN_RULE_TEXT = "Marge nette = prix de vente − frais du canal − TVA due − achat − port − douane et TVA d'importation.";
export const PURCHASE_RULE_TEXT =
  "Achat : StockX au total de la caisse (frais et port compris) ; Golden avec port, TVA d'importation et douane ; boutiques suivies avec leur port ; les autres fournisseurs au prix connu, sans port ajouté.";
