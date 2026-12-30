/**
 * Single per-line state function for the ops console (docs/OPS-CONSOLE-SPEC.md §0.4, §0.10 B/C/F).
 *
 * Pure: takes what the database knows about one sellable unit (last buyer verdict, StockX link,
 * shipping) and answers two questions: what state is the line in, and does a human have to do
 * something about it. Every threshold of §0.10 F lives here so it can be unit-tested.
 *
 * Channels share one function. Only the facts differ (Shopify line vs Galaxus unit).
 */

import { isRegionRefusedDetail } from "@/lib/stockxAutoCheckout/chooseLane";

export type OpsChannel = "shopify" | "galaxus_dd" | "galaxus_wh";

export type OpsTaskType =
  | "to_buy"
  | "buyer_refused"
  | "underwater"
  | "unbuyable"
  | "buy_cancelled"
  | "held"
  | "missing_tracking"
  | "delayed";

export type OpsLineState =
  | "to_buy"
  | "bought"
  | "in_transit"
  | "shipped"
  | "cancelled"
  | "blocked";

export type OpsSeverity = "urgent" | "normal" | "low";
export type OpsRole = "owner" | "sav" | "logistics";

export type LastVerdict = {
  status: string;
  reason: string | null;
  detail: string | null;
  source: string;
  decidedAt: number;
  sellChf: number | null;
  liveLanes: Record<string, number> | null;
  cheapestChf: number | null;
  chosenLane: string | null;
  stockxOrderNumber: string | null;
};

export type LinkFacts = {
  stockxOrderNumber: string | null;
  status: string | null;
  purchasedAt: number | null;
  awb: string | null;
  /** Latest promised delivery (StockX ETA end). */
  etaEnd: number | null;
  checkoutType: string | null;
  cancelled: boolean;
};

export type LineFacts = {
  channel: OpsChannel;
  lineKey: string;
  express: boolean;
  /** Order paid / placed. */
  orderCreatedAt: number;
  sellChf: number | null;
  lastVerdict: LastVerdict | null;
  /** Rebuy sweep verdict for a cancelled link (`…:rebuy:<id>`), if any. */
  rebuyVerdict: LastVerdict | null;
  link: LinkFacts | null;
  /** Shipped to the customer (Galaxus DELR / warehouse mark / Shopify fulfilment). */
  shipped: boolean;
  /** Served by our own stock or another supplier: closed, never a buyer task. */
  servedElsewhere: boolean;
  /** Warehouse orders are only in the buyer queue behind a flag. */
  warehouseInQueue: boolean;
};

export type TaskNumbers = {
  sellChf: number | null;
  bestBuyChf: number | null;
  bestLane: string | null;
  /** (sell - bestBuy) / sell, in %. Negative = loss. */
  gapPct: number | null;
  liveLanes: Record<string, number> | null;
  checkedAt: number | null;
};

export type OpsAction = "release" | "accept_cap" | "hold" | "open_sav" | "link_manual";

export type OpsTaskDraft = {
  type: OpsTaskType;
  reason: string;
  severity: OpsSeverity;
  ownerRole: OpsRole;
  slaHours: number;
  ageHours: number;
  cause: string;
  explanation: string;
  suggestedAction: string;
  actions: OpsAction[];
  numbers: TaskNumbers;
  /** Queue rank per §0.10 D (lower first). */
  rank: number;
};

export type LineDecision = { state: OpsLineState; task: OpsTaskDraft | null };

const H = 3_600_000;
const DAY = 24 * H;

