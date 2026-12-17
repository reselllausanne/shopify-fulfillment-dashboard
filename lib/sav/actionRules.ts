import { isVoluntaryReturnReason, type ReturnRefundQuote } from "./returnFees";
import { REQUEST_DATE_UNKNOWN, type SavReturnFile } from "./returnFiles";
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

/** The choice in words, inside a sentence: « un accord pour un avoir ». */
export const RETURN_METHOD_PHRASE: Record<ReturnRefundMethod, string> = { CARD: "un remboursement sur la carte", STORE_CREDIT: "un avoir" };

/**
 * What a question to Théo about a return refund names as its action. Asked from the preview, it carries the choice
 * shown (card or store credit): Théo agrees to that refund, and his agreement opens that choice only. The plain
 * "RETURN_REFUND" names no choice and opens both. Stored in the free-text action of the question: no new column.
 */
export const returnRefundAction = (method: ReturnRefundMethod | null | undefined): string => (method ? `RETURN_REFUND:${method}` : "RETURN_REFUND");

/** The choice an agreement on a return refund names: null when it names none, undefined when it is not about a return refund. */
export function returnRefundAgreementMethod(action: string | null | undefined): ReturnRefundMethod | null | undefined {
  if (action === "RETURN_REFUND") return null;
  const m = /^RETURN_REFUND:(CARD|STORE_CREDIT)$/.exec(String(action ?? ""));
  return m ? (m[1] as ReturnRefundMethod) : undefined;
}

/**
 * What an agreement covers, in one line: its amount, in the shop's currency like every SAV amount, and for a return
 * refund asked from the preview the choice it opens. Null when it covers neither.
 */
