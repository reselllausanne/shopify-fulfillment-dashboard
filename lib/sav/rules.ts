/**
 * SAV rules: for one order, what the customer-service person may do herself, what needs the owner's
 * agreement, and what is not possible, each with its reason and its next steps.
 *
 * Pure: no database, no network. The facts come from lib/sav/orderFile.ts (live order + purchase state).
 * Sources of the rules: sav-agent/workspace/SAV.md (playbook), docs/jarvis/memory/decisions.md, and the return
 * rule of 2026-12-20 in lib/sav/returnFees.ts (14 days, card in full with the label paid by the customer, store credit +10 CHF
 * with a free label, EU in full).
 * Every threshold is in SavPolicy so it can be changed in one place.
 */

import { DEFAULT_AFTER_DAYS } from "@/lib/unbuyableRefund/decide";
import { RETURN_FEE_POLICY, quoteReturnRefund, swissDay, type ReturnFeePolicy } from "./returnFees";
import { wholeOrderWithdrawn, type SavReturnFile } from "./returnFiles";

export type LineStage =
  /** Nothing bought for this line yet. */
  | "NOT_BOUGHT"
  /** Bought from the supplier, on its way to us. */
  | "BOUGHT"
  /** Arrived in Switzerland / at our place, not sent to the customer yet. */
  | "ARRIVED"
  /** Served from our own stock, not sent yet. */
  | "IN_STOCK"
  /** Sent to the customer. */
  | "SHIPPED"
  /** The supplier cancelled our purchase: the customer has nothing coming. */
  | "SUPPLIER_CANCELLED"
  /** Removed from the order (refunded / cancelled line). */
  | "REMOVED";

export type SavLine = {
  id: string;
  title: string;
  size: string | null;
  quantity: number;
  /** What the customer paid for one unit, after discounts. */
  unitPrice: number;
  stage: LineStage;
  shippedAt: string | null;
  /** Delivery date, or its estimate (sent + 3 working days), used for the return window. */
  deliveredAt: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  /** Latest delivery estimate of the supplier leg, when known. */
  etaEnd: string | null;
  /** A return already exists for this line (its status), else null. */
  returnStatus: string | null;
  /** Article reference, to find the line again in a return file. */
  sku?: string | null;
  /** Bought with the express delivery option (line attribute `_delivery`). */
  express?: boolean;
  /** What one unit costs in standard delivery today (the variant's price): the express price is the unit price paid. */
  standardUnitPrice?: number | null;
  /**
   * Supplier-cancelled line: the day it is refunded by itself (lib/unbuyableRefund) if nothing is bought again, counted
   * from the "looking for another seller" mail. Null: that mail is not sent yet (it goes out on the next pass).
   */
  autoRefundOn?: string | null;
  /** Ordered before the automatic refund started (UNBUYABLE_REFUND_ORDERS_SINCE): nothing refunds it by itself. */
  noAutoRefund?: boolean;
};

export type SavOrder = {
  name: string;
  createdAt: string;
  currency: string;
  totalPaid: number;
  totalRefunded: number;
  shippingPaid: number;
  /** Delivery cost the shop already refunded (absent: none known). */
  shippingRefunded?: number;
  express: boolean;
  cancelledAt: string | null;
  /** PAID, PARTIALLY_REFUNDED, REFUNDED, PENDING… as the shop says it. */
  financialStatus: string;
  lines: SavLine[];
  /** Delivery country (two letters): an EU customer gets a return refunded in full. */
  shippingCountry?: string | null;
};