/** §F thresholds. */
export const THRESHOLDS = {
  /** Never-tried express line: system alert after 2 h. */
  neverTriedExpressMs: 2 * H,
  /** Never-tried standard / Galaxus line: 24 h. */
  neverTriedMs: 24 * H,
  /** Lines younger than this stay out of the queue (§0.5), except express. */
  youngLineMs: 24 * H,
  /** `no_sellers` older than this with nothing found elsewhere → SAV. */
  unbuyableAfterMs: 48 * H,
  /** Bought, no tracking number after this → logistics. */
  missingTrackingMs: 72 * H,
  /** Express buy promised later than this many business days → delayed. */
  slowEtaBusinessDays: 5,
  /** Loss above this needs the owner to accept the cap. */
  ownerLossPct: 10,
  /** A verdict older than this no longer explains anything: re-tried soon anyway. */
  staleVerdictMs: 7 * DAY,
  /** An ETA passed longer ago than this is a stale StockX status, not a delay anyone can act on. */
  delayedWindowMs: 21 * DAY,
} as const;

const NON_DELAYABLE = /CANCEL|REFUND|DELIVER|COMPLET|RECEIV|LOCAL|MANUAL/;
const CANCELLED = /CANCEL|REFUND/;

export const LANE_LABEL: Record<string, string> = {
  STANDARD: "standard",
  EXPRESS: "express",
  EXPEDITED: "expédié rapide",
};

function laneLabel(lane: string | null | undefined): string {
  if (!lane) return "";
  return LANE_LABEL[String(lane).toUpperCase()] ?? String(lane).toLowerCase();
}

export function cheapestOf(lanes: Record<string, number> | null | undefined): { lane: string; chf: number } | null {
  if (!lanes) return null;
  let best: { lane: string; chf: number } | null = null;
  for (const [lane, chf] of Object.entries(lanes)) {
    if (typeof chf !== "number" || !Number.isFinite(chf)) continue;
    if (!best || chf < best.chf) best = { lane, chf };
  }
  return best;
}

export function gapPct(sellChf: number | null, buyChf: number | null): number | null {
  if (sellChf == null || buyChf == null || !(sellChf > 0)) return null;
  return Math.round(((sellChf - buyChf) / sellChf) * 1000) / 10;
}

function numbersFrom(v: LastVerdict | null, sellChf: number | null): TaskNumbers {
  const best = v ? cheapestOf(v.liveLanes) : null;
  const bestBuy = best?.chf ?? v?.cheapestChf ?? null;
  const sell = sellChf ?? v?.sellChf ?? null;
  return {
    sellChf: sell,
    bestBuyChf: bestBuy,
    bestLane: best?.lane ?? v?.chosenLane ?? null,
    gapPct: gapPct(sell, bestBuy),
    liveLanes: v?.liveLanes ?? null,
    checkedAt: v?.decidedAt ?? null,
  };
}

export function businessDaysBetween(from: number, to: number): number {
  if (to <= from) return 0;
  let n = 0;
  const d = new Date(from);
  d.setUTCHours(12, 0, 0, 0);
  const end = new Date(to);
  end.setUTCHours(12, 0, 0, 0);
  while (d.getTime() < end.getTime()) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) n += 1;
  }
  return n;
}

const chf = (n: number | null | undefined) => (n == null ? "—" : `${Math.round(n)} CHF`);
const hours = (ms: number) => Math.max(0, Math.round(ms / H));
const ageText = (ms: number) => (ms < 48 * H ? `${hours(ms)} h` : `${Math.round(ms / DAY)} j`);

function rankFor(f: LineFacts, type: OpsTaskType): number {
  if (type === "delayed" || type === "missing_tracking" || type === "held") return 5;
  if (f.channel === "shopify") return f.express || type === "buy_cancelled" ? 1 : 2;
  return f.channel === "galaxus_dd" ? 3 : 4;
}

