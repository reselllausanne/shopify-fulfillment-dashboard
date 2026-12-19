/**
 * Pure rules of the "unbuyable pair" refund (docs/ops/unbuyable-refund.md).
 *
 * A Shopify pair whose StockX buy was cancelled and that nobody can buy again (no seller at that size) is
 * refunded by itself after a wait, and the customer is told. Everything a person has to weigh (a seller exists
 * but above the price cap, a missing size, a person already on the order, a line of several pairs) is left to
 * the SAV: the rule only acts where the answer is always the same.
 */

export type UnbuyableMode = "off" | "dry" | "live";

export type UnbuyableConfig = {
  mode: UnbuyableMode;
  /** Days between the "we are looking for another seller" mail and the refund. */
  afterDays: number;
  /** Refunds made in one pass at most (a first run on a backlog must not empty the queue at once). */
  maxPerPass: number;
  /** The buyer's "no seller" answer must be this fresh (hours): a seller may have come back since. */
  verdictMaxAgeHours: number;
};

const num = (raw: string | undefined, fallback: number, min: number, max: number): number => {
  const n = Number(String(raw ?? "").trim());
  return Number.isFinite(n) && String(raw ?? "").trim() !== "" ? Math.min(max, Math.max(min, n)) : fallback;
};

/** UNBUYABLE_REFUND = dry | live (anything else: off, nothing starts). */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): UnbuyableConfig {
  const raw = String(env.UNBUYABLE_REFUND ?? "").trim().toLowerCase();
  return {
    mode: raw === "live" ? "live" : raw === "dry" ? "dry" : "off",
    afterDays: num(env.UNBUYABLE_REFUND_AFTER_DAYS, 7, 1, 60),
    maxPerPass: Math.round(num(env.UNBUYABLE_REFUND_MAX, 5, 1, 50)),
    verdictMaxAgeHours: num(env.UNBUYABLE_VERDICT_MAX_AGE_H, 72, 1, 24 * 14),
  };
}

export type UnbuyableFacts = {
  now: Date;
  channel: string;
  unitState: string;
  /** Other open pairs on the same Shopify line: the refund takes the whole line, so more than one is for a person. */
  pairsOnLine: number;
  /** The Shopify order as the shop table has it. */
  orderOpen: boolean;
  /** An open question to the owner or an open SAV task on this order: a person is on it. */
  personOnIt: boolean;
  /** Last time a person pressed "Client prévenu" on this order (LATE_HANDLED): the rule waits that long. */
  handledAt?: Date | null;
  /** The buyer's last answer for this cancelled buy (rebuy sweep), null when it has not looked yet. */
  verdict: { status: string; reason: string | null; decidedAt: Date } | null;
  /** When the customer got the "seller did not ship, we are looking for another" mail, null if never sent. */
  cancelMailSentAt: Date | null;
};

export type UnbuyableDecision =
  | { act: "REFUND"; dueAt: Date }
  | { act: "WAIT"; reason: string; dueAt?: Date }
  | { act: "PERSON"; reason: string }
  | { act: "SKIP"; reason: string };

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Same as LATE_HANDLED_DAYS (lib/sav/late.ts): "Client prévenu" hides the pair that long, and pauses the refund. */
export const HANDLED_PAUSE_DAYS = 7;

/** Pure: what the rule does with one cancelled pair right now. Order of the checks is the order of the story. */
export function decideUnbuyable(f: UnbuyableFacts, cfg: Pick<UnbuyableConfig, "afterDays" | "verdictMaxAgeHours">): UnbuyableDecision {
  if (f.channel !== "SHOPIFY") return { act: "SKIP", reason: "Pas une commande de la boutique." };
  if (f.unitState !== "ORDERED") return { act: "SKIP", reason: "La paire n'est plus à acheter." };
  if (!f.orderOpen) return { act: "SKIP", reason: "La commande n'est pas dans un état à rembourser (annulée, remboursée ou non payée)." };
  if (f.pairsOnLine > 1) return { act: "PERSON", reason: "Ligne de plusieurs paires : à rembourser à la main." };
  if (f.personOnIt) return { act: "PERSON", reason: "Une question ou une tâche SAV est ouverte sur cette commande." };

  if (f.handledAt) {
    const until = new Date(f.handledAt.getTime() + HANDLED_PAUSE_DAYS * DAY);
    if (f.now.getTime() < until.getTime()) return { act: "WAIT", reason: "Un humain a traité ce retard (« Client prévenu ») : la règle attend.", dueAt: until };
  }

  const v = f.verdict;
  if (!v) return { act: "WAIT", reason: "L'acheteur n'a pas encore regardé cette paire." };
  if (v.status === "too_expensive") return { act: "PERSON", reason: "Un vendeur existe mais au-dessus du plafond de prix : décision de prix." };
  if (v.status !== "no_sellers") return { act: "PERSON", reason: `Rachat bloqué (${v.reason ?? v.status}) : à regarder.` };
  if (f.now.getTime() - v.decidedAt.getTime() > cfg.verdictMaxAgeHours * HOUR) {
    return { act: "WAIT", reason: "La dernière réponse « plus de vendeur » est trop ancienne : un vendeur a pu revenir." };
  }

  // The customer was promised "new date or refund": the clock starts at that mail, and no refund without it.
  if (!f.cancelMailSentAt) return { act: "PERSON", reason: "Le client n'a pas reçu le mail « on cherche un autre vendeur »." };
  const dueAt = new Date(f.cancelMailSentAt.getTime() + cfg.afterDays * DAY);
  if (f.now.getTime() < dueAt.getTime()) return { act: "WAIT", reason: "Délai de recherche en cours.", dueAt };
  return { act: "REFUND", dueAt };
}