export type SavPolicy = {
  returnWindowDays: number;
  /** Return refunded to the card / original payment: this share is kept (none for an EU customer). */
  returnCardFeePercent: number;
  /** Return taken as store credit: this share is added. */
  returnStoreCreditBonusPercent: number;
  /** Return taken as store credit: this flat CHF amount is offered on top (rule of 2026-12-20). */
  returnStoreCreditBonusFlatChf: number;
  /** A goodwill refund up to this amount (and this share of the line) needs no agreement. */
  gestureMaxChf: number;
  gestureMaxPercent: number;
  /**
   * Late order (2026-12-15, Théo): the customer gets back the difference between the express price paid and the
   * standard price, however large; with no such difference (standard order, or same price), this fixed amount.
   */
  lateCompensationFlatChf: number;
  /** After this many working days without shipping, the order is late: cancellation is offered. */
  lateAfterBusinessDays: number;
  /** Same, for an order paid with express delivery. */
  lateAfterBusinessDaysExpress: number;
  /** Sent this many days ago with no delivery: carrier inquiry. */
  lostParcelAfterDays: number;
  refundBankDelay: string;
};

export const DEFAULT_SAV_POLICY: SavPolicy = {
  returnWindowDays: RETURN_FEE_POLICY.windowDays,
  returnCardFeePercent: RETURN_FEE_POLICY.cardFeePercent,
  returnStoreCreditBonusPercent: RETURN_FEE_POLICY.storeCreditBonusPercent,
  returnStoreCreditBonusFlatChf: RETURN_FEE_POLICY.storeCreditBonusFlat,
  gestureMaxChf: 20,
  gestureMaxPercent: 10,
  lateCompensationFlatChf: 20,
  lateAfterBusinessDays: 10,
  lateAfterBusinessDaysExpress: 4,
  lostParcelAfterDays: 10,
  refundBankDelay: "3 à 5 jours ouvrés",
};

/**
 * The SAV decides alone up to this amount refunded per order (Théo, 2026-12-15); above it she asks him with
 * « Demander à Théo ». A lock in every case since 2026-12-26 (« plafond 1k dans tous les cas »): his agreement opens it.
 */
export const SAV_SELF_DECIDE_MAX_CHF = 1000;

/** OK: she does it. ASK: the owner decides. NO: not possible (the reason says what to do instead). */
export type Verdict = "OK" | "ASK" | "NO";

export type ActionId = "CANCEL" | "ADDRESS_CHANGE" | "RETURN" | "GESTURE" | "REFUND_SHIPPING" | "REBUY" | "LOST_PARCEL" | "WRONG_ITEM";

export type Decision = {
  action: ActionId;
  /** The line concerned; null = the whole order. */
  lineId: string | null;
  verdict: Verdict;
  title: string;
  reason: string;
  /** Amount at stake in the order currency (refund, fee, gesture ceiling), when it makes sense. */
  amount: number | null;
  /** What to do, in order. */
  steps: string[];
  /** The same case said for a person who decides alone (settledBySav): the SAV since 2026-12-17. */
  alone?: { reason: string; steps: string[] };
};

/**
 * Théo, 2026-12-26: the SAV settles everything alone, the customer is right by default. While she decides alone
 * (SAV_DECIDES_ALONE, lib/sav/actionRules.ts) the cases marked ASK are hers: shown as possible, in words that tell her
 * what to do, never « demander à Théo ». The amount limit (SAV_SELF_DECIDE_MAX_CHF) stays, checked at the click.
 */
export function settledBySav(assessment: SavAssessment): SavAssessment {
  const decisions = assessment.decisions.map((d) => (d.verdict !== "NO" && d.alone ? { ...d, ...d.alone, verdict: "OK" as const, alone: undefined } : d));
  const rank: Record<Verdict, number> = { OK: 0, ASK: 1, NO: 2 };
  return { ...assessment, decisions: decisions.sort((a, b) => rank[a.verdict] - rank[b.verdict]) };
}

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Working days (Mon–Fri) between two dates. */
export function businessDaysBetween(from: Date, to: Date): number {
  if (to <= from) return 0;
  let days = 0;
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  while (cursor.getTime() < end) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const d = cursor.getUTCDay();
    if (d !== 0 && d !== 6) days += 1;
  }
  return days;
}

