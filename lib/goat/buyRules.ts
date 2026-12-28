import { netMargin, purchaseCost, type SaleChannel } from "@/lib/profitability";
import { goatAllInChf, normGoatSize, type GoatCostModel } from "@/lib/stockxBuyer/goatWatch";

/**
 * The GOAT buyer's rules, without any input or output: what may be bought, what may leave the browser, what GOAT's
 * answer means. The page was read on 2026-12-28: one click sends one request, `PUT …/orders/<n>/buy/card` with the total
 * in US cents, and that request alone pays.
 */

/** Théo, 2026-12-28: at most 500 CHF for one pair and 1,000 CHF in one day, everything included. */
export const PAIR_CAP_CHF = 500;
export const DAY_CAP_CHF = 1000;
/** Théo, 2026-12-28: « on buy si petite perte » when it unblocks an order. 15 % is what the StockX buyer accepts too. */
export const smallLossChf = (saleChf: number): number => Math.min(25, Math.round(saleChf * 15) / 100);

/** GOAT charges the card in dollars: the bank's exchange fee. 2 % until the statement says better (GOAT_CARD_FX). */
export const cardFxRate = (env: NodeJS.ProcessEnv = process.env): number => {
  const v = Number(env.GOAT_CARD_FX);
  return env.GOAT_CARD_FX && v >= 0 && v < 0.1 ? v : 0.02;
};

/** The order GOAT prepared, not paid yet (`/checkout-api/v1/orders/<n>`). */
export type GoatDraft = { number: string; status: string; totalCents: number; itemCents: number; addressId: number; goatId: number; size: string; isNew: boolean; goodBox: boolean; name: string };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** Null when a field the decision needs is missing: then nothing is bought. */
export function readDraft(raw: unknown): GoatDraft | null {
  const o = obj(obj(raw).order ?? raw);
  const p = obj(o.product);
  const t = obj(p.productTemplate);
  const total = obj(obj(obj(o.pricingBreakdown).total).localizedAmount).amountUsdCents;
  const d: GoatDraft = {
    number: String(o.number ?? ""),
    status: String(o.status ?? ""),
    totalCents: Number(total),
    itemCents: Number(o.priceCents),
    addressId: Number(o.addressId),
    goatId: Number(t.id),
    size: normGoatSize(obj(p.sizeOption).presentation as string),
    isNew: p.shoeCondition === "new" && p.variantShoeCondition === "new_no_defects" && p.hasDefects !== true,
    goodBox: p.boxCondition === "good_condition",
    name: String(t.name ?? ""),
  };
  // The two totals GOAT gives must agree: the first one is what the page sends when it pays.
  if (!/^\d+$/.test(d.number) || !(d.totalCents > 0) || d.totalCents !== Number(o.finalPriceCents) || !(d.itemCents > 0) || !d.size || !(d.goatId > 0)) return null;
  return d;
}

export const AT_A_LOSS = "à perte";

export type Wanted = { goatId: number; sizeUs: string; saleChf: number | null; channel: SaleChannel; /** Waiting for 3 days or more: a small loss is accepted. */ stuck?: boolean };
export type Limits = { addressId: number; spentTodayChf: number; model: GoatCostModel; /** A person's own limit for this pair. */ maxChf?: number | null };

/** What the pair costs once here: GOAT's total (shipping in it), the card's exchange fee, Swiss VAT, average import fee. */
export function draftCostChf(d: Pick<GoatDraft, "totalCents">, m: GoatCostModel): number {
  const usd = d.totalCents / 100;
  return Math.round((goatAllInChf(usd, { ...m, shipUsd: 0 }) + usd * m.usdChf * cardFxRate()) * 100) / 100;
}

