/**
 * Is a pair in the Nike Factory Store Aubonne worth buying for resale?
 *
 * Pure: the resale value comes from the StockX price (the same locked Galaxus formula we
 * publish with), the demand from our own sales. The tag price is the only thing typed in
 * the shop. Without it we answer with the highest tag price that still pays.
 */
import {
  GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF,
  GALAXUS_STX_VAT_FLAT_RATE,
  calcGalaxusStxSellFromSourceCost,
} from "@/galaxus/exports/pricing";

/** Our sales over this many days feed the demand. */
export const AUBONNE_LOOKBACK_DAYS = 180;

export type DemandTier = "COMMANDE" | "FORTE" | "MOYENNE" | "FAIBLE" | "AUCUNE";

type Threshold = { minProfitChf: number; minMargin: number };

/**
 * Profit = net revenue on Galaxus minus the tag price (VAT included: the saldo method gives no
 * input VAT back). Margin = profit / Galaxus sell price ex VAT.
 * The weaker the demand, the more margin a pair must carry to risk sitting on the shelf.
 */
export const AUBONNE_RULES: Record<DemandTier, { buy: Threshold | null; potential: Threshold }> = {
  // An order is waiting for this exact pair: anything that beats the order's revenue is a buy.
  COMMANDE: { buy: { minProfitChf: 5, minMargin: 0 }, potential: { minProfitChf: 0, minMargin: 0 } },
  FORTE: { buy: { minProfitChf: 20, minMargin: 0.15 }, potential: { minProfitChf: 10, minMargin: 0.08 } },
  MOYENNE: { buy: { minProfitChf: 25, minMargin: 0.2 }, potential: { minProfitChf: 12, minMargin: 0.1 } },
  FAIBLE: { buy: null, potential: { minProfitChf: 20, minMargin: 0.15 } },
  AUCUNE: { buy: null, potential: { minProfitChf: 30, minMargin: 0.25 } },
};

export const DEMAND_LABEL: Record<DemandTier, string> = {
  COMMANDE: "Commande en attente pour cette taille",
  FORTE: "Se vend bien chez nous",
  MOYENNE: "Se vend un peu chez nous",
  FAIBLE: "Peu de ventes chez nous",
  AUCUNE: "Jamais vendu chez nous",
};

export type Demand = {
  /** Orders waiting for this exact size with nothing bought for them. */
  openOrders: number;
  /** Net revenue (CHF, ex VAT, after fees) of the best waiting order, when known. */
  openOrderNetChf: number | null;
  /** Units sold over the lookback: this size, this colourway (all sizes), this model (all colourways), this brand. */
  sizeSales: number;
  styleSales: number;
  modelSales: number;
  brandSales: number;
  brand: string | null;
};

export function emptyDemand(): Demand {
  return { openOrders: 0, openOrderNetChf: null, sizeSales: 0, styleSales: 0, modelSales: 0, brandSales: 0, brand: null };
}

/** A brand with at least this many units sold over the lookback counts as "sells" on its own. */
const BRAND_SELLS_UNITS = 20;

export function demandTier(d: Demand): DemandTier {
  if (d.openOrders > 0) return "COMMANDE";
  if (d.sizeSales >= 1 || d.styleSales >= 2) return "FORTE";
  if (d.styleSales >= 1 || d.modelSales >= 2) return "MOYENNE";
  if (d.modelSales >= 1 || d.brandSales >= BRAND_SELLS_UNITS) return "FAIBLE";
  return "AUCUNE";
}

export type Resale = {
  /** StockX buy cost (CHF, fees and inbound shipping included), the price we sell against today. */
  stockxCostChf: number | null;
  /** Galaxus sell price ex VAT from the locked formula. */
  sellExVatChf: number | null;
  /** What a Galaxus sale leaves us before the pair's cost: sell × (1 − saldo VAT) − box and shipping. */
  netRevenueChf: number | null;
};

export function resaleFromStockx(stockxCostChf: number | null | undefined): Resale {
  const cost = Number(stockxCostChf);
  if (!Number.isFinite(cost) || cost <= 0) return { stockxCostChf: null, sellExVatChf: null, netRevenueChf: null };
  const sell = calcGalaxusStxSellFromSourceCost(cost);
  if (sell == null) return { stockxCostChf: cost, sellExVatChf: null, netRevenueChf: null };
  const net = round2(sell * (1 - GALAXUS_STX_VAT_FLAT_RATE) - GALAXUS_STX_FIXED_BOX_AND_SHIPPING_CHF);
  return { stockxCostChf: cost, sellExVatChf: sell, netRevenueChf: net };
}

/** Highest tag price (CHF, whole francs, rounded down) that still meets a threshold. */
function maxTagFor(net: number, sell: number, t: Threshold): number | null {
  const max = Math.floor(net - Math.max(t.minProfitChf, t.minMargin * sell));
  return max > 0 ? max : null;
}

export type VerdictCode = "ACHETER" | "POTENTIEL" | "NON" | "PRIX";

export type AubonneVerdict = {
  code: VerdictCode;
  /** One line for the big banner. */
  title: string;
  tier: DemandTier;
  /** Highest tag price for "ACHETER" / for "POTENTIEL" (null = never at this demand). */
  maxBuyChf: number | null;
  maxPotentialChf: number | null;
  profitChf: number | null;
  margin: number | null;
  reasons: string[];
};

const chf = (n: number) => `${Math.round(n)} CHF`;
const pct = (n: number) => `${Math.round(n * 100)} %`;