export function isOrderLate(order: SavOrder, now: Date, policy: SavPolicy = DEFAULT_SAV_POLICY): boolean {
  const waiting = order.lines.some((l) => !["SHIPPED", "REMOVED"].includes(l.stage));
  if (!waiting || order.cancelledAt) return false;
  const limit = order.express ? policy.lateAfterBusinessDaysExpress : policy.lateAfterBusinessDays;
  return businessDaysBetween(new Date(order.createdAt), now) > limit;
}

const lineLabel = (l: SavLine) => `${l.title}${l.size ? ` (${l.size})` : ""}`;
const lineAmount = (l: SavLine) => round2(l.unitPrice * l.quantity);

function cancelDecision(order: SavOrder, line: SavLine, now: Date, policy: SavPolicy, deadline: Date | null): Decision {
  const base = { action: "CANCEL" as const, lineId: line.id, title: `Annuler et rembourser : ${lineLabel(line)}`, amount: lineAmount(line) };
  const refundSteps = [
    `Annuler la ligne dans Shopify avec remboursement de ${lineAmount(line).toFixed(2)} ${order.currency}.`,
    `Répondre au client : montant, date du jour, délai bancaire de ${policy.refundBankDelay}.`,
  ];
  switch (line.stage) {
    case "REMOVED":
      return { ...base, verdict: "NO", reason: "Cette ligne est déjà annulée ou remboursée.", steps: ["Donner au client le montant et la date du remboursement déjà fait."] };
    case "SHIPPED":
      return { ...base, verdict: "NO", reason: "Le colis est déjà parti : on ne peut plus annuler.", steps: ["Proposer un retour une fois le colis reçu."] };
    case "NOT_BOUGHT":
      return { ...base, verdict: "OK", reason: "Rien n'est encore acheté pour cette ligne : l'annulation ne coûte rien.", steps: refundSteps };
    case "IN_STOCK":
      return {
        ...base,
        verdict: "OK",
        reason: "La paire vient de notre stock et n'est pas partie : elle reste en rayon.",
        steps: [...refundSteps, "Prévenir l'entrepôt si la paire était déjà sortie du rayon (elle apparaît dans « À remettre en place »)."],
      };
    case "SUPPLIER_CANCELLED":
      return {
        ...base,
        verdict: "OK",
        reason: line.noAutoRefund
          ? "L'approvisionnement a échoué et la commande date d'avant le remboursement automatique : rien ne se fera tout seul. Rembourser si le client le demande."
          : `L'approvisionnement a échoué. Remboursement automatique ${autoDay(line)} si rien n'est racheté : seulement si le client demande à être remboursé avant.`,
        steps: ["Annuler ici, une seule fois : le remboursement automatique ne fera alors plus rien (pas de second mail).", ...refundSteps],
      };
    case "BOUGHT":
    case "ARRIVED": {
      const late = isOrderLate(order, now, policy);
      const missesDeadline = deadline !== null && (line.etaEnd === null || new Date(line.etaEnd) > deadline);
      if (late || missesDeadline) {
        return {
          ...base,
          verdict: "OK",
          reason: late ? "La commande est en retard : on propose l'annulation avec remboursement." : "L'article n'arrivera pas avant l'échéance du client : on propose l'annulation avec remboursement.",
          steps: [...refundSteps, "Rien d'autre à faire : la paire achetée entre dans notre stock."],
        };
      }
      return {
        ...base,
        verdict: "ASK",
        reason:
          line.stage === "ARRIVED"
            ? "La paire achetée pour ce client est arrivée et part sous 1 à 2 jours ouvrés : annuler nous laisse la paire sur les bras."
            : "La paire est déjà achetée pour ce client et en route : annuler nous laisse la paire sur les bras.",
        steps: ["Demander l'accord de Théo avant de répondre.", "En attendant : « nous vérifions et revenons vers vous aujourd'hui »."],
        alone: {
          reason: `${line.stage === "ARRIVED" ? "La paire est arrivée chez nous mais pas partie" : "La paire est achetée et en route vers nous"} : l'annulation reste possible, remboursée en entier, sans frais. La paire ira dans notre stock.`,
          steps: [
            "Si le client hésite : proposer d'abord l'avoir (+ 10 CHF) ou l'échange après réception. S'il veut annuler : on annule, sans insister.",
            ...refundSteps,
            "Rien d'autre à faire : la paire achetée entre dans notre stock.",
          ],
        },
      };
    }
  }
}

