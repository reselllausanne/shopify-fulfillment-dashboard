import { isVoluntaryReturnReason, type ReturnRefundQuote } from "./returnFees";
import type { SavReturnFile } from "./returnFiles";
import type { Decision, SavOrder } from "./rules";

/**
 * Who may press which SAV button, and how a refund is laid out. Pure: no database, no network.
 * The verdicts come from lib/sav/rules.ts; this file only turns "possible / owner agreement / not possible"
 * into yes or no for one person, one action, one amount.
 */

export type SavActionKind = "CANCEL" | "GESTURE" | "REFUND_SHIPPING" | "ADDRESS_CHANGE" | "RETURN_REFUND";
export const SAV_ACTION_KINDS: readonly SavActionKind[] = ["CANCEL", "GESTURE", "REFUND_SHIPPING", "ADDRESS_CHANGE", "RETURN_REFUND"];

/** How a returned article is paid back: to the card / original payment (−5 %), or as store credit (+5 %). */
export type ReturnRefundMethod = "CARD" | "STORE_CREDIT";
export const RETURN_REFUND_METHODS: readonly ReturnRefundMethod[] = ["CARD", "STORE_CREDIT"];

export type ActorRole = "admin" | "sav" | "logistics";

/** An owner agreement that has not been used yet. */
export type Agreement = { id: string; action: string | null; lineId: string | null; amount: number | null };

export type Authorization = { ok: true; requestId: string | null } | { ok: false; reason: string };

const round2 = (n: number) => Math.round(n * 100) / 100;
const sameLine = (a: string | null | undefined, b: string | null | undefined) => (a ?? null) === (b ?? null);

export function authorizeAction(input: {
  kind: SavActionKind;
  lineId: string | null;
  /** Amount asked (goodwill refund). */
  amount: number | null;
  role: ActorRole;
  decisions: Decision[];
  agreements: Agreement[];
  /** Goodwill refunds already made on this order from the order file. */
  gesturesDone: number;
  currency: string;
}): Authorization {
  const { kind, lineId, role } = input;
  if (role !== "admin" && role !== "sav") return { ok: false, reason: "Cette action est réservée au SAV et à Théo." };
  const decision = input.decisions.find((d) => d.action === kind && sameLine(d.lineId, lineId));
  if (!decision) return { ok: false, reason: "Cette action ne s'applique pas à cette commande dans son état actuel." };
  if (decision.verdict === "NO") return { ok: false, reason: decision.reason };
  const agreement = input.agreements.find((a) => a.action === kind && sameLine(a.lineId, lineId)) ?? null;

  if (decision.verdict === "ASK") {
    if (role === "admin") return { ok: true, requestId: agreement?.id ?? null };
    if (!agreement) return { ok: false, reason: "Il faut l'accord de Théo : utiliser « Demander à Théo », puis revenir ici une fois l'accord donné." };
    if (kind !== "GESTURE") return { ok: true, requestId: agreement.id };
  }

  if (kind === "GESTURE") {
    const amount = input.amount;
    if (amount === null || !Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "Indiquer le montant du geste." };
    const ceiling = decision.amount ?? 0;
    const total = round2(input.gesturesDone + amount);
    if (total <= ceiling) return { ok: true, requestId: null };
    if (role === "admin") return { ok: true, requestId: agreement?.id ?? null };
    if (agreement && agreement.amount !== null && amount <= agreement.amount) return { ok: true, requestId: agreement.id };
    const done = input.gesturesDone > 0 ? ` (déjà fait sur cette commande : ${input.gesturesDone.toFixed(2)} ${input.currency})` : "";
    return {
      ok: false,
      reason: agreement
        ? `L'accord de Théo couvre ${(agreement.amount ?? 0).toFixed(2)} ${input.currency} : le montant demandé le dépasse.`
        : `Sans accord, un geste va jusqu'à ${ceiling.toFixed(2)} ${input.currency}${done}. Au-delà : demander à Théo, avec le montant.`,
    };
  }
  return { ok: true, requestId: agreement?.id ?? null };
}

const CONDITION_WORDS: Record<string, string> = { worn: "portée", damaged: "abîmée", wrong_item: "pas la paire vendue" };

/**
 * Refunding a return file from the order file, by the rule of 2026-12-09. Only once the parcel is received and
 * checked, only for a voluntary return (a defect or a wrong article is decided with Théo, without fee), and within
 * the 14 days unless Théo agreed: his agreement on « Retour » or on this refund, for one of its lines, counts.
 * A pair found worn or damaged at the check needs his agreement on this refund itself.
 */
