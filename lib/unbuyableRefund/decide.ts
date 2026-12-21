/**
 * Pure rules of the "unbuyable pair" refund (docs/ops/unbuyable-refund.md). Théo, 2026-12-19: a pair whose StockX
 * buy was cancelled and that nothing is linked to again by the deadline is refunded by itself, with one mail and a
 * 10 % code. The SAV does not handle these; the only care is that the SAV and the machine never both act.
 */

export type UnbuyableMode = "off" | "dry" | "live";

export type UnbuyableConfig = {
  mode: UnbuyableMode;
  /** Days between the "we are looking for another seller" mail and the refund. */
  afterDays: number;
  /** Refunds made in one pass at most. */
  maxPerPass: number;
  /**
   * Orders placed before this day are never refunded by themselves (a person handles them): Théo, 2026-12-21, the
   * automatic refund starts with that day's orders. Null = every order.
   */
  ordersSince?: Date | null;
};

/** Théo, 2026-12-21: 7 days to find another seller (goal: back to 5 once a person buys elsewhere every day). */
export const DEFAULT_AFTER_DAYS = 7;
const DAY = 86_400_000;
/** How long after a start the buyer has to look again before a refund. */
export const BUYER_GRACE_MS = DAY;

const num = (raw: string | undefined, fallback: number, min: number, max: number): number => {
  const s = String(raw ?? "").trim();
  const n = Number(s);
  return s !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** On by default. UNBUYABLE_REFUND=off (or 0 / false) stops it; =dry only reports. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): UnbuyableConfig {
  const raw = String(env.UNBUYABLE_REFUND ?? "").trim().toLowerCase();
  return {
    mode: ["off", "0", "false", "no"].includes(raw) ? "off" : raw === "dry" ? "dry" : "live",
    afterDays: num(env.UNBUYABLE_REFUND_AFTER_DAYS, DEFAULT_AFTER_DAYS, 1, 60),
    maxPerPass: Math.round(num(env.UNBUYABLE_REFUND_MAX, 5, 1, 50)),
    ordersSince: zurichDay(env.UNBUYABLE_REFUND_ORDERS_SINCE),
  };
}

/** "2026-12-21" → that day's midnight in Zurich (winter time, the rule's season); anything else → null. */
export function zurichDay(raw: string | undefined): Date | null {
  const s = String(raw ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00+01:00`);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** Pure: when a pair whose customer got the "looking for another seller" mail at `mailAt` is refunded. */
export function autoRefundDue(mailAt: Date, afterDays: number = configFromEnv().afterDays): Date {
  return new Date(mailAt.getTime() + afterDays * DAY);
}

export type UnbuyableFacts = {
  now: Date;
  channel: string;
  unitState: string;
  /** The Shopify order is paid and not cancelled. */
  orderOpen: boolean;
  /** Open pairs on the same Shopify line: the refund takes the whole line, so more than one is for a person. */
  pairsOnLine: number;
  /** A purchase is linked to the line again (new StockX buy, GOAT, manual link, own stock). */
  linked: boolean;
  /** The buyer is checking out this line right now (or just did): never refund under its feet. */
  buyInProgress: boolean;
  /** A question to Théo is open about this very pair. */
  questionOnPair: boolean;
  /** When the customer got the "seller did not ship, we are looking for another" mail; null if never. */
  cancelMailSentAt: Date | null;
  /** A purchase link exists to write to the customer from (the mail system works per OrderMatch). */
  canMail: boolean;
  /** Last time the buyer looked at this order (any verdict), null if never. */
  buyerLookedAt?: Date | null;
  /** When this code started (deploy): the buyer gets a look with the rules of this version before any refund. */
  since?: Date | null;
  /** When the customer ordered (the order book unit). */
  orderedAt?: Date | null;
  /** A shop elsewhere sells it, delivers to CH/FR, within the 10 % loss (lib/unbuyableRefund/elsewhere.ts). */
  foundElsewhere?: { seller: string; priceChf: number; shipChf: number | null; where: "CH" | "FR" } | null;
};

export type UnbuyableDecision =
  | { act: "REFUND"; dueAt: Date }
  | { act: "MAIL_FIRST"; dueAt: Date }
  | { act: "WAIT"; reason: string; dueAt?: Date }
  | { act: "PERSON"; reason: string }
  | { act: "SKIP"; reason: string };

/** Pure: what the rule does with one cancelled pair right now. */
export function decideUnbuyable(f: UnbuyableFacts, cfg: Pick<UnbuyableConfig, "afterDays" | "ordersSince">): UnbuyableDecision {
  if (f.channel !== "SHOPIFY") return { act: "SKIP", reason: "Pas une commande de la boutique." };
  if (f.unitState !== "ORDERED") return { act: "SKIP", reason: "La paire n'est plus à acheter." };
  if (!f.orderOpen) return { act: "SKIP", reason: "Commande annulée, remboursée ou non payée." };
  if (f.linked) return { act: "SKIP", reason: "Un achat est de nouveau lié à cette paire." };
  if (f.pairsOnLine > 1) return { act: "PERSON", reason: "Ligne de plusieurs paires : à rembourser à la main." };
  if (f.buyInProgress) return { act: "WAIT", reason: "Rachat en cours." };
  if (f.questionOnPair) return { act: "WAIT", reason: "Une question à Théo est ouverte sur cette paire." };
  // The customer is always told first ("we are looking for another seller"); the clock starts at that mail.
  if (!f.cancelMailSentAt) {
    return f.canMail
      ? { act: "MAIL_FIRST", dueAt: autoRefundDue(f.now, cfg.afterDays) }
      : { act: "PERSON", reason: "Aucun achat StockX lié : impossible d'écrire le mail automatique." };
  }
  // Found in a shop elsewhere: a person buys it; no refund while that offer stands.
  if (f.foundElsewhere) {
    const e = f.foundElsewhere;
    const ship = e.shipChf != null ? ` + port ${Math.round(e.shipChf)} CHF` : "";
    return { act: "PERSON", reason: `Trouvée ailleurs : ${e.seller}, ≈ ${Math.round(e.priceChf)} CHF${ship}, livre ${e.where === "CH" ? "en Suisse" : "en France"}. L'acheter et lier l'achat : pas de remboursement tant que cette offre existe.` };
  }
  const dueAt = autoRefundDue(f.cancelMailSentAt, cfg.afterDays);
  if (f.now.getTime() < dueAt.getTime()) return { act: "WAIT", reason: "Recherche d'un autre vendeur.", dueAt };
  // After a deploy the buyer may buy what it refused before (10 % loss allowed since 2026-12-19): it gets one look
  // with the new rules, up to a day; a buyer that does not run at all does not block the refund longer than that.
  if (f.since && f.buyerLookedAt && f.buyerLookedAt.getTime() < f.since.getTime() && f.now.getTime() - f.since.getTime() < BUYER_GRACE_MS) {
    return { act: "WAIT", reason: "L'acheteur repasse d'abord avec ses règles à jour (perte jusqu'à 10 %).", dueAt: new Date(f.since.getTime() + BUYER_GRACE_MS) };
  }
  if (cfg.ordersSince && (!f.orderedAt || f.orderedAt.getTime() < cfg.ordersSince.getTime())) {
    return { act: "PERSON", reason: "Commande d'avant le remboursement automatique : à racheter ailleurs ou rembourser à la main." };
  }
  return { act: "REFUND", dueAt };
}