function addressDecision(order: SavOrder): Decision {
  const base = { action: "ADDRESS_CHANGE" as const, lineId: null, title: "Changer l'adresse de livraison", amount: null };
  const open = order.lines.filter((l) => l.stage !== "REMOVED");
  if (order.cancelledAt || open.length === 0) return { ...base, verdict: "NO", reason: "La commande est annulée.", steps: [] };
  const shipped = open.filter((l) => l.stage === "SHIPPED");
  if (shipped.length === open.length) {
    return {
      ...base,
      verdict: "NO",
      reason: "Tout est déjà parti : l'adresse ne peut plus être changée chez nous.",
      steps: ["Donner le numéro de suivi : le client peut demander une réexpédition à la Poste.", "Si le colis revient chez nous : le renvoyer à la bonne adresse (renvoi offert)."],
    };
  }
  return {
    ...base,
    verdict: "OK",
    reason: shipped.length ? "Une partie est déjà partie : le changement ne vaut que pour ce qui reste à envoyer." : "Rien n'est encore parti : l'adresse peut être changée.",
    steps: ["Modifier l'adresse de livraison dans Shopify.", "Confirmer la nouvelle adresse au client, en entier."],
  };
}

/** The return rule of 2026-12-09 with the thresholds of this policy. */
export const returnFeePolicyOf = (policy: SavPolicy): ReturnFeePolicy => ({
  ...RETURN_FEE_POLICY,
  windowDays: policy.returnWindowDays,
  cardFeePercent: policy.returnCardFeePercent,
  storeCreditBonusPercent: policy.returnStoreCreditBonusPercent,
  storeCreditBonusFlat: policy.returnStoreCreditBonusFlatChf,
});