const REASON_FR: Record<string, string> = {
  no_slug: "Produit introuvable sur StockX (SKU sans correspondance)",
  qty_gt_1: "Plusieurs unités commandées, une seule achetée automatiquement",
  abroad_by_hand: "Livraison à l'étranger : achat à faire à la main",
  exchange_by_hand: "Échange, moins cher ailleurs : achat à faire à la main",
  no_size: "Taille absente sur la ligne",
  no_sku_or_size: "SKU ou taille absents",
  size_us_map: "Conversion de taille impossible",
  size_grid: "Taille absente de la grille StockX",
  slug: "Produit introuvable sur StockX",
  slug_unresolved: "Produit introuvable sur StockX",
  size_conflict: "Taille du code-barres différente de la taille vendue",
  prebuy_dedupe: "Achat possible déjà fait, non lié",
  inflight_possible_buy: "Achat possible non lié : vérifier le compte StockX",
  paid_no_number: "Payé sans numéro de commande",
  payment_declined: "Carte refusée",
  card_declined: "Carte refusée",
  non_stockx: "Article jamais acheté sur StockX",
  not_stockx: "Article jamais acheté sur StockX",
  window: "Annulation hors fenêtre de rachat (60 j)",
  fulfilled: "Ligne déjà expédiée",
  oos_no_ask: "Aucune offre à cette taille",
  margin: "Au-dessus de la perte acceptée",
  margin_abort: "Au-dessus de la perte acceptée",
  cap: "Au-dessus du plafond de la ligne",
  goat_cheaper: "Vendue au prix GOAT : à acheter sur GOAT",
};

function reasonText(reason: string | null): string {
  if (!reason) return "";
  const r = reason.replace(/^rebuy_/, "");
  if (REASON_FR[r]) return REASON_FR[r];
  if (r.startsWith("max_attempts")) return "Trop d'échecs de page, mise de côté";
  return r.replace(/_/g, " ");
}

/**
 * The function. `now` is injected for tests.
 */
