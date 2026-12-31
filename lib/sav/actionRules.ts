import { isVoluntaryReturnReason, type ReturnRefundQuote } from "./returnFees";
import { REQUEST_DATE_UNKNOWN, type SavReturnFile } from "./returnFiles";
import { SAV_SELF_DECIDE_MAX_CHF, type Decision, type SavOrder } from "./rules";

/**
 * Who may press which SAV button, and how a refund is laid out. Pure: no database, no network.
 * The verdicts come from lib/sav/rules.ts; this file only turns "possible / owner agreement / not possible"
 * into yes or no for one person, one action, one amount.
 */

export type SavActionKind = "CANCEL" | "GESTURE" | "REFUND_SHIPPING" | "ADDRESS_CHANGE" | "RETURN_REFUND" | "RETURN_REFUSE";
export const SAV_ACTION_KINDS: readonly SavActionKind[] = ["CANCEL", "GESTURE", "REFUND_SHIPPING", "ADDRESS_CHANGE", "RETURN_REFUND", "RETURN_REFUSE"];

/** How a returned article is paid back: to the card / original payment (in full), or as store credit (+10 CHF). */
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
 * what is not yet received and checked, and every purchase (a rebuy is never the SAV's). Since 2026-12-26 (« plafond 1k
 * dans tous les cas ») the amount limit per order holds for her in every case: above it, Théo's agreement opens it.
 * SAV_DECIDES_ALONE=0 in the
 * server settings gives the decision back to Théo at once (no deploy): the SAV is then asked to use « Demander à Théo ».
 */
export const savDecidesAloneNow = (env: NodeJS.ProcessEnv = process.env): boolean => env.SAV_DECIDES_ALONE !== "0";
const decidesAlone = (role: ActorRole, savDecidesAlone: boolean) => role === "admin" || (role === "sav" && savDecidesAlone);
/** Who settles the doubts and may type the amount of a return refund: Théo, and the SAV while she decides alone. */
export const actsAsOwner = (role: ActorRole, env: NodeJS.ProcessEnv = process.env): boolean => decidesAlone(role, savDecidesAloneNow(env));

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

/**
 * The SAV decides alone up to SAV_SELF_DECIDE_MAX_CHF refunded per order (Théo, 2026-12-15), everything counted:
 * what the shop already refunded plus this action. Above it, Théo is asked; his agreement on the action opens it.
 * Returns the sentence of the refusal, or null when the amount is within what she decides alone. Théo: never.
 */
export function overSelfDecideCap(input: { role: ActorRole; amount: number | null | undefined; totalRefunded: number | null | undefined; currency: string }): string | null {
  if (input.role === "admin") return null;
  const amount = Number(input.amount ?? 0);
  const before = Math.max(0, Number(input.totalRefunded ?? 0) || 0);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const total = round2(before + amount);
  if (total <= SAV_SELF_DECIDE_MAX_CHF) return null;
  const already = before > 0 ? ` (déjà remboursé sur cette commande : ${before.toFixed(2)} ${input.currency})` : "";
  return `Au-delà de ${SAV_SELF_DECIDE_MAX_CHF} ${input.currency} remboursés sur une commande, c'est Théo qui décide : ${total.toFixed(2)} ${input.currency} au total avec cette action${already}.`;
}