function returnDecision(order: SavOrder, line: SavLine, now: Date, policy: SavPolicy): Decision {
  const quote = quoteReturnRefund({
    items: [{ unitPrice: line.unitPrice, quantity: line.quantity }],
    currency: order.currency,
    deliveredAt: line.deliveredAt,
    requestedAt: now,
    countryCode: order.shippingCountry,
    policy: returnFeePolicyOf(policy),
  });
  const money = (n: number) => `${n.toFixed(2)} ${order.currency}`;
  const base = { action: "RETURN" as const, lineId: line.id, title: `Retour : ${lineLabel(line)}`, amount: quote.card.amount };
  if (line.stage === "REMOVED") return { ...base, verdict: "NO", reason: "Cette ligne est déjà remboursée.", amount: null, steps: [] };
  if (line.stage !== "SHIPPED") {
    return { ...base, verdict: "NO", reason: "Le colis n'est pas encore parti : c'est une annulation, pas un retour.", amount: null, steps: ["Voir « Annuler et rembourser »."] };
  }
  if (line.returnStatus) {
    return { ...base, verdict: "NO", reason: `Un retour existe déjà pour cette ligne (${line.returnStatus}).`, steps: ["Suivre le dossier plus haut (« Dossiers de retour ») : le remboursement s'y fait après réception et contrôle."] };
  }
  if (!quote.withinWindow) {
    return {
      ...base,
      verdict: "ASK",
      reason: `Le délai de retour de ${policy.returnWindowDays} jours est dépassé (livré il y a ${quote.days} jours).`,
      steps: ["Demander à Théo s'il accepte une exception.", "Sinon : expliquer au client que le délai de retour est passé."],
      alone: {
        reason: `Le délai de ${policy.returnWindowDays} jours est dépassé (livré il y a ${quote.days} jours). À toi de juger : quelques jours de retard, une demande écrite faite à temps ou une faute de notre part, on accepte.`,
        steps: [
          "Regarder la date de la première demande écrite du client : c'est elle qui compte, pas celle de l'ouverture du dossier.",
          "Accepté : « Ouvrir un retour », comme un retour normal (avoir + 10 CHF, échange, ou remboursement intégral).",
          "Vraiment trop tard (plusieurs semaines, paire portée) : l'expliquer poliment, et proposer un geste.",
        ],
      },
    };
  }
  const until = quote.lastDay ? ` (jusqu'au ${swissDay(quote.lastDay)})` : " (date de livraison inconnue : délai à vérifier avec le client)";
  const card = quote.eu
    ? `Client livré dans l'UE : remboursement intégral sur la carte, ${money(quote.card.amount)}`
    : quote.card.feePercent <= 0
      ? `Remboursement intégral sur la carte, ${money(quote.card.amount)}`
      : `Sur la carte : ${money(quote.card.amount)} (frais de retour de ${quote.card.feePercent} % : ${money(quote.card.fee)})`;
  const credit = `en avoir : ${money(quote.storeCredit.amount)}${quote.storeCredit.bonus > 0 ? ` (bonus de ${money(quote.storeCredit.bonus)})` : ""}`;
  return {
    ...base,
    verdict: "OK",
    reason: `Dans le délai de ${policy.returnWindowDays} jours${until}. ${card} ; ${credit}.`,
    steps: [
      "Ouvrir le retour (bouton « Ouvrir un retour ») : le client reçoit son étiquette.",
      `Proposer les deux choix au client : ${money(quote.card.amount)} sur la carte, ou ${money(quote.storeCredit.amount)} en avoir.`,
      "Rembourser après réception et contrôle de la paire (« Rembourser le retour » sur le dossier de retour).",
    ],
  };
}

function wrongItemDecision(order: SavOrder, line: SavLine): Decision | null {
  if (line.stage !== "SHIPPED") return null;
  return {
    action: "WRONG_ITEM",
    lineId: line.id,
    verdict: "ASK",
    title: `Article non conforme ou abîmé : ${lineLabel(line)}`,
    reason: "Mauvaise taille envoyée, défaut ou colis abîmé : le retour est à nos frais, sans retenue. Théo valide, sur photos.",
    amount: lineAmount(line),
    steps: ["Demander au client des photos (paire, étiquette de la boîte, colis).", "Envoyer les photos à Théo avec le numéro de commande.", "Après accord : ouvrir le retour sans frais et annoncer le remboursement complet ou l'échange."],
    alone: {
      reason: "Mauvaise taille envoyée, défaut ou colis abîmé : c'est notre faute. Retour à nos frais, sans retenue, et le client choisit : remboursement complet ou bon article.",
      steps: [
        "Une photo suffit (paire et étiquette de la boîte). Déjà envoyée ou erreur évidente : ne pas la redemander.",
        "« Ouvrir un retour » avec le motif défaut ou mauvais article : étiquette prépayée. S'excuser, sans discuter.",
        "Petit défaut et le client veut garder la paire : un geste (« Geste commercial »), au montant que tu juges juste.",
      ],
    },
  };
}

/**
 * What a late order is owed, by Théo's rule of 2026-12-15: for each article still waiting, the express price paid
 * minus the standard price (however large); an article with no such difference counts the fixed amount once for
 * the order. Null when the order is not late. The standard price is the variant's price today: said in the text.
 */