/** Why this order must not be paid, in the words of the phone; null when it may be. */
export function draftProblem(d: GoatDraft, want: Wanted, l: Limits): string | null {
  if (d.status !== "pending") return `commande GOAT déjà « ${d.status} »`;
  if (d.goatId !== want.goatId) return `autre produit chez GOAT (${d.name})`;
  if (d.size !== normGoatSize(want.sizeUs)) return `autre taille chez GOAT (US ${d.size} au lieu de ${want.sizeUs})`;
  if (!d.isNew || !d.goodBox) return "paire pas neuve ou boîte abîmée";
  if (d.addressId !== l.addressId) return "l'adresse de livraison n'est pas celle du dépôt";
  const cost = draftCostChf(d, l.model);
  if (cost > PAIR_CAP_CHF) return `${Math.round(cost)} CHF, au-dessus du plafond de ${PAIR_CAP_CHF} CHF par paire`;
  if (l.maxChf != null && cost > l.maxChf) return `${Math.round(cost)} CHF, au-dessus de la limite donnée (${l.maxChf} CHF)`;
  if (l.spentTodayChf + cost > DAY_CAP_CHF) return `plafond de ${DAY_CAP_CHF} CHF par jour atteint (${Math.round(l.spentTodayChf)} CHF déjà dépensés)`;
  // A person gave the price they accept for this pair: it replaces the loss rule, never the two caps above.
  if (l.maxChf != null) return null;
  if (!(want.saleChf && want.saleChf > 0)) return "prix de vente inconnu";
  const purchase = purchaseCost({ supplierKey: "goat", priceChf: cost });
  const margin = purchase ? netMargin({ channel: want.channel, saleChf: want.saleChf, purchase }) : null;
  if (!margin || margin.marginChf < (want.stuck ? -smallLossChf(want.saleChf) : 0)) return `${AT_A_LOSS} : ${Math.round(cost)} CHF tout compris pour une vente à ${Math.round(want.saleChf)} CHF`;
  return null;
}

const json = (body: string | null): Record<string, unknown> => {
  try {
    return obj(JSON.parse(body ?? ""));
  } catch {
    return {};
  }
};

/** What the page may send to GOAT besides paying: nothing that changes the address, the card or the order. */
export function mayWrite(method: string, path: string, body: string | null): boolean {
  const b = json(body);
  const only = (o: Record<string, unknown>, key: string, value: unknown) => Object.keys(o).length === 1 && o[key] === value;
  if (method === "POST" && path === "/web-api/v1/convert_size") return true;
  if (method === "POST" && path === "/checkout-api/v1/payments_availability/list_available_payment_methods") return true;
  if (method === "PUT" && path === "/checkout-api/v1/currencies/set_preferred_currency") return only(b, "currency", "USD");
  if (method === "POST" && path === "/checkout-api/v1/region_preferences") return b.country === "CH";
  if (method === "PUT" && /^\/checkout-api\/v1\/orders\/\d+$/.test(path)) return Object.keys(b).length === 1 && only(obj(b.order), "updateCurrency", true);
  return false;
}

/**
 * The only door a payment goes through: this order, this total, once. A second time only when the bank asked for a
 * confirmation and the request carries its proof.
 */
export function payGate(number: string, totalCents: number) {
  let passed = 0;
  let bank = false;
  return {
    /** How many payment requests have left the browser. 0: nothing can have been paid. */
    passed: () => passed,
    bankAsked: () => void (bank = true),
    allow(method: string, path: string, body: string | null): boolean {
      const b = json(body);
      if (method !== "PUT" || path !== `/checkout-api/v1/orders/${number}/buy/card` || b.finalPriceCents !== totalCents) return false;
      if (passed === 0 ? b.paymentIntentId : !(passed === 1 && bank && b.paymentIntentId)) return false;
      passed += 1;
      return true;
    },
  };
}
export type PayGate = ReturnType<typeof payGate>;
export const isPayPath = (path: string): boolean => /\/buy(\/|$)/.test(path);

export type PayAnswer = { kind: "paid" } | { kind: "bank" } | { kind: "refused"; reason: string } | { kind: "unknown"; reason: string };

/** What GOAT answered to the payment. Anything that is not a clear yes or a clear no is « unknown »: a person looks. */
export function readPayAnswer(status: number, body: string): PayAnswer {
  if (status >= 200 && status < 300) return { kind: "paid" };
  const b = json(body);
  if (b.error_code === "three_d_secure_required") return { kind: "bank" };
  const said = String(b.message ?? (Array.isArray(b.messages) ? b.messages[0] : "") ?? "").slice(0, 160);
  if (/billing verification/i.test(said)) return { kind: "refused", reason: "GOAT demande le code au dos de la carte" };
  if (status >= 400 && status < 500 && status !== 408 && status !== 409) return { kind: "refused", reason: `GOAT refuse : ${said || `réponse ${status}`}` };
  return { kind: "unknown", reason: `réponse ${status} de GOAT${said ? ` : ${said}` : ""}` };
}