export function aubonneVerdict(input: { resale: Resale; demand: Demand; tagPriceChf?: number | null }): AubonneVerdict {
  const { resale, demand } = input;
  const tier = demandTier(demand);
  const rules = AUBONNE_RULES[tier];
  const reasons: string[] = [DEMAND_LABEL[tier] + demandDetail(demand)];
  const tag = input.tagPriceChf != null && Number.isFinite(input.tagPriceChf) && input.tagPriceChf > 0 ? input.tagPriceChf : null;

  const net = resale.netRevenueChf;
  const sell = resale.sellExVatChf;
  if (net == null || sell == null) {
    return {
      code: "NON",
      title: "Pas de prix de revente connu",
      tier,
      maxBuyChf: null,
      maxPotentialChf: null,
      profitChf: null,
      margin: null,
      reasons: [...reasons, "Pas de prix StockX pour cette taille : on ne sait pas à combien la revendre."],
    };
  }
  reasons.push(`Revente Galaxus ${chf(sell)} HT, il nous reste ${chf(net)} (StockX ${chf(resale.stockxCostChf ?? 0)}).`);

  // A waiting order pays what it was sold for, not today's market.
  const orderNet = tier === "COMMANDE" && demand.openOrderNetChf != null && demand.openOrderNetChf > 0 ? demand.openOrderNetChf : null;
  const buyBase = orderNet ?? net;
  if (orderNet != null) reasons.push(`La commande en attente nous laisse ${chf(orderNet)} : le gain d'achat est compté sur elle.`);
  // Off a waiting order, a pair is only worth it under the StockX price (else buy there on demand).
  const underStockx = (max: number | null): number | null => {
    if (max == null || resale.stockxCostChf == null) return max;
    const cap = Math.ceil(resale.stockxCostChf) - 1;
    return cap > 0 ? Math.min(max, cap) : null;
  };
  const buyMax = rules.buy ? maxTagFor(buyBase, sell, rules.buy) : null;
  const maxBuyChf = tier === "COMMANDE" ? buyMax : underStockx(buyMax);
  // Potential is judged on the market, with the thresholds of a selling model.
  const potentialRule = tier === "COMMANDE" ? AUBONNE_RULES.FORTE.potential : rules.potential;
  const maxPotentialChf = underStockx(maxTagFor(net, sell, potentialRule));

  if (tag == null) {
    const title =
      maxBuyChf != null
        ? `Achète si l'étiquette ≤ ${maxBuyChf} CHF`
        : maxPotentialChf != null
          ? `Potentiel si l'étiquette ≤ ${maxPotentialChf} CHF`
          : "Pas rentable, même bradée";
    return { code: maxBuyChf != null || maxPotentialChf != null ? "PRIX" : "NON", title, tier, maxBuyChf, maxPotentialChf, profitChf: null, margin: null, reasons };
  }

  const profit = round2(buyBase - tag);
  const margin = profit / sell;
  const marketProfit = round2(net - tag);
  const marketMargin = marketProfit / sell;
  reasons.push(`À ${chf(tag)} : gain ${chf(profit)} (${pct(margin)} du prix de vente).`);

  const meets = (p: number, m: number, t: Threshold | null) => t != null && p >= t.minProfitChf && m >= t.minMargin;
  if (meets(profit, margin, rules.buy)) {
    return { code: "ACHETER", title: tier === "COMMANDE" ? "Acheter : une commande l'attend" : "Acheter", tier, maxBuyChf, maxPotentialChf, profitChf: profit, margin, reasons };
  }
  // Not cheaper than StockX: we buy it there when it sells, with no pair on the shelf.
  if (resale.stockxCostChf != null && tag >= resale.stockxCostChf) {
    reasons.push("Plus cher que sur StockX : on l'achète là-bas quand elle se vend.");
    return { code: "NON", title: "Ne pas acheter : StockX moins cher", tier, maxBuyChf, maxPotentialChf, profitChf: profit, margin, reasons };
  }
  if (meets(marketProfit, marketMargin, potentialRule)) {
    return { code: "POTENTIEL", title: "Potentiel", tier, maxBuyChf, maxPotentialChf, profitChf: marketProfit, margin: marketMargin, reasons };
  }
  return { code: "NON", title: "Ne pas acheter", tier, maxBuyChf, maxPotentialChf, profitChf: profit, margin, reasons };
}

function demandDetail(d: Demand): string {
  const parts: string[] = [];
  if (d.openOrders > 0) parts.push(`${d.openOrders} commande${d.openOrders > 1 ? "s" : ""} en attente`);
  parts.push(`${d.sizeSales}× cette taille`, `${d.styleSales}× ce coloris`, `${d.modelSales}× ce modèle`);
  if (d.brand) parts.push(`${d.brandSales}× ${d.brand}`);
  return ` (${AUBONNE_LOOKBACK_DAYS} j : ${parts.join(", ")}).`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Nike style code "JA1369-001": model "JA1369", colourway "001". */
export function nikeModelCode(styleColor: string | null | undefined): string | null {
  const m = String(styleColor ?? "").trim().toUpperCase().match(/^([A-Z0-9]{5,7})-([A-Z0-9]{3})$/);
  return m ? m[1] : null;
}

/** What was scanned: a barcode (8 to 14 digits) or a Nike style code typed from the box label. */
export function parseScanCode(raw: string): { kind: "gtin"; gtin: string } | { kind: "style"; style: string } | null {
  const text = String(raw ?? "").trim().toUpperCase();
  const digits = text.replace(/\D/g, "");
  if (/^[\d\s]+$/.test(text) && digits.length >= 8 && digits.length <= 14) return { kind: "gtin", gtin: digits.replace(/^0+/, "") };
  const style = text.replace(/\s+/g, "").replace(/^([A-Z0-9]{5,7})([A-Z0-9]{3})$/, "$1-$2");
  if (/^[A-Z0-9]{5,7}-[A-Z0-9]{3}$/.test(style)) return { kind: "style", style };
  return null;
}
