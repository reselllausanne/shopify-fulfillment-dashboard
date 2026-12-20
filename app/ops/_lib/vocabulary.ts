import {
  AlertTriangle,
  Ban,
  CheckCheck,
  CircleCheck,
  CircleSlash,
  Clock,
  Link2,
  Mail,
  PackagePlus,
  PackageCheck,
  PackageSearch,
  PauseCircle,
  RotateCcw,
  SearchX,
  Send,
  ShoppingCart,
  Tag,
  TrendingDown,
  Truck,
  Undo2,
  Warehouse,
  type LucideIcon,
} from "lucide-react";
import type { BadgeTone } from "@/components/ui/badge";
import { RETURN_CARD_FEE_PERCENT, RETURN_STORE_CREDIT_BONUS_CHF, RETURN_STORE_CREDIT_BONUS_PERCENT, isEuCountry } from "@/shopify/returns/restockingFee";
import { PUBLIC_RETURN_WINDOW_DAYS } from "@/shopify/returns/returnWindow";
import type {
  CancelRequestState,
  Channel,
  LineState,
  RefundMethod,
  ReturnCondition,
  ReturnState,
  Role,
  Severity,
  SupplierOrderState,
  TaskType,
} from "./types";

type Term = { label: string; tone: BadgeTone; icon: LucideIcon; hint?: string };

export const LINE_STATE: Record<LineState, Term> = {
  to_buy: { label: "À acheter", tone: "warning", icon: ShoppingCart, hint: "Payée, aucun achat fournisseur lié." },
  incoming: { label: "En arrivage", tone: "info", icon: PackagePlus, hint: "Prévendue : arrive avec une commande fournisseur." },
  bought: { label: "Acheté", tone: "info", icon: CircleCheck, hint: "Achat fournisseur confirmé, pas encore de suivi." },
  in_transit: { label: "En transit", tone: "info", icon: Truck, hint: "Le fournisseur a expédié, n° de suivi connu." },
  received: { label: "Reçu", tone: "primary", icon: PackageCheck, hint: "Scanné à l'entrepôt, prêt à expédier." },
  warehouse_stock: { label: "Stock entrepôt", tone: "stock", icon: Warehouse, hint: "Servi depuis notre stock physique." },
  shipped: { label: "Expédié", tone: "success", icon: Send, hint: "Parti chez le client. Ligne close." },
  delivered: { label: "Livré", tone: "success", icon: CheckCheck },
  cancelled: { label: "Annulé", tone: "neutral", icon: Ban },
  returned: { label: "Retourné", tone: "neutral", icon: Undo2 },
  blocked: { label: "À traiter", tone: "danger", icon: AlertTriangle, hint: "Une tâche est ouverte sur cette ligne." },
};

export const TASK_TYPE: Record<TaskType, Term & { group: "achats" | "logistique" | "retours" | "sav" | "compta" }> = {
  to_buy: { label: "À acheter", tone: "warning", icon: ShoppingCart, group: "achats" },
  buyer_refused: { label: "Achat refusé", tone: "danger", icon: CircleSlash, group: "sav" },
  underwater: { label: "Prix d'achat trop haut", tone: "danger", icon: TrendingDown, group: "sav" },
  unbuyable: { label: "Introuvable", tone: "danger", icon: SearchX, group: "sav" },
  buy_cancelled: { label: "Annulé par le fournisseur", tone: "danger", icon: RotateCcw, group: "sav" },
  held: { label: "En attente (manuel)", tone: "neutral", icon: PauseCircle, group: "achats" },
  missing_tracking: { label: "Suivi manquant", tone: "warning", icon: PackageSearch, group: "logistique" },
  delayed: { label: "Retard fournisseur", tone: "warning", icon: Clock, group: "sav" },
  return: { label: "Retour à traiter", tone: "info", icon: Undo2, group: "retours" },
  label_failed: { label: "Étiquette en échec", tone: "danger", icon: Tag, group: "logistique" },
  link_accounting: { label: "Commande non liée", tone: "neutral", icon: Link2, group: "compta" },
  galaxus_inquiry: { label: "Question Galaxus", tone: "info", icon: Mail, group: "sav" },
  cancel_request: { label: "Demande d'annulation", tone: "warning", icon: Ban, group: "sav" },
};

/**
 * System alerts (owner only): « jamais tenté » means the buyer has a hole, not that an
 * employee must buy. Missing tracking is a logistics task after 72 h (spec §0.10 F).
 */
export const AUTO_TASK_TYPES: TaskType[] = ["to_buy"];

export const TASK_ACTION_LABEL: Record<"release" | "accept_cap" | "hold" | "to_sav" | "link_manual" | "delay_mail", string> = {
  release: "Relancer l'achat",
  accept_cap: "Accepter un plafond",
  hold: "Mettre en attente",
  to_sav: "Passer à la SAV",
  link_manual: "Lier un achat manuel",
  delay_mail: "Mail client (retard)",
};

export const SEVERITY: Record<Severity, { label: string; tone: BadgeTone; rank: number }> = {
  urgent: { label: "Urgent", tone: "danger", rank: 0 },
  normal: { label: "Normal", tone: "neutral", rank: 1 },
  low: { label: "Faible", tone: "outline", rank: 2 },
};

