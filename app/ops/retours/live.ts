import type { BadgeTone } from "@/components/ui/badge";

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
};

export type Condition = "ok" | "worn" | "damaged" | "wrong_item";

export type Stage = "transit" | "stale" | "inspect" | "refund" | "busy" | "done" | "refused";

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
