import {
  AlertTriangle,
  Ban,
  CheckCheck,
  CircleCheck,
  CircleSlash,
  Clock,
  Link2,
  PackageCheck,
  PackageSearch,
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
import type { Channel, LineState, ReturnState, Role, Severity, TaskType } from "./types";

type Term = { label: string; tone: BadgeTone; icon: LucideIcon; hint?: string };

export const LINE_STATE: Record<LineState, Term> = {
  to_buy: { label: "À acheter", tone: "warning", icon: ShoppingCart, hint: "Payée, aucun achat fournisseur lié." },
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
  buyer_refused: { label: "Achat refusé", tone: "danger", icon: CircleSlash, group: "achats" },
  underwater: { label: "Prix d'achat trop haut", tone: "danger", icon: TrendingDown, group: "sav" },
  unbuyable: { label: "Introuvable", tone: "danger", icon: SearchX, group: "sav" },
  missing_tracking: { label: "Suivi manquant", tone: "warning", icon: PackageSearch, group: "logistique" },
  delayed: { label: "Retard fournisseur", tone: "warning", icon: Clock, group: "sav" },
  return: { label: "Retour à traiter", tone: "info", icon: Undo2, group: "retours" },
  label_failed: { label: "Étiquette en échec", tone: "danger", icon: Tag, group: "logistique" },
  link_accounting: { label: "Rattachement", tone: "neutral", icon: Link2, group: "compta" },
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

export const RETURN_STATE: Record<ReturnState, { label: string; tone: BadgeTone; step: number }> = {
  requested: { label: "Demandé", tone: "warning", step: 0 },
  in_transit: { label: "En route", tone: "info", step: 1 },
  received: { label: "Reçu", tone: "primary", step: 2 },
  checked: { label: "Contrôlé", tone: "primary", step: 3 },
  refunded: { label: "Remboursé", tone: "success", step: 4 },
  restocked: { label: "Remis en stock", tone: "stock", step: 4 },
};

export const ROLE: Record<Role, { label: string; description: string }> = {
  owner: { label: "Propriétaire", description: "Tout, y compris finance, prix et outils techniques." },
  ops: { label: "Opérations", description: "À traiter, commandes, retours, logistique." },
  logistics: { label: "Entrepôt", description: "Scan, réception, expédition, retours physiques." },
  sav: { label: "SAV", description: "Commandes, retours, assistant SAV." },
};

export const RESOLUTION_CODES = [
  { value: "bought", label: "Acheté / lié" },
  { value: "warehouse", label: "Servi depuis le stock entrepôt" },
  { value: "cancel_refund", label: "Annulé et remboursé" },
  { value: "alternative", label: "Alternative acceptée par le client" },
  { value: "not_an_issue", label: "Pas un problème" },
] as const;
