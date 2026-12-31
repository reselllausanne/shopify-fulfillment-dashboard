/**
 * French wording of the partner portal. Copied here on purpose: client components must never
 * import runtime code from `lib/warehouse` (it pulls the database client).
 */
import type { PartnerRequestStatus, PartnerRequestType, PartnerUnitStatus } from "./api";

export type Tone = "green" | "amber" | "orange" | "blue" | "violet" | "neutral" | "red";

export const UNIT_STATUS: Record<PartnerUnitStatus, { label: string; tone: Tone; explain: string }> = {
  STORED: {
    label: "Prix à saisir",
    tone: "amber",
    explain:
      "Votre paire est contrôlée et en stock. Elle sera mise en vente dès que vous aurez saisi votre prix, dans l'onglet Prix.",
  },
  SALE_AUTHORIZED: {
    label: "En vente",
    tone: "green",
    explain:
      "Votre paire est contrôlée, en stock et au prix que vous avez fixé : elle est en vente. Pour un même modèle et une même pointure, c'est la paire la moins chère qui part en premier (à prix égal, notre stock d'abord, puis la plus ancienne).",
  },
  BLOCKED: {
    label: "Retenue",
    tone: "orange",
    explain:
      "Cette paire est mise de côté : contrôle à l'arrivée, vérification en cours ou accord de dépôt à activer. Elle n'est pas proposée à la vente pour le moment. Vous pouvez nous écrire ci-dessous pour en savoir plus.",
  },
  IN_TRANSIT: {
    label: "En route",
    tone: "blue",
    explain: "Cette paire est en cours d'acheminement entre deux de nos sites. Elle réapparaîtra en stock dès son arrivée.",
  },
  CHECKING: {
    label: "Vérification en cours",
    tone: "violet",
    explain: "Nous vérifions actuellement où se trouve cette paire. Son statut sera mis à jour dès la fin de la vérification.",
  },
  RESERVED: {
    label: "Vendu, en préparation",
    tone: "green",
    explain:
      "Cette paire est vendue : la commande est arrivée et le colis est en préparation. Elle est à vous dès la commande (la paire la moins chère part en premier) ; le montant apparaît dans « Ventes et versements » à l'expédition.",
  },
  SOLD: {
    label: "Vendu",
    tone: "green",
    explain: "Cette paire a été vendue. Le prix, la commission et ce qui vous revient sont dans « Ventes et versements ».",
  },
  OUT: {
    label: "Sorti",
    tone: "neutral",
    explain: "Cette paire ne fait plus partie de votre stock en dépôt.",
  },
};

export function unitStatusLabel(status: string): string {
  return UNIT_STATUS[status as PartnerUnitStatus]?.label ?? "Statut à préciser";
}

export const CONDITION_LABELS: Record<string, string> = {
  NEW: "Neuf",
  USED: "Porté",
  DAMAGED: "Abîmé",
  UNKNOWN: "À contrôler",
};

export const BOX_LABELS: Record<string, string> = {
  GOOD: "Bonne",
  DAMAGED: "Abîmée",
  MISSING: "Sans boîte",
  UNKNOWN: "À contrôler",
};

export const REQUEST_TYPE_LABELS: Record<PartnerRequestType, string> = {
  PRICE_CHANGE: "Modification de prix",
  DISCREPANCY: "Écart constaté",
  WITHDRAWAL: "Retrait de paires",
  OTHER: "Autre",
};

export function requestTypeLabel(type: string): string {
  return REQUEST_TYPE_LABELS[type as PartnerRequestType] ?? "Autre";
}

export const REQUEST_STATUS: Record<PartnerRequestStatus, { label: string; tone: Tone }> = {
  OPEN: { label: "Ouverte", tone: "amber" },
  ANSWERED: { label: "Répondue", tone: "green" },
  CLOSED: { label: "Close", tone: "neutral" },
};

export const PRICE_OWNER_SENTENCE = "Vous fixez vos prix vous-même, dans l'onglet Prix : le net qui vous revient est recalculé à chaque changement.";
export const NO_PRICE_LABEL = "Prix à saisir";