export function decideLine(f: LineFacts, now: number): LineDecision {
  const age = now - f.orderCreatedAt;
  const v = f.lastVerdict;
  const link = f.link && !f.link.cancelled ? f.link : null;

  if (f.shipped) return { state: "shipped", task: null };
  if (f.servedElsewhere) return { state: "bought", task: null };

  // Linked to a live StockX buy: bought. Only tracking / delay can open a task.
  if (link) {
    const status = String(link.status ?? "").toUpperCase();
    if (NON_DELAYABLE.test(status) && !CANCELLED.test(status)) return { state: "in_transit", task: null };
    const purchasedAt = link.purchasedAt ?? v?.decidedAt ?? null;
    if (link.etaEnd != null && link.etaEnd < now && now - link.etaEnd <= THRESHOLDS.delayedWindowMs) {
      const lateMs = now - link.etaEnd;
      return {
        state: "blocked",
        task: {
          type: "delayed",
          reason: "eta_passed",
          severity: lateMs > 3 * DAY ? "urgent" : "normal",
          ownerRole: "sav",
          slaHours: 24,
          ageHours: hours(lateMs),
          cause: `Promis le ${new Date(link.etaEnd).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit" })}, toujours pas arrivé`,
          explanation: `Achat StockX ${link.stockxOrderNumber ?? ""} en retard de ${ageText(lateMs)} sur la date promise. Prévenir le client avec le modèle retard, ou proposer l'annulation si l'échéance client est dépassée.`,
          suggestedAction: "Prévenir le client du retard",
          actions: ["open_sav"],
          numbers: numbersFrom(v, f.sellChf),
          rank: rankFor(f, "delayed"),
        },
      };
    }
    if (purchasedAt != null && link.etaEnd != null && String(link.checkoutType ?? "").toUpperCase() === "EXPRESS") {
      const bd = businessDaysBetween(purchasedAt, link.etaEnd);
      if (bd > THRESHOLDS.slowEtaBusinessDays) {
        return {
          state: "blocked",
          task: {
            type: "delayed",
            reason: "express_slow_eta",
            severity: "normal",
            ownerRole: "sav",
            slaHours: 24,
            ageHours: hours(now - purchasedAt),
            cause: `Express promis dans ${bd} jours ouvrés`,
            explanation: `Le client a payé l'express mais StockX promet ${bd} jours ouvrés. Prévenir le client ou annuler et racheter sur une lane plus rapide.`,
            suggestedAction: "Prévenir le client du retard",
            actions: ["open_sav"],
            numbers: numbersFrom(v, f.sellChf),
            rank: rankFor(f, "delayed"),
          },
        };
      }
    }
    if (link.etaEnd != null && link.etaEnd < now) return { state: "in_transit", task: null }; // stale status, see delayedWindowMs
    if (!link.awb && purchasedAt != null && now - purchasedAt >= THRESHOLDS.missingTrackingMs && now - purchasedAt < 30 * DAY) {
      const since = now - purchasedAt;
      return {
        state: "blocked",
        task: {
          type: "missing_tracking",
          reason: "no_awb",
          severity: since > 7 * DAY ? "urgent" : "normal",
          ownerRole: "logistics",
          slaHours: 24,
          ageHours: hours(since),
          cause: `Acheté il y a ${ageText(since)}, pas de n° de suivi`,
          explanation: `Achat StockX ${link.stockxOrderNumber ?? ""} confirmé mais aucun suivi reçu. StockX met souvent 3 à 5 jours ; au-delà, relancer la synchronisation puis StockX.`,
          suggestedAction: "Relancer la synchronisation du suivi",
          actions: [],
          numbers: numbersFrom(v, f.sellChf),
          rank: rankFor(f, "missing_tracking"),
        },
      };
    }
    return { state: "bought", task: null };
  }

  // Cancelled StockX buy, line still open: the rebuy sweep owns it. Explain where it stands.
  if (f.link?.cancelled) {
    const rv = f.rebuyVerdict;
    const refused = rv && rv.status !== "bought" && rv.status !== "done";
    const reason = refused ? String(rv.reason ?? "").replace(/^rebuy_/, "") : "pending";
    const numbers = numbersFrom(rv ?? v, f.sellChf);
    const text =
      reason === "pending"
        ? "Rachat automatique en attente (balayage toutes les 15 min)."
        : reason === "window"
          ? "Rachat impossible : annulation hors fenêtre de 60 jours. La SAV doit décider."
          : `Rachat refusé : ${reasonText(reason)}${numbers.bestBuyChf != null ? ` (meilleur achat ${chf(numbers.bestBuyChf)} ${laneLabel(numbers.bestLane)})` : ""}.`;
    return {
      state: "blocked",
      task: {
        type: "buy_cancelled",
        reason: reason === "pending" ? "rebuy_pending" : `rebuy_${reason}`,
        severity: reason === "pending" ? "normal" : "urgent",
        ownerRole: "sav",
        slaHours: 24,
        ageHours: hours(age),
        cause: `Fournisseur a annulé ${f.link.stockxOrderNumber ?? "l'achat"}`,
        explanation: `${text} Client prévenu par mail automatique ; sans achat lié 5 jours après ce mail, remboursement + mail + code 10 % automatiques.`,
        suggestedAction: reason === "pending" ? "Attendre le rachat automatique" : reason === "window" || reason === "no_slug" ? "Voir avec le client" : "Forcer le rachat",
        actions: reason === "pending" ? ["hold"] : ["release", "accept_cap", "open_sav", "link_manual"],
        numbers,
        rank: rankFor(f, "buy_cancelled"),
      },
    };
  }

  // No link. What did the buyer last say?
  if (v && (v.status === "bought" || v.status === "done")) return { state: "bought", task: null };

  if (!v || v.status === "released" || now - v.decidedAt > THRESHOLDS.staleVerdictMs) {
    const limit = f.express ? THRESHOLDS.neverTriedExpressMs : THRESHOLDS.neverTriedMs;
    const since = v ? now - v.decidedAt : age;
    if (since < limit) return { state: "to_buy", task: null };
    const why =
      f.channel === "galaxus_wh" && !f.warehouseInQueue
        ? "Commande entrepôt : hors file du buyer (drapeau entrepôt éteint, achat seulement par liste forcée)."
        : v
          ? "Relancée à la main, le buyer ne l'a pas encore reprise : buyer arrêté, plafond atteint ou session morte."
          : "Aucune tentative enregistrée : buyer arrêté (carte, plafond, session morte) ou ligne jamais entrée dans la file.";
    return {
      state: "to_buy",
      task: {
        type: "to_buy",
        reason: f.channel === "galaxus_wh" && !f.warehouseInQueue ? "warehouse_out_of_queue" : "never_tried",
        severity: f.express ? "urgent" : "low",
        ownerRole: "owner",
        slaHours: hours(limit),
        ageHours: hours(since),
        cause: `Jamais tenté depuis ${ageText(since)}`,
        explanation: `${why} Alerte système, pas une tâche employé.`,
        suggestedAction: "Vérifier le buyer",
        actions: ["release"],
        numbers: numbersFrom(v, f.sellChf),
        rank: rankFor(f, "to_buy"),
      },
    };
  }

  const numbers = numbersFrom(v, f.sellChf);
  const sinceVerdict = now - v.decidedAt;
  const common = { ageHours: hours(age), numbers } as const;

  switch (v.status) {
    case "held":
      return {
        state: "blocked",
        task: {
          type: "held",
          reason: v.reason ?? "manual_hold",
          severity: "low",
          ownerRole: "owner",
          slaHours: 24 * 7,
          cause: `Mis en attente : ${String(v.detail ?? v.reason ?? "").replace(/^manual_hold:/, "") || "sans motif"}`,
          explanation: "Un humain a bloqué cet achat (par exemple achat sur GOAT à la main). Le buyer ne la reprendra qu'après « Relancer l'achat ».",
          suggestedAction: "Relancer l'achat",
          actions: ["release", "link_manual"],
          rank: rankFor(f, "held"),
          ...common,
        },
      };
    case "too_expensive": {
      const loss = numbers.gapPct != null && numbers.gapPct < 0 ? -numbers.gapPct : null;
      const underwater = numbers.sellChf != null && numbers.bestBuyChf != null && numbers.bestBuyChf > numbers.sellChf;
      const lane = laneLabel(numbers.bestLane);
      const cause =
        numbers.bestBuyChf != null
          ? `Trop cher : vente ${chf(numbers.sellChf)}, meilleur achat ${chf(numbers.bestBuyChf)}${lane ? ` (${lane})` : ""}${numbers.gapPct != null ? `, ${numbers.gapPct > 0 ? "+" : ""}${numbers.gapPct} %` : ""}`
          : `Trop cher : ${reasonText(v.reason)}`;
      return {
        state: "blocked",
        task: {
          type: underwater ? "underwater" : "buyer_refused",
          reason: v.reason ?? "margin",
          severity: underwater ? "urgent" : f.express ? "urgent" : "normal",
          ownerRole: underwater ? "sav" : loss != null && loss > THRESHOLDS.ownerLossPct ? "owner" : "sav",
          slaHours: f.express ? 12 : 48,
          cause,
          explanation: underwater
            ? `Le prix d'achat live dépasse le prix de vente : la ligne est sous l'eau. Le buyer re-teste toutes les 90 min. Annuler et rembourser (≤ 1 000 CHF), proposer une alternative, ou attendre une baisse.`
            : `${reasonText(v.reason)}. Le buyer re-teste toutes les 90 min avec les prix live. Pour acheter quand même, accepter un plafond${loss != null && loss > THRESHOLDS.ownerLossPct ? " (perte > 10 % : décision admin)" : ""}.`,
          suggestedAction: underwater ? "Voir avec le client" : "Accepter le plafond",
          actions: underwater ? ["open_sav", "accept_cap", "hold"] : ["accept_cap", "open_sav", "hold"],
          rank: rankFor(f, "buyer_refused"),
          ...common,
        },
      };
    }
    case "no_sellers": {
      const old = sinceVerdict >= THRESHOLDS.unbuyableAfterMs || age >= THRESHOLDS.unbuyableAfterMs;
      const region = isRegionRefusedDetail(v.detail);
      return {
        state: "blocked",
        task: {
          type: old ? "unbuyable" : "buyer_refused",
          reason: v.reason ?? "oos_no_ask",
          severity: old || f.express ? "urgent" : "normal",
          ownerRole: "sav",
          slaHours: f.express ? 12 : 48,
          cause: region
            ? `StockX ne vend pas cet article en Suisse, dernière vérification il y a ${ageText(sinceVerdict)}`
            : `Plus en stock chez le fournisseur, dernière vérification il y a ${ageText(sinceVerdict)}`,
          explanation: region
            ? "StockX a des vendeurs mais refuse la vente en Suisse : attendre ne sert à rien. Chercher ailleurs (GOAT, Amazon, boutique) ou proposer une alternative / annulation au client, et retirer l'article de la vente."
            : old
            ? "Aucune offre StockX à cette taille depuis plus de 48 h. Chercher ailleurs (GOAT, Amazon, boutique) ou proposer une alternative / annulation au client."
            : "Aucune offre StockX à cette taille pour l'instant. Le buyer re-teste toutes les 90 min ; si rien ne revient sous 48 h, la ligne passe à la SAV.",
          suggestedAction: old || region ? "Voir avec le client" : "Attendre le re-test automatique",
          actions: old || region ? ["open_sav", "link_manual", "hold"] : ["hold", "link_manual"],
          rank: rankFor(f, "buyer_refused"),
          ...common,
        },
      };
    }
    case "not_stockx":
      return {
        state: "blocked",
        task: {
          type: "unbuyable",
          reason: v.reason ?? "non_stockx",
          severity: "normal",
          ownerRole: "sav",
          slaHours: 48,
          cause: `Pas sur StockX${v.detail ? ` : ${v.detail}` : ""}`,
          explanation: "Article hors catalogue StockX ou en liste « jamais acheter ». À acheter ailleurs puis lier à la main, ou à traiter avec le client.",
          suggestedAction: "Lier un achat manuel",
          actions: ["link_manual", "open_sav"],
          rank: rankFor(f, "buyer_refused"),
          ...common,
        },
      };
    case "needs_review":
    case "parked":
    case "retry":
    default: {
      const r = String(v.reason ?? "");
      const transient = v.status === "retry" || v.status === "parked";
      // The buyer never takes these: a person buys, then links. Starting the buyer again would change nothing.
      const byHand = /_by_hand$/.test(r);
      if (transient && sinceVerdict < 3 * H) return { state: "to_buy", task: null };
      const label = reasonText(r) || (transient ? "Échecs de page répétés" : "À vérifier");
      return {
        state: "blocked",
        task: {
          type: "buyer_refused",
          reason: r || v.status,
          severity: f.express ? "urgent" : /inflight|paid_no_number|prebuy/.test(r) ? "urgent" : "normal",
          ownerRole: /inflight|paid_no_number|prebuy/.test(r) ? "owner" : "sav",
          slaHours: f.express ? 12 : 48,
          cause: label,
          explanation: /inflight|paid_no_number|prebuy/.test(r)
            ? "Le buyer a peut-être payé sans pouvoir lier la commande. Vérifier le compte StockX avant toute relance, sinon double achat."
            : byHand
              ? "L'acheteur automatique n'y touche pas : acheter à la main, puis lier l'achat ici."
              : transient
              ? `La page StockX a échoué ${v.detail ? `(${v.detail})` : "plusieurs fois"}. Relancer une fois ; si cela recommence, lier un achat manuel.`
              : `${label}. Corriger (SKU, taille, slug) puis relancer, ou lier un achat fait à la main.`,
          suggestedAction: /inflight|paid_no_number|prebuy/.test(r) ? "Vérifier le compte StockX" : byHand ? "Lier un achat manuel" : "Relancer l'achat",
          actions: /inflight|paid_no_number|prebuy/.test(r) ? ["link_manual", "release", "hold"] : byHand ? ["link_manual", "hold"] : ["release", "link_manual", "hold"],
          rank: rankFor(f, "buyer_refused"),
          ...common,
        },
      };
    }
  }
}