export function authorizeReturnRefund(input: {
  role: ActorRole;
  file: Pick<SavReturnFile, "localStatus" | "reasonCode" | "reasonLabel" | "lineIds" | "inspection">;
  quote: Pick<ReturnRefundQuote, "withinWindow" | "days" | "windowDays" | "gross">;
  agreements: Agreement[];
}): Authorization {
  const { role, file, quote } = input;
  if (role !== "admin" && role !== "sav") return { ok: false, reason: "Cette action est réservée au SAV et à Théo." };
  switch (file.localStatus) {
    case "inspected":
      break;
    case "completed":
      return { ok: false, reason: "Ce retour est déjà remboursé." };
    case "rejected":
      return { ok: false, reason: "Ce retour a été refusé : pas de remboursement depuis la fiche." };
    case "inspecting":
    case "refunding":
      return { ok: false, reason: "Une action est en cours sur ce retour : recharger la fiche dans un instant." };
    case "pending_receipt":
      return { ok: false, reason: "Le colis retour n'est pas encore reçu et contrôlé : le remboursement se débloque après le contrôle (« Suivi des retours »)." };
    case "failed":
      return { ok: false, reason: "Ce retour est en erreur : le reprendre dans « Suivi des retours » avant de rembourser." };
    default:
      return { ok: false, reason: `État du retour inconnu (${file.localStatus}) : voir « Suivi des retours ».` };
  }
  if (!(quote.gross > 0)) return { ok: false, reason: "Le prix des articles retournés est introuvable : faire le remboursement dans « Suivi des retours »." };
  if (!isVoluntaryReturnReason(file.reasonCode)) {
    return {
      ok: false,
      reason: `Motif « ${file.reasonLabel || file.reasonCode} » : défaut ou mauvais article, ce n'est pas un retour volontaire (pas de frais de retour). Le montant se décide avec Théo, dans « Suivi des retours ».`,
    };
  }
  const covers = (a: Agreement) => a.lineId === null || file.lineIds.includes(a.lineId);
  const forRefund = input.agreements.find((a) => a.action === "RETURN_REFUND" && covers(a)) ?? null;
  const forReturn = forRefund ?? input.agreements.find((a) => a.action === "RETURN" && covers(a)) ?? null;
  let used: Agreement | null = null;
  const condition = file.inspection?.condition ?? "ok";
  if (condition !== "ok" && role !== "admin") {
    if (!forRefund) return { ok: false, reason: `Au contrôle, la paire est ${CONDITION_WORDS[condition] ?? condition} : retenue ou refus à décider avec Théo (« Demander à Théo »).` };
    used = forRefund;
  }
  if (!quote.withinWindow && role !== "admin") {
    if (!forReturn) return { ok: false, reason: `Retour demandé ${quote.days} jours après la livraison (délai : ${quote.windowDays} jours) : il faut l'accord de Théo (« Demander à Théo »).` };
    used = used ?? forReturn;
  }
  return { ok: true, requestId: used?.id ?? null };
}

/**
 * Cancelling the last article still on an order that has shipped nothing cancels the whole order (delivery
 * fee and services are refunded too). Otherwise only the line is removed and refunded.
 */
export function cancelMode(order: Pick<SavOrder, "lines">, lineId: string): "CANCEL_ORDER" | "CANCEL_LINE" {
  const live = order.lines.filter((l) => l.stage !== "REMOVED");
  const nothingShipped = order.lines.every((l) => l.stage !== "SHIPPED");
  return nothingShipped && live.length === 1 && live[0].id === lineId ? "CANCEL_ORDER" : "CANCEL_LINE";
}

export type RefundSource = { parentId: string; gateway: string; label: string; max: number };
export type RefundPart = { parentId: string; gateway: string; label: string; amount: number };

/** Lay an amount over the payments it can go back to, in order. Null when it does not fit. */
export function splitRefund(amount: number, sources: RefundSource[]): RefundPart[] | null {
  let left = Math.round(amount * 100);
  if (!Number.isFinite(left) || left <= 0) return null;
  const parts: RefundPart[] = [];
  for (const s of sources) {
    if (left <= 0) break;
    const take = Math.min(left, Math.round(s.max * 100));
    if (take <= 0) continue;
    parts.push({ parentId: s.parentId, gateway: s.gateway, label: s.label, amount: take / 100 });
    left -= take;
  }
  return left > 0 ? null : parts;
}

export type AddressFields = {
  firstName: string;
  lastName: string;
  company: string;
  address1: string;
  address2: string;
  zip: string;
  city: string;
  countryCode: string;
  phone: string;
};

export const EMPTY_ADDRESS: AddressFields = { firstName: "", lastName: "", company: "", address1: "", address2: "", zip: "", city: "", countryCode: "CH", phone: "" };

/** Trimmed copy, or the sentence saying what is missing. */
export function checkAddress(raw: Partial<Record<keyof AddressFields, unknown>> | null | undefined): { ok: true; address: AddressFields } | { ok: false; reason: string } {
  const s = (k: keyof AddressFields, max: number) => String(raw?.[k] ?? "").trim().slice(0, max);
  const address: AddressFields = {
    firstName: s("firstName", 60),
    lastName: s("lastName", 60),
    company: s("company", 80),
    address1: s("address1", 120),
    address2: s("address2", 120),
    zip: s("zip", 12),
    city: s("city", 80),
    // Not cut to two letters: "Suisse" must be refused, not read as "SU".
    countryCode: s("countryCode", 20).toUpperCase(),
    phone: s("phone", 30),
  };
  if (!address.lastName && !address.company) return { ok: false, reason: "Il manque le nom du destinataire." };
  if (!address.address1) return { ok: false, reason: "Il manque la rue et le numéro." };
  if (!address.zip || !address.city) return { ok: false, reason: "Il manque le code postal ou la localité." };
  if (!/^[A-Z]{2}$/.test(address.countryCode)) return { ok: false, reason: "Le pays s'écrit en deux lettres (CH, FR, DE…)." };
  if (address.countryCode === "CH" && !/^\d{4}$/.test(address.zip)) return { ok: false, reason: "Un code postal suisse a quatre chiffres." };
  return { ok: true, address };
}

export const addressOneLine = (a: AddressFields): string =>
  [[a.firstName, a.lastName].filter(Boolean).join(" "), a.company, a.address1, a.address2, [a.zip, a.city].filter(Boolean).join(" "), a.countryCode].filter(Boolean).join(", ");