export type LateCompensation = { amount: number; text: string };
export function lateCompensation(order: SavOrder, now: Date, policy: SavPolicy = DEFAULT_SAV_POLICY): LateCompensation | null {
  if (!isOrderLate(order, now, policy)) return null;
  const waiting = order.lines.filter((l) => !["SHIPPED", "REMOVED"].includes(l.stage));
  let diff = 0;
  let flat = false;
  const parts: string[] = [];
  for (const l of waiting) {
    const std = l.standardUnitPrice ?? null;
    const gap = l.express && std !== null && std > 0 ? round2((l.unitPrice - std) * l.quantity) : 0;
    if (gap > 0) {
      diff += gap;
      parts.push(`${lineLabel(l)} : express ${l.unitPrice.toFixed(2)} − standard ${std!.toFixed(2)} = ${gap.toFixed(2)} ${order.currency}`);
    } else flat = true;
  }
  if (flat) parts.push(`aucune différence express / standard sur au moins un article : ${policy.lateCompensationFlatChf.toFixed(2)} ${order.currency} fixes`);
  const amount = round2(diff + (flat ? policy.lateCompensationFlatChf : 0));
  if (amount <= 0) return null;
  return { amount, text: parts.join(" ; ") };
}

function gestureDecision(order: SavOrder, policy: SavPolicy, now: Date): Decision | null {
  const paidLeft = round2(order.totalPaid - order.totalRefunded);
  if (order.cancelledAt || paidLeft <= 0) return null;
  const base = round2(Math.min(policy.gestureMaxChf, (paidLeft * policy.gestureMaxPercent) / 100));
  const late = lateCompensation(order, now, policy);
  const ceiling = late ? round2(Math.max(base, Math.min(late.amount, paidLeft))) : base;
  return {
    action: "GESTURE",
    lineId: null,
    verdict: "OK",
    title: late ? "Geste pour retard" : "Geste commercial",
    reason: late
      ? `Commande en retard : ${late.text}. Montant dû ${late.amount.toFixed(2)} ${order.currency}, sans accord de Théo. Autre geste : jusqu'à ${base.toFixed(2)} ${order.currency}.`
      : `Jusqu'à ${ceiling.toFixed(2)} ${order.currency} sans accord (désagrément). Au-delà : demander à Théo.`,
    amount: ceiling,
    steps: [`Rembourser le montant choisi (maximum ${ceiling.toFixed(2)} ${order.currency}) dans Shopify, avec une note.`, "Le dire au client : montant, date, délai bancaire."],
    alone: {
      reason: late
        ? `Commande en retard : ${late.text}. Montant dû ${late.amount.toFixed(2)} ${order.currency}. Tu peux aller plus haut si le client a vraiment été mal servi.`
        : `Repère : ${ceiling.toFixed(2)} ${order.currency} pour un petit désagrément. Tu peux aller plus haut si le cas le mérite : c'est toi qui juges.`,
      steps: ["Choisir le montant, avec une note d'une ligne qui dit pourquoi.", "Le dire au client : montant, date, délai bancaire."],
    },
  };
}

function shippingRefundDecision(order: SavOrder, now: Date, policy: SavPolicy): Decision | null {
  if (!order.express || order.shippingPaid <= 0 || order.cancelledAt) return null;
  const late = isOrderLate(order, now, policy);
  return {
    action: "REFUND_SHIPPING",
    lineId: null,
    verdict: late ? "OK" : "ASK",
    title: "Rembourser la livraison express",
    reason: late ? "L'express a été payé et la commande est en retard : on rembourse les frais de livraison." : "L'express a été payé mais la commande n'est pas en retard : accord de Théo nécessaire.",
    amount: order.shippingPaid,
    ...(late
      ? {}
      : {
          alone: {
            reason: "L'express a été payé et la commande n'est pas en retard : à rembourser seulement si l'express n'a pas servi (date manquée, option non tenue).",
            steps: [`Rembourser ${order.shippingPaid.toFixed(2)} ${order.currency} de frais de livraison si le client a raison de se plaindre.`, "Le dire au client : montant, date, délai bancaire."],
          },
        }),
    steps: late ? [`Rembourser ${order.shippingPaid.toFixed(2)} ${order.currency} de frais de livraison dans Shopify.`, "Le dire au client avec des excuses pour le retard."] : ["Demander à Théo."],
  };
}