export function agreementTerms(item: { action: string | null; amount: number | null }, currency = "CHF"): string | null {
  const method = returnRefundAgreementMethod(item.action);
  const parts = [item.amount !== null ? `Montant de l'accord : ${item.amount.toFixed(2)} ${currency} au plus` : null, method ? `pour ${RETURN_METHOD_PHRASE[method]}` : null].filter((p): p is string => Boolean(p));
  if (!parts.length) return null;
  const text = parts.join(", ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

export type ActorRole = "admin" | "sav" | "logistics";

/**
 * Théo, 2026-12-17: « elle peut tout faire ». The SAV decides alone the cases the rules mark "ask the owner"
 * (a pair already on its way, outside the return window, a worn pair, a gesture above the ceiling, an express fee
 * on an order that is not late). What stays closed for everyone is unchanged: what the rules mark "not possible",
 * what is not yet received and checked, and every purchase (a rebuy is never the SAV's). SAV_DECIDES_ALONE=0 in the
 * server settings gives the decision back to Théo at once (no deploy): the SAV is then asked to use « Demander à Théo ».
 */
export const savDecidesAloneNow = (env: NodeJS.ProcessEnv = process.env): boolean => env.SAV_DECIDES_ALONE !== "0";
const decidesAlone = (role: ActorRole, savDecidesAlone: boolean) => role === "admin" || (role === "sav" && savDecidesAlone);

/** An owner agreement that has not been used yet. */
export type Agreement = { id: string; action: string | null; lineId: string | null; amount: number | null };

export type Authorization =
  | {
      ok: true;
      requestId: string | null;
      /** The agreement used carries an amount: the money sent back goes up to it and no further. */
      maxAmount?: number;
    }
  | {
      ok: false;
      reason: string;
      /**
       * Théo can settle it from the window: his agreement (AGREEMENT), or his agreement on an amount he confirms
       * (AMOUNT: the question carries the amount). Absent: nothing to ask from here.
       */
      ask?: "AGREEMENT" | "AMOUNT";
    };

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
  /** Tests: force the setting (default: SAV_DECIDES_ALONE in the server settings, on unless "0"). */
  savDecidesAlone?: boolean;
}): Authorization {
  const { kind, lineId, role } = input;
  if (role !== "admin" && role !== "sav") return { ok: false, reason: "Cette action est réservée au SAV et à Théo." };
  const owner = decidesAlone(role, input.savDecidesAlone ?? savDecidesAloneNow());
  const decision = input.decisions.find((d) => d.action === kind && sameLine(d.lineId, lineId));
  if (!decision) return { ok: false, reason: "Cette action ne s'applique pas à cette commande dans son état actuel." };
  if (decision.verdict === "NO") return { ok: false, reason: decision.reason };
  const agreement = input.agreements.find((a) => a.action === kind && sameLine(a.lineId, lineId)) ?? null;

  if (decision.verdict === "ASK") {
    if (owner) return { ok: true, requestId: agreement?.id ?? null };
    if (!agreement) return { ok: false, reason: "Il faut l'accord de Théo : utiliser « Demander à Théo », puis revenir ici une fois l'accord donné." };
    if (kind !== "GESTURE") return { ok: true, requestId: agreement.id };
  }

  if (kind === "GESTURE") {
    const amount = input.amount;
    if (amount === null || !Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "Indiquer le montant du geste." };
    const ceiling = decision.amount ?? 0;
    const total = round2(input.gesturesDone + amount);
    if (total <= ceiling) return { ok: true, requestId: null };
    if (owner) return { ok: true, requestId: agreement?.id ?? null };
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
 * What a question about a return refund names in place of an order line: the return file itself. Asked from the
 * window of one file, Théo's agreement opens that file and no other of the order (an article not found on the order
 * has no line to name, and a line can come back in two files).
 */
export const returnFileKey = (returnId: string): string => `return:${returnId}`;

/**
 * Refunding a return file from the order file, by the rule of 2026-12-09. Only once the parcel is received and
 * checked, and only for a voluntary return (a defect or a wrong article is decided with Théo, without fee).
 * What the order file cannot vouch for is refused, and only Théo's agreement on this refund (or on « Retour », for
 * the window), naming this file or one of its lines, opens it (an agreement that names neither opens nothing):
 * - the amount. An article not found on the order is priced from the catalogue, not at what was paid: refused for
 *   everyone, like a missing price. A pair found worn or damaged at the check takes a deduction Théo decides (he may
 *   refund it himself). Only an agreement that carries an amount opens these, and the refund goes up to that amount;
 * - the window. Delivery date unknown: the 14 days cannot be checked, refused for everyone. Asked after the 14 days:
 *   Théo may refund it himself.
 * An agreement that names a choice (card or store credit) opens that choice only: « un avoir de 120 » is not 120 on
 * the card. Every doubt is listed in the refusal, so the question to Théo carries all of them.
 */
export function authorizeReturnRefund(input: {
  role: ActorRole;
  file: Pick<SavReturnFile, "id" | "localStatus" | "reasonCode" | "reasonLabel" | "lineIds" | "inspection" | "items" | "requestedAt">;
  quote: Pick<ReturnRefundQuote, "withinWindow" | "days" | "windowDays" | "gross">;
  agreements: Agreement[];
  /** The choice shown. */
  method: ReturnRefundMethod;
  /** Tests: force the setting (default: SAV_DECIDES_ALONE in the server settings, on unless "0"). */
  savDecidesAlone?: boolean;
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
    case "canceled":
      return { ok: false, reason: "Ce retour est annulé : le rouvrir dans « Suivi des retours » si le colis arrive quand même." };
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
  const admin = decidesAlone(role, input.savDecidesAlone ?? savDecidesAloneNow());
  const fileKey = returnFileKey(file.id);
  const covers = (a: Agreement) => a.lineId !== null && (a.lineId === fileKey || file.lineIds.includes(a.lineId));
  // The caller gives the agreements newest first: Théo's latest answer counts.
  const onRefund = input.agreements.filter((a) => returnRefundAgreementMethod(a.action) !== undefined && covers(a));
  const forRefund = onRefund.filter((a) => {
    const named = returnRefundAgreementMethod(a.action);
    return named === null || named === input.method;
  });
  const otherChoice = onRefund.map((a) => returnRefundAgreementMethod(a.action)).find((m): m is ReturnRefundMethod => Boolean(m) && m !== input.method) ?? null;
  const withAmount = forRefund.find((a) => a.amount !== null) ?? null;
  const forReturn = forRefund[0] ?? input.agreements.find((a) => a.action === "RETURN" && covers(a)) ?? null;
  const condition = file.inspection?.condition ?? "ok";
  const unmatched = file.items.some((i) => !i.priceFromOrder);
  const deliveryUnknown = quote.days === null;
  const late = !deliveryUnknown && !quote.withinWindow;

  let used: Agreement | null = null;
  const doubts: { text: string; amount: boolean }[] = [];
  // The amount first: an agreement on an amount also settles the window, so Théo is asked once.
  if (unmatched || condition !== "ok") {
    if (withAmount) used = withAmount;
    else {
      if (unmatched) doubts.push({ text: "Article pas retrouvé sur la commande : le prix payé n'est pas connu (prix catalogue du dossier de retour).", amount: true });
      if (condition !== "ok" && !admin) doubts.push({ text: `Au contrôle, la paire est ${CONDITION_WORDS[condition] ?? condition} : retenue ou refus à décider.`, amount: true });
    }
  }
  if (deliveryUnknown || (late && !admin)) {
    const agreement = used ?? forReturn;
    if (agreement) used = agreement;
    else if (deliveryUnknown) doubts.push({ text: `Date de livraison inconnue : le délai de ${quote.windowDays} jours ne peut pas être vérifié.`, amount: false });
    else {
      const text = file.requestedAt
        ? `Retour demandé ${quote.days} jours après la livraison (délai : ${quote.windowDays} jours).`
        : `Dossier de retour ouvert ${quote.days} jours après la livraison (${REQUEST_DATE_UNKNOWN} ; délai : ${quote.windowDays} jours).`;
      doubts.push({ text, amount: false });
    }
  }

  if (doubts.length) {
    const text = doubts.map((d) => d.text).join(" ");
    // Théo agreed to the other choice: said, so the question asks for this one.
    const elsewhere = forRefund.length === 0 && otherChoice ? ` L'accord de Théo vaut pour ${RETURN_METHOD_PHRASE[otherChoice]}, pas pour ${RETURN_METHOD_PHRASE[input.method]}.` : "";
    if (admin) return { ok: false, reason: `${text}${elsewhere} Faire le remboursement dans « Suivi des retours ».` };
    if (!doubts.some((d) => d.amount)) return { ok: false, reason: `${text}${elsewhere} Demander l'accord de Théo.`, ask: "AGREEMENT" };
    const without = forRefund.length > 0 ? " L'accord de Théo ne donne pas de montant." : "";
    return { ok: false, reason: `${text}${without}${elsewhere} Montant à confirmer par Théo. Demander l'accord de Théo, avec le montant à rembourser.`, ask: "AMOUNT" };
  }
  return used && used.amount !== null ? { ok: true, requestId: used.id, maxAmount: used.amount } : { ok: true, requestId: used?.id ?? null };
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