export const CHANNEL: Record<Channel, { label: string; short: string; swatch: string }> = {
  shopify: { label: "Shopify", short: "Shopify", swatch: "bg-[#5e8e3e]" },
  galaxus_dd: { label: "Galaxus · Livraison directe", short: "Galaxus DD", swatch: "bg-[#0060a8]" },
  galaxus_wh: { label: "Galaxus · Entrepôt", short: "Galaxus Entrepôt", swatch: "bg-[#5aa0d8]" },
  decathlon: { label: "Decathlon", short: "Decathlon", swatch: "bg-[#3643ba]" },
};

export const RETURN_STATE: Record<ReturnState, { label: string; tone: BadgeTone; step: number; hint: string }> = {
  requested: { label: "Demandé", tone: "neutral", step: 0, hint: "Étiquette envoyée au client, colis pas encore déposé." },
  in_transit: { label: "En route", tone: "info", step: 1, hint: "Le colis est chez la Poste." },
  received: { label: "À contrôler", tone: "warning", step: 2, hint: "Colis reçu. La logistique contrôle la paire." },
  ready: { label: "À rembourser", tone: "primary", step: 3, hint: "Paire contrôlée. Le SAV vérifie le montant et rembourse." },
  refunded: { label: "Remboursé", tone: "success", step: 4, hint: "Remboursement envoyé au client." },
  refused: { label: "Refusé", tone: "danger", step: 4, hint: "Retour refusé, le client est prévenu." },
};

export const RETURN_STEPS = ["Demandé", "En route", "Contrôle", "Remboursement", "Terminé"];

export const RETURN_CONDITION: Record<ReturnCondition, { label: string; description: string; tone: BadgeTone }> = {
  ok: { label: "Conforme", description: "Neuve, jamais portée. Retourne en stock.", tone: "success" },
  worn: { label: "Portée", description: "Traces d'usure. Le SAV décide d'une retenue.", tone: "warning" },
  damaged: { label: "Abîmée", description: "Boîte ou paire endommagée.", tone: "danger" },
  wrong_item: { label: "Mauvais article", description: "Pas la paire vendue.", tone: "danger" },
};

export const REFUND_METHOD: Record<RefundMethod, { label: string; description: string }> = {
  store_credit: { label: "Crédit boutique", description: "Utilisable sur la boutique, envoyé tout de suite." },
  original: { label: "Moyen de paiement d'origine", description: "Remboursé sur la carte ou TWINT du client." },
};

/**
 * Return rule decided by Théo on 2026-12-20: asked within 14 days of delivery; back to the card or TWINT in
 * full (no fee, the customer buys his return label at the Post); store credit plus CHF 10 offered and a prepaid
 * label; delivered in the EU: in full, no fee. Numbers from shopify/returns/restockingFee.ts (same as
 * lib/sav/returnFees.ts). On the server SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT can change the card fee: the live
 * pages show the server's numbers. The amount stays editable per return.
 */
export const REFUND_POLICY = {
  windowDays: PUBLIC_RETURN_WINDOW_DAYS,
  feePct: RETURN_CARD_FEE_PERCENT,
  storeCreditBonusPct: RETURN_STORE_CREDIT_BONUS_PERCENT,
  storeCreditBonusChf: RETURN_STORE_CREDIT_BONUS_CHF,
  defaultMethod: "store_credit" as RefundMethod,
};

/** What the rule gives back on `paid`: card minus the fee (in full for an EU delivery), store credit plus the bonus. */
export function defaultRefund(paid: number, method: RefundMethod, countryCode?: string | null) {
  const fee = method === "original" && !isEuCountry(countryCode) ? Math.round(paid * REFUND_POLICY.feePct) / 100 : 0;
  const bonus =
    method === "store_credit" && paid > 0
      ? Math.round(paid * REFUND_POLICY.storeCreditBonusPct) / 100 + REFUND_POLICY.storeCreditBonusChf
      : 0;
  return { gross: paid, fee, bonus, amount: Math.round((paid - fee + bonus) * 100) / 100, method };
}

export const ROLE: Record<Role, { label: string; description: string }> = {
  owner: { label: "Admin", description: "Tout : logistique, arrivages, commandes, finance, outils." },
  sav: { label: "SAV", description: "Clients, Galaxus, délais, annulations, inachetables." },
  logistics: { label: "Logistique", description: "Réception, expédition, stock, étiquettes, retours reçus." },
};

export const SUPPLIER_ORDER_STATE: Record<SupplierOrderState, { label: string; tone: BadgeTone }> = {
  draft: { label: "Brouillon", tone: "neutral" },
  ordered: { label: "Commandée", tone: "warning" },
  paid: { label: "Payée", tone: "info" },
  shipped: { label: "En route", tone: "info" },
  partial: { label: "Reçue en partie", tone: "primary" },
  received: { label: "Reçue", tone: "success" },
};

export const CANCEL_STATE: Record<CancelRequestState, { label: string; tone: BadgeTone }> = {
  new: { label: "Nouvelle", tone: "warning" },
  pinged: { label: "Relancée", tone: "info" },
  confirmed: { label: "Confirmée", tone: "primary" },
  done: { label: "Annulée", tone: "success" },
  refused: { label: "Refusée", tone: "neutral" },
};

export const RESOLUTION_CODES = [
  { value: "bought", label: "Acheté / lié" },
  { value: "warehouse", label: "Servi depuis le stock entrepôt" },
  { value: "cancel_refund", label: "Annulé et remboursé" },
  { value: "alternative", label: "Alternative acceptée par le client" },
  { value: "not_an_issue", label: "Pas un problème" },
] as const;