/**
 * EU withdrawal of the whole order, parcel back with us (lib/sav/returnFiles.ts says when): the standard delivery
 * cost is owed to the customer too (lib/sav/returnFees.ts). The EU checkout has no express option, so the delivery
 * paid is the standard cost. An order that did pay express is not offered here: only the standard part is owed, and
 * the button refunds the whole delivery.
 */
function withdrawalShippingDecision(order: SavOrder, returns: SavReturnFile[]): Decision | null {
  const left = round2(order.shippingPaid - (order.shippingRefunded ?? 0));
  if (order.express || order.cancelledAt || left <= 0 || !wholeOrderWithdrawn(order, returns)) return null;
  return {
    action: "REFUND_SHIPPING",
    lineId: null,
    verdict: "OK",
    title: "Rembourser la livraison (rétractation UE)",
    reason: "Commande livrée dans l'UE et toute la commande revient (droit de rétractation) : les frais de livraison standard sont dus au client, en plus des articles.",
    amount: left,
    steps: [`Rembourser ${left.toFixed(2)} ${order.currency} de frais de livraison.`, "Le dire au client : montant, date, délai bancaire."],
  };
}

/** "le 24.12" when the automatic refund day is known, else "dans les 7 jours". */
function autoDay(line: SavLine): string {
  if (!line.autoRefundOn) return `dans les ${DEFAULT_AFTER_DAYS} jours`;
  const d = new Date(line.autoRefundOn);
  return `le ${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function rebuyDecision(line: SavLine): Decision | null {
  if (line.stage !== "SUPPLIER_CANCELLED") return null;
  if (line.noAutoRefund) {
    return {
      action: "REBUY",
      lineId: line.id,
      verdict: "OK",
      title: `À racheter ailleurs ou rembourser — ${lineLabel(line)}`,
      reason:
        "Le vendeur a annulé. L'acheteur automatique la rachète dès qu'un vendeur StockX la propose ; sinon elle est à acheter ailleurs. " +
        "Commande d'avant le remboursement automatique : rien ne sera remboursé tout seul.",
      amount: null,
      steps: [
        "S'il écrit : lui répondre avec la réponse préparée (on cherche un autre vendeur).",
        "S'il veut être remboursé : « Annuler et rembourser » ci-dessous.",
      ],
    };
  }
  return {
    action: "REBUY",
    lineId: line.id,
    verdict: "OK",
    title: `Automatique : nouveau vendeur ou remboursement ${autoDay(line)} — ${lineLabel(line)}`,
    reason:
      "Le vendeur a annulé. L'acheteur automatique cherche un autre vendeur (perte acceptée jusqu'à 10 %). Le client a reçu le mail « on cherche un autre vendeur » ; " +
      `sans rachat, il est remboursé ${autoDay(line)} avec un mail et un code de 10 %, sans personne.`,
    amount: null,
    steps: [
      "Ne rien écrire de toi-même au client sur cette paire : les mails partent tout seuls.",
      "S'il écrit : lui répondre avec la réponse préparée (rachat en cours, sinon remboursement automatique à la date).",
      "S'il veut être remboursé tout de suite : « Annuler et rembourser » ci-dessous, et rien d'autre ne partira.",
    ],
  };
}

function lostParcelDecision(line: SavLine, now: Date, policy: SavPolicy): Decision | null {
  if (line.stage !== "SHIPPED" || !line.shippedAt) return null;
  const days = Math.floor((now.getTime() - new Date(line.shippedAt).getTime()) / DAY);
  if (days < policy.lostParcelAfterDays) return null;
  return {
    action: "LOST_PARCEL",
    lineId: line.id,
    verdict: "ASK",
    title: `Colis non reçu : ${lineLabel(line)}`,
    reason: `Envoyé il y a ${days} jours. Si le suivi ne montre pas de livraison : enquête auprès du transporteur, puis renvoi ou remboursement décidé par Théo.`,
    amount: lineAmount(line),
    steps: ["Vérifier le suivi" + (line.trackingNumber ? ` (${line.trackingNumber})` : "") + ".", "Si « livré » : demander au client de vérifier boîte aux lettres, voisins, avis de retrait.", "Sinon : ouvrir une recherche à la Poste et prévenir Théo."],
    alone: {
      reason: `Envoyé il y a ${days} jours. Si le suivi ne montre pas de livraison, le client ne doit pas attendre la fin de l'enquête : on le rembourse.`,
      steps: [
        "Vérifier le suivi" + (line.trackingNumber ? ` (${line.trackingNumber})` : "") + ".",
        "« Livré » mais pas reçu : demander de vérifier boîte aux lettres, voisins, avis de retrait.",
        "Toujours rien : ouvrir la recherche à La Poste (post.ch) et rembourser le client avec « Geste commercial », au prix payé. L'enquête continue de notre côté.",
      ],
    },
  };
}

