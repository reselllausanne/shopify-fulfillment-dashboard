import type { BadgeTone } from "@/components/ui/badge";
import type { ReturnFeeRule } from "@/shopify/returns/restockingFee";

export type LiveRole = "admin" | "logistics" | "sav";

export type LiveReturn = {
  id: string;
  returnName: string | null;
  orderName: string;
  customerEmail: string | null;
  productTitle: string | null;
  sku: string | null;
  quantity: number | null;
  lineItems: Array<{ title: string | null; variantTitle: string | null; sku: string | null; quantity: number; unitAmount: number | null }>;
  reason: string | null;
  tracking: string | null;
  trackingUrl: string | null;
  labelUrl: string | null;
  localStatus: string;
  shopifyStatus: string | null;
  createdAt: string;
  receivedAt: string | null;
  completedAt: string | null;
  currency: string;
  gross: number;
  fee: number;
  suggestedRefund: number;
  inspection: {
    condition: Condition;
    boxOk: boolean;
    note: string | null;
    restocked: boolean;
    by: string;
    at: string;
  } | null;
  refund: { method: "store_credit" | "original"; amount: string; correction?: string | null; by?: string; at?: string; legacy?: boolean } | null;
  refusal: { reason: string | null; by?: string; at?: string } | null;
  failureMessage: string | null;
  stale: boolean;
  platform: string;
  /** A parcel of ours that came back undelivered: not a return. It lives in the SAV's « Colis revenus » only. */
  undeliverable?: boolean;
  /** Why the file must be put flat (« À remettre à plat »), in plain French; empty when fine. */
  cleanup: Array<{ code: string; text: string }>;
  /** SAV actions the file offers now. */
  savActions: SavCleanupAction[];
  savCleanup: { action: string; reason: string; by: string; at: string } | null;
};

export type SavCleanupAction = "close_done" | "close_no_refund" | "reopen" | "mark_received" | "cancel";

export type Condition = "ok" | "worn" | "damaged" | "wrong_item";

export type Stage = "transit" | "stale" | "inspect" | "refund" | "busy" | "done" | "refused" | "canceled" | "flat";

export function stageOf(r: LiveReturn): Stage {
  switch (r.localStatus) {
    case "pending_receipt":
      return r.stale ? "stale" : "transit";
    case "failed":
      return "inspect";
    case "inspected":
      return "refund";
    case "inspecting":
    case "refunding":
      return "busy";
    case "rejected":
      return "refused";
    case "canceled":
      return "canceled";
    case "canceled_on_shopify":
    case "closed_on_shopify":
    case "declined_on_shopify":
    case "missing_on_shopify":
      return "flat";
    default:
      return "done";
  }
}

export const STAGE: Record<Stage, { label: string; tone: BadgeTone; hint: string }> = {
  transit: { label: "En route", tone: "info", hint: "Le client a l'étiquette. À l'arrivée, scanner le colis." },
  stale: { label: "Sans nouvelles", tone: "neutral", hint: "Ouvert depuis plus de 30 jours, aucun colis reçu." },
  inspect: { label: "À contrôler", tone: "warning", hint: "Une réception a échoué. Contrôler la paire à nouveau." },
  refund: { label: "À rembourser", tone: "warning", hint: "Paire contrôlée. Le SAV vérifie le montant et rembourse." },
  busy: { label: "En cours…", tone: "neutral", hint: "Une action est en cours sur ce retour." },
  done: { label: "Remboursé", tone: "success", hint: "Retour terminé." },
  refused: { label: "Refusé", tone: "danger", hint: "Retour fermé sans remboursement." },
  canceled: { label: "Annulé", tone: "neutral", hint: "Retour annulé, rien à rembourser." },
  flat: { label: "À remettre à plat", tone: "warning", hint: "Terminé sur Shopify hors de l'app : le SAV vérifie et clôt." },
};

export const CONDITION: Record<Condition, { label: string; description: string; tone: BadgeTone }> = {
  ok: { label: "Bon état", description: "Comme neuve, se revend telle quelle. Remise en stock.", tone: "success" },
  worn: { label: "Portée", description: "Traces d'usage. Reste de côté, le SAV décide.", tone: "warning" },
  damaged: { label: "Abîmée", description: "Dégât, boîte détruite, défaut. Reste de côté.", tone: "danger" },
  wrong_item: { label: "Mauvais article", description: "Pas la paire vendue. Reste de côté.", tone: "danger" },
};

export const METHOD = {
  store_credit: { label: "Avoir boutique", description: "Crédit sur le compte client Shopify, utilisable tout de suite." },
  original: { label: "Moyen de paiement d'origine", description: "Remboursé sur la carte ou TWINT utilisé à l'achat." },
} as const;

/**
 * The return rule of 2026-12-09 for the chosen method, in one sentence next to the amount. The numbers come from
 * the server (GET /api/ops/returns/[id]), where SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT can change the card fee.
 */
export function refundRuleHint(rule: ReturnFeeRule, method: keyof typeof METHOD): string {
  if (method === "store_credit") {
    const bonus = rule.storeCreditBonusChf > 0 ? `${rule.storeCreditBonusChf} CHF offerts` : `${rule.storeCreditBonusPercent} % de bonus`;
    return `Règle : avoir sans frais, plus ${bonus}. Le bonus n'est pas encore versé par ce bouton : Shopify limite l'avoir au montant payé.`;
  }
  if (rule.eu) return `Client livré dans l'UE${rule.countryCode ? ` (${rule.countryCode})` : ""} : remboursement intégral, sans frais.`;
  return rule.cardFeePercent > 0
    ? `Règle : ${rule.cardFeePercent} % de frais de retour sur la carte ou TWINT.`
    : "Règle : remboursement sur la carte ou TWINT sans frais.";
}