export function authorizeAction(input: {
  kind: SavActionKind;
  lineId: string | null;
  /** Amount asked (goodwill refund), or the amount the shop will refund (cancel, delivery) once it is known. */
  amount: number | null;
  role: ActorRole;
  decisions: Decision[];
  agreements: Agreement[];
  /** Goodwill refunds already made on this order from the order file. */
  gesturesDone: number;
  currency: string;
  /** What the shop already refunded on this order: the SAV's own ceiling counts it (SAV_SELF_DECIDE_MAX_CHF). */
  totalRefunded?: number | null;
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
  // Money above what the SAV decides alone: Théo's agreement on this action opens it, nothing else does.
  const capped = (auth: Authorization): Authorization => {
    if (!auth.ok || auth.requestId !== null || kind === "ADDRESS_CHANGE") return auth;
    const over = overSelfDecideCap({ role, amount: input.amount, totalRefunded: input.totalRefunded, currency: input.currency });
    if (!over) return auth;
    if (agreement) return { ok: true, requestId: agreement.id };
    return { ok: false, reason: `${over} Demander l'accord de Théo.`, ask: "AGREEMENT" };
  };

  if (decision.verdict === "ASK") {
    if (owner && kind !== "GESTURE") return capped({ ok: true, requestId: agreement?.id ?? null });
    if (!owner && !agreement) return { ok: false, reason: "Il faut l'accord de Théo : utiliser « Demander à Théo », puis revenir ici une fois l'accord donné.", ask: "AGREEMENT" };
    if (agreement && kind !== "GESTURE") return { ok: true, requestId: agreement.id };
  }

  if (kind === "GESTURE") {
    const amount = input.amount;
    if (amount === null || !Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "Indiquer le montant du geste." };
    const ceiling = decision.amount ?? 0;
    const total = round2(input.gesturesDone + amount);
    if (total <= ceiling) return capped({ ok: true, requestId: null });
    if (agreement && agreement.amount !== null && amount <= agreement.amount) return { ok: true, requestId: agreement.id };
    if (owner) return capped({ ok: true, requestId: null });
    const done = input.gesturesDone > 0 ? ` (déjà fait sur cette commande : ${input.gesturesDone.toFixed(2)} ${input.currency})` : "";
    return {
      ok: false,
      reason: agreement
        ? `L'accord de Théo couvre ${(agreement.amount ?? 0).toFixed(2)} ${input.currency} : le montant demandé le dépasse.`
        : `Sans accord, un geste va jusqu'à ${ceiling.toFixed(2)} ${input.currency}${done}. Au-delà : demander à Théo, avec le montant.`,
    };
  }
  return capped({ ok: true, requestId: agreement?.id ?? null });
}

const CONDITION_WORDS: Record<string, string> = { worn: "portée", damaged: "abîmée", wrong_item: "pas la paire vendue" };

/**
 * What a question about a return refund names in place of an order line: the return file itself. Asked from the
 * window of one file, Théo's agreement opens that file and no other of the order (an article not found on the order
 * has no line to name, and a line can come back in two files).
 */
export const returnFileKey = (returnId: string): string => `return:${returnId}`;

/** The states a return file must be in before money (or a refusal) can move: received and checked at the desk. */
function returnFileGate(file: Pick<SavReturnFile, "localStatus"> & Partial<Pick<SavReturnFile, "resent">>, what: "le remboursement" | "le refus"): Authorization | null {
  if (file.resent) return { ok: false, reason: `Ce colis a été renvoyé au client (${file.resent.trackingNumber}) : ce n'est pas un retour, rien à rembourser ici.` };
  switch (file.localStatus) {
    case "inspected":
      return null;
    case "completed":
      return { ok: false, reason: "Ce retour est déjà remboursé." };
    case "rejected":
      return { ok: false, reason: "Ce retour a déjà été refusé (fermé sans remboursement)." };
    case "canceled":
      return { ok: false, reason: "Ce retour est annulé : rien à faire ici. Si le colis arrive quand même, le comptoir retours le reçoit et la fiche rouvre la décision." };
    case "inspecting":
    case "refunding":
      return { ok: false, reason: "Une action est en cours sur ce retour : recharger la fiche dans un instant." };
    case "pending_receipt":
      return { ok: false, reason: `Le colis retour n'est pas encore reçu et contrôlé au comptoir retours : ${what} se débloque ici après le contrôle.` };
    case "failed":
      return { ok: false, reason: `Ce retour est en erreur (« Vérifier / remettre à plat » sur le dossier) : ${what} se fera ici une fois le dossier remis à plat.` };
    default:
      return { ok: false, reason: `État du retour inconnu (${file.localStatus}) : « Vérifier / remettre à plat » sur le dossier, puis revenir ici.` };
  }
}

/**
 * Refunding a return file from the order file, by the rule of 2026-12-09, from the sheet and nowhere else
 * (2026-12-16: « Suivi des retours » no longer refunds). Only once the parcel is received and checked.
 * - Théo may always refund: a doubt is listed in the preview, the amount is his (he can type it);
 * - the SAV refunds alone a voluntary return in time, at the price paid, on a pair found « ok », up to
 *   SAV_SELF_DECIDE_MAX_CHF refunded on the order. Everything else needs Théo's agreement on this refund (or on
 *   « Retour »), naming this file or one of its lines (an agreement that names neither opens nothing):
 *   - a defect or a wrong article (our fault): no fee, Théo agrees (AGREEMENT);
 *   - delivery date unknown or the 14 days passed: Théo agrees (AGREEMENT);
 *   - an article not found on the order (catalogue price), a pair found worn or damaged: Théo agrees on an amount
 *     (AMOUNT), and the refund goes up to it;
 * - a parcel that came back undelivered: paid back in full on the original payment, no window, no fee; store credit
 *   is not offered for it (no return in Shopify to carry it).
 * An agreement that names a choice (card or store credit) opens that choice only: « un avoir de 120 » is not 120 on
 * the card. Every doubt is listed in the refusal, so the question to Théo carries all of them.
 */
export function authorizeReturnRefund(input: ReturnRefundQuestion): Authorization {
  const auth = returnRefundRules(input);
  // The amount limit holds for the SAV even while she decides alone (2026-12-26); an agreement of Théo opens it.
  if (!auth.ok || auth.requestId !== null || input.role !== "sav") return auth;
  const { quote } = input;
  const byRule = input.method === "CARD" ? (quote.card?.amount ?? quote.gross) : (quote.storeCredit?.amount ?? quote.gross);
  const over = overSelfDecideCap({ role: input.role, amount: input.typedAmount ? Math.min(input.typedAmount, byRule > 0 ? byRule : input.typedAmount) : byRule, totalRefunded: input.totalRefunded, currency: input.currency ?? "CHF" });
  return over ? { ok: false, reason: `${over} Demander l'accord de Théo.`, ask: "AGREEMENT" } : auth;
}

type ReturnRefundQuestion = {
  role: ActorRole;
  file: Pick<SavReturnFile, "id" | "localStatus" | "reasonCode" | "reasonLabel" | "lineIds" | "inspection" | "items" | "requestedAt"> & Partial<Pick<SavReturnFile, "undeliverable" | "resent">>;
  quote: Pick<ReturnRefundQuote, "withinWindow" | "days" | "windowDays" | "gross"> & Partial<Pick<ReturnRefundQuote, "card" | "storeCredit">>;
  agreements: Agreement[];
  /** The choice shown. */
  method: ReturnRefundMethod;
  /** What the shop already refunded on this order (SAV_SELF_DECIDE_MAX_CHF counts it). */
  totalRefunded?: number | null;
  currency?: string;
  /** Amount typed in the window by the person who decides (a deduction, a price the order does not give). */
  typedAmount?: number | null;
  /** Tests: force the setting (default: SAV_DECIDES_ALONE in the server settings, on unless "0"). */
  savDecidesAlone?: boolean;
};

function returnRefundRules(input: ReturnRefundQuestion): Authorization {
  const { role, file, quote } = input;
  if (role !== "admin" && role !== "sav") return { ok: false, reason: "Cette action est réservée au SAV et à Théo." };
  const gate = returnFileGate(file, "le remboursement");
  if (gate) return gate;
  // Théo, or the SAV while she decides alone (2026-12-17): the doubts are listed, the amount is theirs.
  const admin = decidesAlone(role, input.savDecidesAlone ?? savDecidesAloneNow());
  const currency = input.currency ?? "CHF";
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
  const amountShown = input.method === "CARD" ? (quote.card?.amount ?? quote.gross) : (quote.storeCredit?.amount ?? quote.gross);

  if (file.undeliverable) {
    if (input.method !== "CARD") return { ok: false, reason: "Colis revenu non livré : le remboursement se fait sur le moyen de paiement d'origine, pas en avoir (il n'y a pas de retour Shopify derrière ce dossier)." };
    if (!(quote.gross > 0)) {
      return admin
        ? { ok: true, requestId: forReturn?.id ?? null }
        : { ok: false, reason: "Le prix des articles du colis est introuvable sur la commande : montant à confirmer par Théo. Demander l'accord de Théo, avec le montant à rembourser.", ask: "AMOUNT" };
    }
    const over = admin ? null : overSelfDecideCap({ role, amount: amountShown, totalRefunded: input.totalRefunded, currency });
    if (over) return forReturn ? { ok: true, requestId: forReturn.id, ...(forReturn.amount !== null ? { maxAmount: forReturn.amount } : {}) } : { ok: false, reason: `${over} Demander l'accord de Théo.`, ask: "AGREEMENT" };
    return { ok: true, requestId: forReturn?.id ?? null };
  }

  const voluntary = isVoluntaryReturnReason(file.reasonCode);
  const condition = file.inspection?.condition ?? "ok";
  const unmatched = file.items.some((i) => !i.priceFromOrder);
  const priceUnknown = !(quote.gross > 0);
  const deliveryUnknown = quote.days === null;
  const late = !deliveryUnknown && !quote.withinWindow;

  let used: Agreement | null = null;
  const doubts: { text: string; amount: boolean }[] = [];
  // The amount first: an agreement on an amount also settles the window, so Théo is asked once.
  if (priceUnknown || unmatched || condition !== "ok") {
    if (withAmount) used = withAmount;
    else {
      if (priceUnknown) doubts.push({ text: "Le prix des articles retournés est introuvable sur la commande : le montant ne peut pas être calculé.", amount: true });
      else if (unmatched) doubts.push({ text: "Article pas retrouvé sur la commande : le prix payé n'est pas connu (prix catalogue du dossier de retour).", amount: true });
      if (condition !== "ok") doubts.push({ text: `Au contrôle, la paire est ${CONDITION_WORDS[condition] ?? condition} : retenue ou refus à décider.`, amount: true });
    }
  }
  if (!voluntary) {
    const agreement = used ?? forReturn;
    if (agreement) used = agreement;
    else doubts.push({ text: `Motif « ${file.reasonLabel || file.reasonCode} » : défaut ou mauvais article, ce n'est pas un retour volontaire (remboursé sans frais de retour). Théo décide.`, amount: false });
  } else if (deliveryUnknown || late) {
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
  if (!admin && !used && !doubts.length) {
    const over = overSelfDecideCap({ role, amount: amountShown, totalRefunded: input.totalRefunded, currency });
    if (over) {
      if (forReturn) used = forReturn;
      else doubts.push({ text: over, amount: false });
    }
  }

  if (doubts.length) {
    // Théo settles it himself: the doubts are in the preview, the amount is his.
    if (admin) return { ok: true, requestId: forReturn?.id ?? null };
    const text = doubts.map((d) => d.text).join(" ");
    // Théo agreed to the other choice: said, so the question asks for this one.
    const elsewhere = forRefund.length === 0 && otherChoice ? ` L'accord de Théo vaut pour ${RETURN_METHOD_PHRASE[otherChoice]}, pas pour ${RETURN_METHOD_PHRASE[input.method]}.` : "";
    if (!doubts.some((d) => d.amount)) return { ok: false, reason: `${text}${elsewhere} Demander l'accord de Théo.`, ask: "AGREEMENT" };
    const without = forRefund.length > 0 ? " L'accord de Théo ne donne pas de montant." : "";
    return { ok: false, reason: `${text}${without}${elsewhere} Montant à confirmer par Théo. Demander l'accord de Théo, avec le montant à rembourser.`, ask: "AMOUNT" };
  }
  return used && used.amount !== null ? { ok: true, requestId: used.id, maxAmount: used.amount } : { ok: true, requestId: used?.id ?? null };
}

/**
 * Closing a received return without money back (a pair worn or damaged, a return refused after the check), from the
 * sheet: Théo or the SAV, once the parcel is received and checked, with the reason written (checked at the click).
 */
export function authorizeReturnRefuse(input: { role: ActorRole; file: Pick<SavReturnFile, "localStatus"> & Partial<Pick<SavReturnFile, "undeliverable">> }): Authorization {
  if (input.role !== "admin" && input.role !== "sav") return { ok: false, reason: "Cette action est réservée au SAV et à Théo." };
  if (input.file.undeliverable) return { ok: false, reason: "Colis revenu non livré : il n'y a pas de retour Shopify à refuser. Réexpédier depuis /scan, ou rembourser depuis cette fiche." };
  return returnFileGate(input.file, "le refus") ?? { ok: true, requestId: null };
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