export type SavAssessment = {
  late: boolean;
  /** Plain summary of where the order stands, for the person and for the reply. */
  headline: string;
  decisions: Decision[];
};

const STAGE_WORDS: Record<LineStage, string> = {
  NOT_BOUGHT: "pas encore acheté",
  BOUGHT: "acheté, en route vers nous",
  ARRIVED: "arrivé chez nous, part après contrôle",
  IN_STOCK: "en stock chez nous, à expédier",
  SHIPPED: "expédié",
  SUPPLIER_CANCELLED: "approvisionnement annulé",
  REMOVED: "annulé / remboursé",
};
export const stageLabel = (stage: LineStage): string => STAGE_WORDS[stage];

/** `returns`: the order's return files. An EU withdrawal of the whole order opens the delivery refund (withdrawalShippingDecision). */
export function assessOrder(order: SavOrder, opts: { now?: Date; policy?: SavPolicy; customerDeadline?: string | null; returns?: SavReturnFile[] } = {}): SavAssessment {
  const now = opts.now ?? new Date();
  const policy = opts.policy ?? DEFAULT_SAV_POLICY;
  const deadline = opts.customerDeadline ? new Date(opts.customerDeadline) : null;
  const late = isOrderLate(order, now, policy);
  const decisions: Decision[] = [];
  const live = order.lines.filter((l) => l.stage !== "REMOVED");

  if (order.cancelledAt) {
    return {
      late: false,
      headline: `Commande annulée le ${order.cancelledAt.slice(0, 10)}. Remboursé : ${order.totalRefunded.toFixed(2)} ${order.currency} sur ${order.totalPaid.toFixed(2)}.`,
      decisions: [],
    };
  }

  for (const line of order.lines) {
    if (line.stage === "REMOVED") continue;
    const rebuy = rebuyDecision(line);
    if (rebuy) decisions.push(rebuy);
    decisions.push(cancelDecision(order, line, now, policy, deadline));
    if (line.stage === "SHIPPED") {
      decisions.push(returnDecision(order, line, now, policy));
      const lost = lostParcelDecision(line, now, policy);
      if (lost) decisions.push(lost);
      const wrong = wrongItemDecision(order, line);
      if (wrong) decisions.push(wrong);
    }
  }
  decisions.push(addressDecision(order));
  const shipping = shippingRefundDecision(order, now, policy) ?? withdrawalShippingDecision(order, opts.returns ?? []);
  if (shipping) decisions.push(shipping);
  const gesture = gestureDecision(order, policy, now);
  if (gesture) decisions.push(gesture);

  const parts = live.map((l) => `${lineLabel(l)} : ${STAGE_WORDS[l.stage]}`);
  const headline = `${parts.join(" · ") || "Aucun article en cours"}${late ? " — EN RETARD" : ""}`;
  // What she can do first, then what needs an agreement, then what is closed.
  const rank: Record<Verdict, number> = { OK: 0, ASK: 1, NO: 2 };
  decisions.sort((a, b) => rank[a.verdict] - rank[b.verdict]);
  return { late, headline, decisions };
}
