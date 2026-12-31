import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import {
  actsAsOwner,
  addressOneLine,
  authorizeAction,
  authorizeReturnRefund,
  authorizeReturnRefuse,
  cancelMode,
  checkAddress,
  splitRefund,
  type ActorRole,
  type AddressFields,
  type Agreement,
  type Authorization,
  type RefundPart,
  type ReturnRefundMethod,
  type SavActionKind,
} from "./actionRules";
import { normalizeOrderName } from "./orderFacts";
import type { OrderFile } from "./orderFile";
import { isVoluntaryReturnReason, splitStoreCredit, type ReturnRefundQuote } from "./returnFees";
import { REQUEST_DATE_UNKNOWN, quoteReturnFile, returnCoverage, returnRequestDate, type SavReturnFile } from "./returnFiles";

/**
 * The SAV buttons that change an order in the shop: cancel and refund a line (or the whole order), refund
 * the delivery fee, goodwill refund, change the delivery address, refund a received return (card in full or
 * store credit +10 CHF, EU in full: final rule of 2026-12-20, lib/sav/returnFees.ts).
 *
 * - Off unless SAV_ACTIONS_ENABLED is set: the preview always works (it only reads), the execution refuses.
 * - The rules are checked again on the live order at the moment of the click, whatever the screen showed.
 * - Every action is written to SavAction before the shop is called. The same opKey is the same action: a
 *   retry or a double click cannot refund twice (the key is also given to the shop for refunds; a return is
 *   also locked on its own file while it is processed).
 * - A refund cannot be taken back. An address change can: the journal keeps the previous address.
 * - Store credit bonus: Shopify refunds at most what was paid, so the return refunds the paid price as store credit
 *   and the bonus is credited apart (storeCreditAccountCredit), only once the refund went through. The bonus has
 *   its own journal row, keyed by the return file: it is credited once, whatever the retries.
 */

/** The refusal of the server when the buttons are switched off: the same words on every screen. */
export const SAV_ACTIONS_OFF = "Actions désactivées sur le serveur";

export class SavActionError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

export const isSavActionsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => ["1", "true", "yes", "on"].includes(String(env.SAV_ACTIONS_ENABLED ?? "").trim().toLowerCase());

/**
 * RETURN_CREDIT_BONUS: the bonus of a store credit refund, journaled apart (never a preview of its own).
 * RETURN_REFUSE: a received return closed without money back.
 */
export type ActionMode = "CANCEL_ORDER" | "CANCEL_LINE" | "REFUND_SHIPPING" | "GESTURE" | "ADDRESS_CHANGE" | "RETURN_CARD" | "RETURN_STORE_CREDIT" | "RETURN_CREDIT_BONUS" | "RETURN_REFUSE";

export type ActionInput = {
  orderName: string;
  kind: SavActionKind;
  lineId?: string | null;
  amount?: number | null;
  address?: Partial<Record<keyof AddressFields, unknown>> | null;
  /** Return refund: the return file (MarketplaceReturn id) and how the money goes back. */
  returnId?: string | null;
  method?: ReturnRefundMethod | null;
  /** Execution only: the internal note; for a refusal, the reason (required). */
  note?: string | null;
};

export type ActionPreview = {
  kind: SavActionKind;
  mode: ActionMode;
  orderName: string;
  lineId: string | null;
  /** Money that goes back to the customer. */
  amount: number;
  currency: string;
  /** Where it goes back. */
  methods: { label: string; amount: number }[];
  /** What the action covers, article by article (and the delivery fee when it is refunded). */
  items: { label: string; quantity: number; amount: number }[];
  /** What happens, in plain sentences. */
  summary: string[];
  /** What the shop itself sends to the customer. */
  customerNotice: string;
  /** False for a refund: money sent back cannot be recalled. */
  reversible: boolean;
  /** Whether the buttons are switched on at all. */
  enabled: boolean;
  authorization: Authorization;
  /** Return refund only: the file, the method shown, and both choices with their amounts. */
  returnId: string | null;
  method: ReturnRefundMethod | null;
  returnQuote: ReturnRefundQuote | null;
  /** Théo on a return refund: the amount is his, he may type another one (sent back as `amount`). */
  amountEditable: boolean;
};

export type SavActionRow = {
  id: string;
  orderName: string;
  lineId: string | null;
  action: SavActionKind;
  mode: ActionMode;
  amount: number | null;
  currency: string | null;
  note: string | null;
  status: "PENDING" | "DONE" | "FAILED";
  error: string | null;
  by: string;
  createdAt: string;
  updatedAt: string;
  /** Address before an address change, to put it back. */
  previousAddress: AddressFields | null;
  /** Return refund and its bonus: the return file. */
  returnId: string | null;
  /** Store credit refund of a return: the bonus owed on top, credited apart (its own row, mode RETURN_CREDIT_BONUS). */
  bonusDue: number | null;
};

/** The bonus of a store credit refund, credited apart once the refund went through. */
export type ReturnBonusOutcome = {
  returnId: string;
  amount: number;
  currency: string;
  /** DONE: credited (or found already credited). FAILED: not credited, « Réessayer le bonus » never credits twice. */
  status: "DONE" | "PENDING" | "FAILED";
  /** Why it is not credited, in plain words. */
  error: string | null;
  action: SavActionRow | null;
};

type GqlResult<T> = { data: T; errors?: { message: string }[] };
export type SavActionDeps = {
  gql: <T>(query: string, variables: Record<string, unknown>, options?: { estimatedQueryCost?: number; maxAttempts?: number }) => Promise<GqlResult<T>>;
  /** The live order file of exactly this order, or null. */
  loadFile: (orderName: string) => Promise<OrderFile | null>;
  notify: (message: { title: string; message: string }) => Promise<unknown>;
  enabled: () => boolean;
  now: () => Date;
  /**
   * Refund a received Shopify return through the return itself (the return flow of the ops console: it is
   * processed and closed in Shopify, its file is marked refunded). Throws with a status on refusal.
   */
  refundReturn: (input: { id: string; method: "original" | "store_credit"; amount: number; reason: string; by: string; notifyCustomer?: boolean }) => Promise<{ ok: boolean; shopifyStatus?: string | null }>;
  /**
   * The shop's own mail for a refunded return (lib/sav/returnMail.ts), in the customer's language. When `ready()`,
   * Shopify's refund notification is switched off and this mail goes instead. Absent: Shopify notifies as before.
   */
  returnMail?: {
    ready: () => boolean;
    send: (to: string, facts: import("./returnMail").ReturnRefundedFacts, language: "fr" | "de" | "en") => Promise<{ sent: boolean; reason?: string }>;
  };
  /** Close a received Shopify return without money back (returnClose, file rejected, SAV task closed). Throws with a status on refusal. */
  refuseReturn: (input: { id: string; reason: string; by: string }) => Promise<{ ok: boolean }>;
  /**
   * An undelivered parcel's file, once its refund went through the order (refundCreate): the file is marked
   * refunded and its SAV task closed. Never throws (the refund is done whatever happens here).
   */
  completeReturnFile: (input: { id: string; amount: number; currency: string; reason: string; by: string; refundId: string | null }) => Promise<boolean>;
};

const PREVIEW_QUERY = /* GraphQL */ `
query SavRefundPreview($id: ID!, $lines: [RefundLineItemInput!], $shipping: Boolean, $full: Boolean) {
  order(id: $id) {
    id
    suggestedRefund(refundLineItems: $lines, refundShipping: $shipping, suggestFullRefund: $full) {
      amountSet { shopMoney { amount currencyCode } }
      maximumRefundableSet { shopMoney { amount } }
      suggestedTransactions {
        gateway
        formattedGateway
        amountSet { shopMoney { amount } }
        maximumRefundableSet { shopMoney { amount } }
        parentTransaction { id }
      }
    }
  }
}`;

const REFUND_MUTATION = /* GraphQL */ `
mutation SavRefundCreate($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) {
    refund { id totalRefundedSet { shopMoney { amount } } }
    userErrors { field message }
  }
}`;

const CANCEL_MUTATION = /* GraphQL */ `
mutation SavOrderCancel($orderId: ID!, $reason: OrderCancelReason!, $notify: Boolean, $note: String) {
  orderCancel(orderId: $orderId, refundMethod: { originalPaymentMethodsRefund: true }, restock: true, reason: $reason, notifyCustomer: $notify, staffNote: $note) {
    job { id }
    orderCancelUserErrors { field message }
  }
}`;

const ADDRESS_MUTATION = /* GraphQL */ `
mutation SavOrderAddress($input: OrderInput!) {
  orderUpdate(input: $input) {
    order { id }
    userErrors { field message }
  }
}`;

/**
 * The store credit bonus of a return. Shopify takes no idempotency key on this mutation (none on 2026-07): the journal
 * row keyed by the return file is the lock, and it is sent once per attempt (maxAttempts 1, no transport retry).
 * No `notify`: Shopify's default sends no e-mail for it, the prepared reply announces the total.
 * Needs the write_store_credit_account_transactions scope.
 */
const BONUS_MUTATION = /* GraphQL */ `
mutation SavReturnBonusCredit($id: ID!, $creditInput: StoreCreditAccountCreditInput!) {
  storeCreditAccountCredit(id: $id, creditInput: $creditInput) {
    storeCreditAccountTransaction { id amount { amount currencyCode } account { id balance { amount currencyCode } } }
    userErrors { field message }
  }
}`;

/** Credits on the customer's store credit account since a moment: did an unclear attempt credit the bonus after all? */
const BONUS_LOOKUP_QUERY = /* GraphQL */ `
query SavReturnBonusLookup($id: ID!, $accounts: String!, $credits: String!) {
  customer(id: $id) {
    storeCreditAccounts(first: 2, query: $accounts) {
      nodes {
        id
        transactions(first: 20, reverse: true, query: $credits) {
          nodes {
            amount { amount currencyCode }
            createdAt
            event
            ... on StoreCreditAccountCreditTransaction { id }
          }
        }
      }
    }
  }
}`;

/** The documents sent to the shop, exported so they can be checked against its schema. */
export const SAV_ACTION_DOCUMENTS = { preview: PREVIEW_QUERY, refund: REFUND_MUTATION, cancel: CANCEL_MUTATION, address: ADDRESS_MUTATION, bonus: BONUS_MUTATION, bonusLookup: BONUS_LOOKUP_QUERY } as const;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const orderGid = (id: string) => `gid://shopify/Order/${id}`;
const lineGid = (id: string) => `gid://shopify/LineItem/${id}`;
const STALE_PENDING_MS = 10 * 60_000;

/** The journal key of a return's bonus: one row per return file, so it is credited once. */
export const returnBonusKey = (returnId: string): string => `return-bonus-${returnId}`;
/** After an unclear attempt, the shop is read again only once the call has surely ended. */
const BONUS_RECHECK_AFTER_MS = 2 * 60_000;
/** Credits looked at start this long before the first unclear attempt (clocks of the shop and of the server differ a little). */
const BONUS_LOOKUP_MARGIN_MS = 60_000;
/** Journal keys reserved for the bonus rows: never taken by an action sent from a screen. */
const BONUS_KEY_PREFIX = "return-bonus-";
/** Store credit movements that come from an order, never from a bonus credited by hand. */
const ORDER_CREDIT_EVENTS = new Set(["ORDER_REFUND", "ORDER_CANCELLATION", "ORDER_PAYMENT", "RECURRING_PAYMENT", "PAYMENT_FAILURE", "PAYMENT_RETURNED", "TAX_FINALIZATION"]);
const BONUS_BUSY = "Le bonus de ce retour est déjà en cours : patienter quelques secondes puis recharger la fiche.";
/** The shop token lacks the store credit scopes: nothing was credited, the retry works once the scope is added. */
export const BONUS_SCOPE_MISSING =
  "Bonus non crédité : droit Shopify manquant (write_store_credit_account_transactions et read_store_credit_account_transactions). Rien n'a été crédité ; « Réessayer le bonus » une fois le droit ajouté à l'app Shopify.";
const BONUS_LOOKUP_SCOPE_MISSING =
  "Impossible de vérifier le compte d'avoir du client : droit Shopify manquant (read_store_credit_account_transactions). Rien n'a été crédité ; « Réessayer le bonus » une fois le droit ajouté à l'app Shopify.";
/** Shopify refuses for a missing access scope (GraphQL ACCESS_DENIED, or an HTTP 401/403). */
const scopeMissing = (text: string, code?: unknown): boolean =>
  /ACCESS_DENIED/i.test(String(code ?? "")) || /access denied|access scope|store_credit_account_transactions|Shopify HTTP 40[13]/i.test(text);
const BONUS_UNCLEAR = "Pas de réponse claire de Shopify pour le bonus : « Réessayer le bonus » regarde d'abord le compte d'avoir du client, il ne crédite jamais deux fois.";

type Plan = {
  file: OrderFile;
  preview: ActionPreview;
  parts: RefundPart[];
  quantity: number;
  address: { previous: AddressFields | null; next: AddressFields } | null;
  cancelReason: "CUSTOMER" | "INVENTORY";
  /** Return refund: the file refunded. */
  returnFile: SavReturnFile | null;
  /** Store credit refund of a return: what the return refunds, and the bonus credited apart. */
  split: { refund: number; bonus: number } | null;
  /** Undelivered parcel refunded through the order: the order lines given back (restockType NO_RESTOCK). */
  refundLines: { lineItemId: string; quantity: number }[] | null;
};

const DAY_FMT = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });
const dayOf = (iso: string | null | undefined) => (iso && !Number.isNaN(new Date(iso).getTime()) ? DAY_FMT.format(new Date(iso)) : "date inconnue");
const itemLabel = (title: string, size: string | null | undefined) => `${title}${size ? ` (${size})` : ""}`;

/** Return refunds recorded in the journal, by return file. */
const journalReturnId = (result: Prisma.JsonValue | null | undefined): string | null => {
  const r = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : null;
  return r && typeof r.returnId === "string" ? r.returnId : null;
};

const CONDITION_WORDS: Record<string, string> = { worn: "portée", damaged: "abîmée", wrong_item: "pas la paire vendue" };

const RETURN_METHOD_LABEL: Record<ReturnRefundMethod, string> = {
  CARD: "Moyen de paiement d'origine (carte, TWINT)",
  STORE_CREDIT: "Avoir sur le compte client",
};

/** The two lines of a store credit refund, in the preview. */
export const STORE_CREDIT_REFUND_LABEL = "Remboursement en avoir";
export const storeCreditBonusLabel = (bonusPercent: number, capped: boolean): string =>
  capped ? "Bonus avoir (plafonné par l'accord de Théo)" : bonusPercent > 0 ? `Bonus avoir ${bonusPercent} %` : "Bonus avoir";

/**
 * EU withdrawal (delivered in the EU, voluntary return): what becomes of the delivery cost, said to the agent. The
 * return refund pays back the articles only; the standard delivery cost is owed too when the whole order comes back
 * (lib/sav/returnFees.ts). Words only: nothing is refunded from here; the delivery button is offered by the order
 * rules (lib/sav/rules.ts: whole order withdrawn, parcel back, no express paid).
 */
function euDeliveryLine(file: OrderFile, ret: SavReturnFile, shippingRefunded: boolean): string {
  const { order } = file;
  const law = "Droit de rétractation UE";
  if (!(order.shippingPaid > 0)) return `${law} : la livraison était offerte sur cette commande, aucun frais de livraison à rembourser.`;
  if (shippingRefunded) return `${law} : les frais de livraison ont déjà été remboursés depuis la fiche.`;
  if (order.shippingPaid - (order.shippingRefunded ?? 0) < 0.005) return `${law} : les frais de livraison ont déjà été remboursés.`;
  const coverage = returnCoverage(ret, order.lines, file.returns ?? []);
  if (coverage === "PARTIAL") return `${law}, retour partiel : les frais de livraison restent acquis pour les articles que le client garde, ils ne sont pas remboursés.`;
  const paid = `${order.shippingPaid.toFixed(2)} ${order.currency} de livraison ${order.express ? "express payés : seul le coût d'une livraison standard est dû" : "payés"}`;
  // The button exists only where the order rules offer it (lib/sav/rules.ts): the line never sends to a button that is not there.
  // An express order: the button refunds the whole delivery, more than the standard cost owed, so the admin it is.
  const how = order.express
    ? "dans l'admin Shopify, pour la part standard seulement (le bouton « Rembourser la livraison » rembourserait aussi le supplément express)"
    : file.assessment.decisions.some((d) => d.action === "REFUND_SHIPPING" && d.verdict !== "NO")
      ? "avec le bouton « Rembourser la livraison »"
      : "dans l'admin Shopify (le bouton « Rembourser la livraison » n'est pas proposé sur cette commande)";
  const due = `les frais de livraison standard sont aussi à rembourser (${paid}), ${how}`;
  if (coverage === "WHOLE") return `${law} : toute la commande revient, ${due}.`;
  if (coverage === "OTHER_RETURNS") return `${law} : le reste de la commande est dans un autre dossier de retour. Si toute la commande revient, ${due}, une seule fois.`;
  return `${law} : la fiche ne peut pas dire si toute la commande revient (les articles du retour ne sont pas tous retrouvés sur la commande). Si c'est le cas, ${due}.`;
}

/**
 * A received return, refunded by the rule of 2026-12-09. Reads only: the amounts come from the paid price of the
 * returned articles (lib/sav/returnFiles.ts), the delivery country, the delivery date and the customer's request
 * date (the file date when unknown, and the preview says so). An agreement of Théo on an amount caps the refund:
 * a deduction he decided on a worn pair is what goes back, never more than the rule gives.
 * Store credit is shown as it is done: the return refunds the paid price, the bonus is credited apart.
 */
async function planReturnRefund(args: {
  input: ActionInput;
  role: ActorRole;
  file: OrderFile;
  agreements: Agreement[];
  done: { action: string; result: Prisma.JsonValue | null }[];
  enabled: boolean;
  gql: SavActionDeps["gql"];
}): Promise<Plan> {
  const { input, file } = args;
  const { order } = file;
  const ret = (file.returns ?? []).find((r) => r.id === String(input.returnId ?? "")) ?? null;
  if (!ret) throw new SavActionError("Dossier de retour introuvable sur cette commande.", 404);
  const method: ReturnRefundMethod | null = input.method === "CARD" || input.method === "STORE_CREDIT" ? input.method : null;
  if (!method) throw new SavActionError("Choisir comment rembourser : sur la carte ou en avoir.");
  // Théo, or the SAV while she decides alone (2026-12-17): the doubts are hers, and so is the amount.
  const admin = actsAsOwner(args.role);
  const country = order.shippingCountry ?? file.address?.countryCode ?? null;
  const quote = quoteReturnFile(ret, { currency: order.currency, countryCode: country });
  const asked = returnRequestDate(ret);
  const already = args.done.some((d) => d.action === "RETURN_REFUND" && journalReturnId(d.result) === ret.id);
  // The amount typed in the window: it replaces the rule's (a deduction on a worn pair, a price the order does not give).
  const typed = admin && input.amount !== null && input.amount !== undefined && Number.isFinite(Number(input.amount)) && Number(input.amount) > 0 ? round2(Number(input.amount)) : null;
  let authorization: Authorization = already
    ? { ok: false, reason: "Ce retour a déjà été remboursé depuis la fiche." }
    : authorizeReturnRefund({ role: args.role, file: ret, quote, agreements: args.agreements, method, totalRefunded: order.totalRefunded, currency: order.currency, typedAmount: typed });
  // Store credit goes to the customer's account: an order without one cannot take it.
  if (authorization.ok && method === "STORE_CREDIT" && !file.customer.id) {
    authorization = { ok: false, reason: "Cette commande n'a pas de compte client : un avoir n'est pas possible. Rembourser sur la carte, ou voir avec Théo." };
  }
  const cap = authorization.ok && authorization.maxAmount !== undefined ? authorization.maxAmount : null;
  const capAt = (n: number) => (cap !== null ? Math.min(n, cap) : n);
  const money = (n: number) => `${n.toFixed(2)} ${order.currency}`;
  const summary: string[] = [`Retour${ret.name ? ` ${ret.name}` : ""} : ${ret.items.map((i) => `${i.quantity > 1 ? `${i.quantity} × ` : ""}${itemLabel(i.title, i.size)}`).join(", ")}, payé ${money(quote.gross)}.`];
  const items = ret.items.map((i) => ({ label: `${itemLabel(i.title, i.size)}${i.priceFromOrder ? "" : " (prix catalogue)"}`, quantity: i.quantity, amount: round2(i.unitPrice * i.quantity) }));
  const base = { kind: "RETURN_REFUND" as const, orderName: order.name, lineId: ret.lineIds[0] ?? null, currency: order.currency, items, reversible: false, enabled: args.enabled, returnId: ret.id, method, returnQuote: quote, amountEditable: admin };
  const rest = { file, quantity: 0, address: null, cancelReason: "CUSTOMER" as const, returnFile: ret };

  if (ret.undeliverable) {
    // No Shopify return behind the file: the order itself refunds the lines (refundCreate), in full.
    summary.push(`Colis revenu non livré (${ret.reasonLabel ?? "retour à l'expéditeur"}), reçu au comptoir le ${dayOf(ret.createdAt)} : remboursé en entier, sans frais de retour, sur le moyen de paiement d'origine.`);
    const lines = ret.items.filter((i) => i.lineId);
    if (authorization.ok && lines.length === 0) authorization = { ok: false, reason: "Les articles du colis ne sont pas retrouvés sur la commande : rien à rembourser depuis la fiche. Voir avec Théo." };
    let parts: RefundPart[] = [];
    let amount = typed ?? quote.card.amount;
    if (lines.length) {
      const { data, errors } = await args.gql<{ order: { suggestedRefund: any } | null }>(
        PREVIEW_QUERY,
        { id: orderGid(file.shopifyOrderId), lines: lines.map((i) => ({ lineItemId: lineGid(i.lineId!), quantity: i.quantity, restockType: "NO_RESTOCK" })), shipping: false, full: null },
        { estimatedQueryCost: 30, maxAttempts: 2 }
      );
      const suggested = data?.order?.suggestedRefund;
      if (errors?.length || !suggested) throw new SavActionError("La boutique n'a pas pu calculer le remboursement : réessayer dans un instant.", 502);
      const sources = ((suggested.suggestedTransactions ?? []) as any[])
        .filter((t) => t?.parentTransaction?.id && t?.gateway)
        .map((t) => ({ parentId: String(t.parentTransaction.id), gateway: String(t.gateway), label: String(t.formattedGateway ?? t.gateway).replace(/\s+/g, " ").trim(), max: num(t.maximumRefundableSet?.shopMoney?.amount ?? t.amountSet?.shopMoney?.amount) }));
      const byShop = round2(num(suggested.amountSet?.shopMoney?.amount));
      // What the shop computes for these lines is what it will accept; Théo's amount or his cap can only lower it.
      amount = capAt(typed !== null ? Math.min(typed, byShop > 0 ? byShop : typed) : byShop > 0 ? byShop : quote.card.amount);
      const split = amount > 0 ? splitRefund(amount, sources) : null;
      if (amount > 0 && !split) {
        if (authorization.ok) authorization = { ok: false, reason: `Ce montant dépasse ce qui peut encore être remboursé sur cette commande (${round2(sources.reduce((a, s) => a + s.max, 0)).toFixed(2)} ${order.currency}).` };
      } else parts = split ?? [];
      if (byShop > 0 && Math.abs(byShop - quote.gross) > 0.005 && typed === null) summary.push(`La boutique compte ${money(byShop)} pour ces articles (prix payé après remises) : c'est ce montant qui est remboursé.`);
    }
    if (typed !== null) summary.push(`Montant de Théo : ${money(amount)}${amount < quote.card.amount ? ` (la règle donne ${money(quote.card.amount)})` : ""}.`);
    if (cap !== null) summary.push(`Accord de Théo sur le montant : ${money(cap)} au plus.`);
    summary.push("Les frais de livraison ne sont pas remboursés ici (bouton « Rembourser la livraison » si besoin). La paire n'est pas remise en stock par ce remboursement : le comptoir retours l'a déjà reprise.");
    summary.push("Le dossier est ensuite marqué remboursé et sa tâche SAV se ferme toute seule.");
    if (amount > 0) summary.push("Un remboursement ne peut pas être repris une fois lancé.");
    return {
      ...rest,
      preview: {
        ...base,
        mode: "RETURN_CARD",
        amount,
        methods: parts.map((p) => ({ label: p.label, amount: p.amount })),
        summary,
        customerNotice: "Par défaut, la boutique envoie au client son e-mail de remboursement.",
        authorization,
      },
      parts,
      split: null,
      refundLines: lines.map((i) => ({ lineItemId: lineGid(i.lineId!), quantity: i.quantity })),
    };
  }

  const card = typed ?? capAt(quote.card.amount);
  const credit = typed ?? capAt(quote.storeCredit.amount);
  const amount = method === "CARD" ? card : credit;
  const split = method === "STORE_CREDIT" ? splitStoreCredit(credit, quote.gross > 0 ? quote.gross : credit) : null;
  const voluntary = isVoluntaryReturnReason(ret.reasonCode);
  const byTheo = typed !== null ? "montant de Théo" : "montant confirmé par Théo";

  if (ret.items.some((i) => !i.priceFromOrder)) summary.push("Article pas retrouvé sur la commande : prix catalogue du dossier de retour, pas forcément le prix payé.");
  if (!voluntary) summary.push(`Motif « ${ret.reasonLabel || ret.reasonCode || "défaut"} » : pas un retour volontaire, remboursé sans frais de retour.`);
  const askedOn = asked.known ? `retour demandé le ${dayOf(asked.at)}` : `dossier de retour ouvert le ${dayOf(asked.at)} (${REQUEST_DATE_UNKNOWN})`;
  summary.push(
    quote.days === null
      ? `Date de livraison inconnue : le délai de ${quote.windowDays} jours ne peut pas être vérifié (${askedOn}).`
      : `Livré le ${dayOf(ret.deliveredAt)}, ${askedOn} : ${quote.days} jour${quote.days > 1 ? "s" : ""}, ${quote.withinWindow ? "dans le délai" : "hors délai"} de ${quote.windowDays} jours.`
  );
  if (ret.inspection && ret.inspection.condition !== "ok") summary.push(`Au contrôle, la paire est ${CONDITION_WORDS[ret.inspection.condition] ?? ret.inspection.condition}${ret.inspection.note ? ` (${ret.inspection.note})` : ""}.`);
  if (!authorization.ok && authorization.ask === "AMOUNT") summary.push("Montant à confirmer par Théo : les montants ci-dessous ne sont que le calcul de la règle.");
  if (cap !== null) summary.push(`Accord de Théo sur le montant : ${money(cap)} au plus.`);
  if (typed !== null) summary.push(`Montant de Théo : ${money(typed)} (la règle donne ${money(method === "CARD" ? quote.card.amount : quote.storeCredit.amount)}).`);
  if (method === "CARD") {
    summary.push(
      card !== quote.card.amount
        ? `${money(card)} remboursés sur le moyen de paiement d'origine : ${byTheo} (la règle donne ${money(quote.card.amount)}).`
        : quote.eu
          ? `Client livré dans l'UE (${String(country).toUpperCase()}) : ${money(card)} remboursés en entier sur le moyen de paiement d'origine, sans frais.`
          : quote.card.feePercent > 0
            ? `${money(card)} remboursés sur le moyen de paiement d'origine : ${money(quote.gross)} moins ${quote.card.feePercent} % de frais de retour (${money(quote.card.fee)}).`
            : `${money(card)} remboursés en entier sur le moyen de paiement d'origine, sans frais de retour.`
    );
    summary.push(`L'autre choix du client : un avoir de ${money(credit)}.`);
  } else {
    summary.push(
      credit !== quote.storeCredit.amount
        ? `Avoir de ${money(credit)} sur le compte client : ${byTheo} (la règle donne ${money(quote.storeCredit.amount)}).`
        : `Avoir de ${money(credit)} sur le compte client${quote.storeCredit.bonus > 0 ? ` : ${money(quote.gross)} plus un bonus de ${money(quote.storeCredit.bonus)}` : ""}, utilisable tout de suite dans la boutique.`
    );
    if (split && split.bonus > 0) {
      summary.push(`En deux temps : le retour rembourse ${money(split.refund)} en avoir (Shopify ne rembourse pas plus que le prix payé), puis le bonus de ${money(split.bonus)} est crédité à part sur le compte d'avoir du client, une seule fois.`);
    }
    summary.push(`L'autre choix du client : ${money(card)} sur la carte.`);
  }
  if (quote.eu && voluntary && !ret.exchange) summary.push(euDeliveryLine(file, ret, args.done.some((d) => d.action === "REFUND_SHIPPING")));
  summary.push("Le retour est ensuite fermé dans Shopify, le dossier marqué remboursé et sa tâche SAV se ferme toute seule.");
  if (amount > 0) summary.push("Un remboursement ne peut pas être repris une fois lancé.");
  if (authorization.ok && !(amount > 0)) authorization = { ok: false, reason: admin ? "Montant à rembourser inconnu : taper le montant dans la case « Montant »." : "Montant à rembourser inconnu : demander l'accord de Théo, avec le montant.", ask: admin ? undefined : "AMOUNT" };

  const methods =
    split === null
      ? [{ label: RETURN_METHOD_LABEL[method], amount }]
      : [{ label: STORE_CREDIT_REFUND_LABEL, amount: split.refund }, ...(split.bonus > 0 ? [{ label: storeCreditBonusLabel(quote.storeCredit.bonusPercent, split.bonus < quote.storeCredit.bonus), amount: split.bonus }] : [])];
  return {
    ...rest,
    preview: {
      ...base,
      mode: method === "CARD" ? "RETURN_CARD" : "RETURN_STORE_CREDIT",
      amount,
      methods,
      summary,
      customerNotice:
        split && split.bonus > 0
          ? `La boutique envoie au client son e-mail de remboursement pour ${money(split.refund)}. Le bonus de ${money(split.bonus)} est crédité sans e-mail de la boutique : la réponse préparée annonce le total.`
          : "La boutique envoie au client son e-mail de remboursement (toujours, pour un retour).",
      authorization,
    },
    parts: [],
    split,
    refundLines: null,
  };
}

/** Closing a received return without money back, from the sheet: what will happen, and who may do it. */
function planReturnRefuse(args: { input: ActionInput; role: ActorRole; file: OrderFile; enabled: boolean }): Plan {
  const { input, file } = args;
  const { order } = file;
  const ret = (file.returns ?? []).find((r) => r.id === String(input.returnId ?? "")) ?? null;
  if (!ret) throw new SavActionError("Dossier de retour introuvable sur cette commande.", 404);
  const authorization = authorizeReturnRefuse({ role: args.role, file: ret });
  const summary = [
    `Retour${ret.name ? ` ${ret.name}` : ""} : ${ret.items.map((i) => `${i.quantity > 1 ? `${i.quantity} × ` : ""}${itemLabel(i.title, i.size)}`).join(", ")}.`,
    ...(ret.inspection ? [`Au contrôle, la paire est ${ret.inspection.condition === "ok" ? "en bon état" : (CONDITION_WORDS[ret.inspection.condition] ?? ret.inspection.condition)}${ret.inspection.note ? ` (${ret.inspection.note})` : ""}.`] : []),
    "Le retour est fermé dans Shopify sans remboursement, le dossier marqué refusé et sa tâche SAV se ferme toute seule, avec la raison.",
    "La raison est obligatoire : elle reste dans le journal et sur le dossier. La paire reste chez nous : voir avec le client si elle lui est renvoyée (à ses frais) ou gardée.",
  ];
  return {
    file,
    preview: {
      kind: "RETURN_REFUSE",
      mode: "RETURN_REFUSE",
      orderName: order.name,
      lineId: ret.lineIds[0] ?? null,
      amount: 0,
      currency: order.currency,
      methods: [],
      items: ret.items.map((i) => ({ label: itemLabel(i.title, i.size), quantity: i.quantity, amount: round2(i.unitPrice * i.quantity) })),
      summary,
      customerNotice: "La boutique n'envoie rien au client : lui écrire la décision avec la réponse préparée.",
      reversible: false,
      enabled: args.enabled,
      authorization,
      returnId: ret.id,
      method: null,
      returnQuote: null,
      amountEditable: false,
    },
    parts: [],
    quantity: 0,
    address: null,
    cancelReason: "CUSTOMER",
    returnFile: ret,
    split: null,
    refundLines: null,
  };
}

const toRow = (r: {
  id: string;
  orderName: string;
  lineId: string | null;
  action: string;
  mode: string;
  amount: Prisma.Decimal | null;
  currency: string | null;
  note: string | null;
  status: string;
  error: string | null;
  by: string;
  createdAt: Date;
  updatedAt?: Date | null;
  result: Prisma.JsonValue | null;
}): SavActionRow => {
  const result = r.result && typeof r.result === "object" && !Array.isArray(r.result) ? (r.result as Record<string, unknown>) : {};
  const previous = result.previousAddress && typeof result.previousAddress === "object" ? checkAddress(result.previousAddress as Record<string, unknown>) : null;
  const bonusDue = r.mode === "RETURN_STORE_CREDIT" && typeof result.bonus === "number" && result.bonus > 0 ? result.bonus : null;
  return {
    id: r.id,
    orderName: r.orderName,
    lineId: r.lineId,
    action: r.action as SavActionKind,
    mode: r.mode as ActionMode,
    amount: r.amount === null ? null : Number(r.amount.toString()),
    currency: r.currency,
    note: r.note,
    status: r.status as SavActionRow["status"],
    error: r.error,
    by: r.by,
    createdAt: r.createdAt.toISOString(),
    updatedAt: (r.updatedAt ?? r.createdAt).toISOString(),
    previousAddress: previous?.ok ? previous.address : null,
    returnId: typeof result.returnId === "string" ? result.returnId : null,
    bonusDue,
  };
};

/** What the journal row of a return's bonus keeps. */
type BonusRecord = {
  returnId?: string;
  refundActionId?: string;
  customerId?: string;
  attempts?: number;
  /** Last time the credit was sent to the shop. */
  creditCalledAt?: string;
  /** When the first attempt without a clear answer was sent: the account is looked at from then on, never before. */
  firstUnclearAt?: string;
  /** The shop answered no: nothing was credited, a retry may credit at once. Absent or false: unclear, look first. */
  refused?: boolean;
  transactionId?: string | null;
  accountId?: string | null;
  /** Found already credited by looking at the account, not credited again. */
  found?: boolean;
};
const bonusRecord = (v: Prisma.JsonValue | null | undefined): BonusRecord => (v && typeof v === "object" && !Array.isArray(v) ? (v as BonusRecord) : {});

/** A thrown call that surely never reached the shop's books: stopped before sending, or answered 4xx (except 408). */
const refusedBeforeTheBooks = (err: unknown): boolean => {
  const message = String((err as Error)?.message ?? err);
  return /lecture seule|SHOPIFY_READ_ONLY|Missing Shopify admin env/i.test(message) || /Shopify HTTP 4(?!08)\d\d/.test(message);
};
/** A GraphQL error that does not say whether the shop wrote anything. */
const unclearGqlError = (e: { message?: string; extensions?: { code?: unknown } } | null | undefined): boolean =>
  /INTERNAL_SERVER_ERROR|TIMEOUT/i.test(String(e?.extensions?.code ?? "")) || /internal error|timed? ?out/i.test(String(e?.message ?? ""));

export async function listSavActions(orderNames: string[]): Promise<SavActionRow[]> {
  const names = orderNames.map(normalizeOrderName).filter((n): n is string => Boolean(n));
  if (!names.length) return [];
  const rows = await prisma.savAction.findMany({ where: { orderName: { in: names } }, orderBy: { createdAt: "desc" }, take: 200 });
  return rows.map(toRow);
}

export function createSavActions(deps: SavActionDeps) {
  async function plan(input: ActionInput, role: ActorRole): Promise<Plan> {
    const orderName = normalizeOrderName(input.orderName);
    if (!orderName) throw new SavActionError("Numéro de commande invalide.");
    const file = await deps.loadFile(orderName);
    if (!file) throw new SavActionError("Commande introuvable dans la boutique.", 404);
    const { order } = file;
    const lineId = input.lineId ? String(input.lineId) : null;
    const line = lineId ? (order.lines.find((l) => l.id === lineId) ?? null) : null;
    if (input.kind === "CANCEL" && !line) throw new SavActionError("Article introuvable sur cette commande.", 404);

    // Agreements already used by a finished action do not count twice.
    const [approved, done] = await Promise.all([
      prisma.savRequest.findMany({ where: { orderName, status: "APPROVED" }, orderBy: { answeredAt: "desc" } }),
      prisma.savAction.findMany({ where: { orderName, status: "DONE" }, select: { action: true, lineId: true, amount: true, requestId: true, result: true } }),
    ]);
    const used = new Set(done.map((d) => d.requestId).filter(Boolean));
    const agreements: Agreement[] = approved.filter((r) => !used.has(r.id)).map((r) => ({ id: r.id, action: r.action, lineId: r.lineId, amount: r.amount === null ? null : Number(r.amount.toString()) }));
    if (input.kind === "RETURN_REFUND") return planReturnRefund({ input, role, file, agreements, done, enabled: deps.enabled(), gql: deps.gql });
    if (input.kind === "RETURN_REFUSE") return planReturnRefuse({ input, role, file, enabled: deps.enabled() });
    const gesturesDone = round2(done.filter((d) => d.action === "GESTURE").reduce((a, d) => a + (d.amount ? Number(d.amount.toString()) : 0), 0));
    const wanted = input.amount === null || input.amount === undefined ? null : round2(Number(input.amount));
    // The shop may take a moment to show a cancellation: what the journal says was done is not offered again.
    const repeated = (input.kind === "CANCEL" || input.kind === "REFUND_SHIPPING") && done.some((d) => d.action === input.kind && (d.lineId ?? null) === lineId);
    // The SAV's own ceiling (SAV_SELF_DECIDE_MAX_CHF) counts what the shop already refunded plus this action: for a
    // cancellation or the delivery fee the amount is the shop's, known only after its quote, so the rules are asked again then.
    const authorize = (amount: number | null): Authorization =>
      repeated
        ? { ok: false, reason: input.kind === "CANCEL" ? "Cet article a déjà été annulé depuis la fiche : recharger la page dans un instant." : "La livraison a déjà été remboursée depuis la fiche." }
        : authorizeAction({ kind: input.kind, lineId, amount, role, decisions: file.assessment.decisions, agreements, gesturesDone, currency: order.currency, totalRefunded: order.totalRefunded });
    const authorization = authorize(wanted);
    const base = { kind: input.kind, orderName, lineId, currency: order.currency, enabled: deps.enabled(), authorization, returnId: null, method: null, returnQuote: null, amountEditable: false };
    const lineItem = (l: (typeof order.lines)[number]) => ({ label: itemLabel(l.title, l.size), quantity: l.quantity, amount: round2(l.unitPrice * l.quantity) });

    if (input.kind === "ADDRESS_CHANGE") {
      const checked = checkAddress(input.address);
      if (!checked.ok) throw new SavActionError(checked.reason);
      const summary = [`Nouvelle adresse de livraison : ${addressOneLine(checked.address)}.`, file.address ? `Adresse actuelle : ${addressOneLine(file.address)}.` : "Aucune adresse enregistrée jusqu'ici."];
      if (order.lines.some((l) => l.stage === "SHIPPED")) summary.push("Une partie est déjà partie : le changement ne vaut que pour ce qui reste à envoyer.");
      summary.push("L'ancienne adresse reste dans le journal : elle peut être remise en un clic.");
      return {
        file,
        preview: {
          ...base,
          mode: "ADDRESS_CHANGE",
          amount: 0,
          methods: [],
          // What still leaves for the new address.
          items: order.lines.filter((l) => l.stage !== "SHIPPED" && l.stage !== "REMOVED").map(lineItem),
          summary,
          customerNotice: "La boutique n'envoie rien au client : lui confirmer la nouvelle adresse avec la réponse préparée.",
          reversible: true,
        },
        parts: [],
        quantity: 0,
        address: { previous: file.address, next: checked.address },
        cancelReason: "CUSTOMER",
        returnFile: null,
        split: null,
        refundLines: null,
      };
    }

    const mode: ActionMode = input.kind === "CANCEL" ? cancelMode(order, lineId!) : input.kind;
    const variables: Record<string, unknown> = { id: orderGid(file.shopifyOrderId), lines: null, shipping: null, full: null };
    if (mode === "CANCEL_LINE") {
      variables.lines = [{ lineItemId: lineGid(lineId!), quantity: line!.quantity, restockType: "CANCEL" }];
      variables.shipping = false;
    } else if (mode === "REFUND_SHIPPING") variables.shipping = true;
    else variables.full = true;

    const { data, errors } = await deps.gql<{ order: { suggestedRefund: any } | null }>(PREVIEW_QUERY, variables, { estimatedQueryCost: 30, maxAttempts: 2 });
    const suggested = data?.order?.suggestedRefund;
    if (errors?.length || !suggested) throw new SavActionError("La boutique n'a pas pu calculer le remboursement : réessayer dans un instant.", 502);
    const sources = ((suggested.suggestedTransactions ?? []) as any[])
      .filter((t) => t?.parentTransaction?.id && t?.gateway)
      .map((t) => ({
        parentId: String(t.parentTransaction.id),
        gateway: String(t.gateway),
        label: String(t.formattedGateway ?? t.gateway).replace(/\s+/g, " ").trim(),
        suggested: num(t.amountSet?.shopMoney?.amount),
        max: num(t.maximumRefundableSet?.shopMoney?.amount ?? t.amountSet?.shopMoney?.amount),
      }));
    const refundable = round2(sources.reduce((a, s) => a + s.max, 0));

    let amount: number;
    let parts: RefundPart[];
    const summary: string[] = [];
    if (mode === "GESTURE") {
      amount = wanted ?? 0;
      if (amount <= 0) throw new SavActionError("Indiquer le montant du geste.");
      const split = splitRefund(amount, sources);
      if (!split) throw new SavActionError(`Ce montant dépasse ce qui peut encore être remboursé sur cette commande (${refundable.toFixed(2)} ${order.currency}).`);
      parts = split;
      summary.push(`Geste commercial de ${amount.toFixed(2)} ${order.currency} remboursé au client. La commande continue normalement.`);
    } else {
      amount = round2(num(suggested.amountSet?.shopMoney?.amount));
      parts = sources.filter((s) => s.suggested > 0).map((s) => ({ parentId: s.parentId, gateway: s.gateway, label: s.label, amount: round2(s.suggested) }));
      if (mode === "REFUND_SHIPPING") {
        if (amount <= 0) throw new SavActionError("Il n'y a pas de frais de livraison à rembourser sur cette commande.");
        summary.push(`Les frais de livraison (${amount.toFixed(2)} ${order.currency}) sont remboursés. La commande continue normalement.`);
      } else if (mode === "CANCEL_ORDER") {
        summary.push("C'est le dernier article de la commande et rien n'est parti : toute la commande est annulée.");
        summary.push(amount > 0 ? `${amount.toFixed(2)} ${order.currency} sont remboursés (article, livraison et services compris).` : "Rien n'a été encaissé : il n'y a rien à rembourser.");
      } else {
        summary.push(`« ${line!.title}${line!.size ? ` (${line!.size})` : ""} » est retiré de la commande. Le reste de la commande continue.`);
        summary.push(amount > 0 ? `${amount.toFixed(2)} ${order.currency} sont remboursés (la livraison n'est pas remboursée).` : "Rien à rembourser pour cette ligne.");
      }
      if (line && (line.stage === "BOUGHT" || line.stage === "ARRIVED")) summary.push("La paire déjà achetée pour ce client reste chez nous et entre dans notre stock : rien d'autre à faire.");
    }
    if (amount > 0) summary.push("Un remboursement ne peut pas être repris une fois lancé.");
    const shippingItem = { label: `Livraison${file.shippingTitle ? ` (${file.shippingTitle})` : ""}`, quantity: 1, amount: round2(order.shippingPaid) };
    const items =
      mode === "CANCEL_LINE"
        ? [lineItem(line!)]
        : mode === "CANCEL_ORDER"
          ? [...order.lines.filter((l) => l.stage !== "REMOVED").map(lineItem), ...file.services.map((s) => ({ label: s.title, quantity: 1, amount: round2(s.amount) })), ...(order.shippingPaid > 0 ? [shippingItem] : [])]
          : mode === "REFUND_SHIPPING"
            ? [{ ...shippingItem, amount }]
            : [];
    const customerNotice =
      amount <= 0
        ? mode === "CANCEL_ORDER"
          ? "Par défaut, la boutique envoie au client son e-mail d'annulation."
          : "Rien n'est remboursé : la boutique n'envoie pas d'e-mail de remboursement."
        : mode === "CANCEL_ORDER"
          ? "Par défaut, la boutique envoie au client son e-mail d'annulation et de remboursement."
          : "Par défaut, la boutique envoie au client son e-mail de remboursement.";
    return {
      file,
      preview: { ...base, authorization: mode === "GESTURE" ? authorization : authorize(amount), mode, amount, methods: parts.map((p) => ({ label: p.label, amount: p.amount })), items, summary, customerNotice, reversible: false },
      parts,
      quantity: line?.quantity ?? 0,
      address: null,
      cancelReason: line?.stage === "SUPPLIER_CANCELLED" ? "INVENTORY" : "CUSTOMER",
      returnFile: null,
      split: null,
      refundLines: null,
    };
  }

  async function preview(input: ActionInput, role: ActorRole): Promise<ActionPreview> {
    return (await plan(input, role)).preview;
  }

  type BonusJob = { returnId: string; amount: number; currency: string; customerId: string; orderName: string; shopifyOrderId: string; lineId: string | null; refundActionId: string; role: ActorRole };
  type BonusResult = { outcome: ReturnBonusOutcome; repeated: boolean };

  /**
   * Credits on the customer's store credit account since `since` that can only be this bonus: same amount, not an order
   * movement, and not already recorded as the credit of another return's bonus (a 2nd return at the same price).
   */
  async function findBonusCredit(job: BonusJob, since: Date, ownRowId: string): Promise<{ id: string | null } | null> {
    const others = await prisma.savAction.findMany({ where: { mode: "RETURN_CREDIT_BONUS" }, select: { id: true, result: true } });
    const taken = new Set(
      others
        .filter((o) => o.id !== ownRowId)
        .map((o) => bonusRecord(o.result).transactionId)
        .filter((t): t is string => typeof t === "string" && t.length > 0)
    );
    const r = await deps.gql<{ customer: { storeCreditAccounts?: { nodes?: { transactions?: { nodes?: any[] } | null }[] } | null } | null }>(
      BONUS_LOOKUP_QUERY,
      { id: job.customerId, accounts: `currency_code:${job.currency}`, credits: `type:credit AND created_at:>='${since.toISOString()}'` },
      { estimatedQueryCost: 50, maxAttempts: 2 }
    );
    if (r.errors?.length) {
      const text = r.errors.map((e) => e.message).join(" ; ");
      if (r.errors.some((e) => scopeMissing(String(e.message ?? ""), (e as { extensions?: { code?: unknown } }).extensions?.code))) throw new SavActionError(BONUS_LOOKUP_SCOPE_MISSING, 403);
      throw new Error(text);
    }
    if (!r.data?.customer) throw new Error("client introuvable dans la boutique");
    const cents = Math.round(job.amount * 100);
    for (const account of r.data.customer.storeCreditAccounts?.nodes ?? []) {
      for (const t of account?.transactions?.nodes ?? []) {
        const at = Date.parse(String(t?.createdAt ?? ""));
        if (!Number.isFinite(at) || at < since.getTime()) continue;
        if (String(t?.amount?.currencyCode ?? "").toUpperCase() !== job.currency.toUpperCase()) continue;
        if (Math.round(num(t?.amount?.amount) * 100) !== cents) continue;
        if (ORDER_CREDIT_EVENTS.has(String(t?.event ?? "").toUpperCase())) continue;
        if (t?.id && taken.has(String(t.id))) continue;
        return { id: t?.id ? String(t.id) : null };
      }
    }
    return null;
  }

  /**
   * Credit the bonus of a store credit refund, at most once. Its journal row (one per return file) is the lock: created
   * here, or taken over from a failed attempt in the same statement that checks nobody moved it since. After a clear
   * "no" from the shop, nothing was credited and the retry credits at once. After an unclear answer (or a crash), the
   * shop may have credited it: the customer's store credit account is read first, and a credit of that amount since
   * the first attempt counts as done. Sent once per attempt: no transport retry on this mutation.
   */
  async function grantReturnBonus(job: BonusJob): Promise<BonusResult> {
    const opKey = returnBonusKey(job.returnId);
    const outcome = (status: ReturnBonusOutcome["status"], error: string | null, row: Parameters<typeof toRow>[0] | null): ReturnBonusOutcome => ({
      returnId: job.returnId,
      amount: job.amount,
      currency: job.currency,
      status,
      error,
      action: row ? toRow(row) : null,
    });
    const started = deps.now();
    let record: BonusRecord = { returnId: job.returnId, refundActionId: job.refundActionId, customerId: job.customerId, attempts: 1, creditCalledAt: started.toISOString() };
    let lookSince: Date | null = null;
    // Created by this call: its first attempt time is already on the row.
    let fresh = false;
    let row = await prisma.savAction.findUnique({ where: { opKey } });
    if (!row) {
      fresh = true;
      try {
        row = await prisma.savAction.create({
          data: {
            opKey,
            orderName: job.orderName,
            shopifyOrderId: job.shopifyOrderId,
            lineId: job.lineId,
            action: "RETURN_REFUND",
            mode: "RETURN_CREDIT_BONUS",
            amount: new Prisma.Decimal(job.amount.toFixed(2)),
            currency: job.currency,
            note: null,
            status: "PENDING",
            error: null,
            by: job.role,
            requestId: null,
            result: record as Prisma.InputJsonValue,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new SavActionError(BONUS_BUSY, 409);
        throw err;
      }
    } else {
      // Only a bonus row counts as the bonus: anything else under this key is not touched.
      if (row.mode !== "RETURN_CREDIT_BONUS") throw new SavActionError("Le journal du bonus de ce retour est occupé par une autre action : rien n'a été crédité. Voir avec Théo avant de créditer le bonus dans Shopify.", 422);
      if (row.status === "DONE") return { outcome: outcome("DONE", null, row), repeated: true };
      const last = bonusRecord(row.result);
      if (row.status === "PENDING" && started.getTime() - row.updatedAt.getTime() < STALE_PENDING_MS) throw new SavActionError(BONUS_BUSY, 409);
      if (!(row.status === "FAILED" && last.refused === true)) {
        // Unclear last time, or interrupted: the shop may have credited it. Look before crediting again, once that call has surely ended.
        const calledAt = Date.parse(String(last.creditCalledAt ?? "")) || row.updatedAt.getTime();
        if (started.getTime() - calledAt < BONUS_RECHECK_AFTER_MS) {
          throw new SavActionError("Pas de réponse claire de Shopify pour le bonus il y a un instant : réessayer dans deux minutes. Avant tout nouveau crédit, la fiche vérifie le compte d'avoir du client.", 409);
        }
        // From the first unclear attempt only: a credit of the same amount made before it is not this bonus.
        const firstUnclear = Date.parse(String(last.firstUnclearAt ?? "")) || calledAt;
        lookSince = new Date(firstUnclear - BONUS_LOOKUP_MARGIN_MS);
      }
      record = { ...last, returnId: job.returnId, refundActionId: last.refundActionId ?? job.refundActionId, customerId: job.customerId, attempts: (last.attempts ?? 1) + 1, refused: false };
      const claimed = await prisma.savAction.updateMany({
        where: { id: row.id, status: row.status, updatedAt: row.updatedAt },
        data: { status: "PENDING", error: null, by: job.role, result: record as Prisma.InputJsonValue },
      });
      if (claimed.count !== 1) throw new SavActionError(BONUS_BUSY, 409);
    }
    const id = row.id;
    const close = async (status: "DONE" | "FAILED", error: string | null, extra: BonusRecord): Promise<BonusResult> => {
      record = { ...record, ...extra };
      const saved = await prisma.savAction
        .update({ where: { id }, data: { status, error: error ? error.slice(0, 500) : null, result: record as Prisma.InputJsonValue } })
        .catch((err: unknown) => {
          // The row stays « in progress »: after ten minutes a retry looks at the account before crediting anything.
          console.error("[sav] return bonus journal:", (err as Error)?.message ?? err);
          return null;
        });
      return { outcome: outcome(status, error, saved), repeated: false };
    };

    if (lookSince) {
      let found: { id: string | null } | null;
      try {
        found = await findBonusCredit(job, lookSince, id);
      } catch (err) {
        console.error("[sav] return bonus lookup:", (err as Error)?.message ?? err);
        if (err instanceof SavActionError) return close("FAILED", err.message, { refused: false });
        return close("FAILED", "Impossible de vérifier dans Shopify si le bonus est déjà crédité, donc rien n'a été crédité : réessayer dans un instant, ou regarder le compte d'avoir du client dans Shopify.", { refused: false });
      }
      if (found) return close("DONE", null, { refused: false, found: true, transactionId: found.id });
    }
    // The credit was sent and no clear answer came back: the first such attempt is kept, the next lookups start there.
    const unclear = (): BonusRecord => ({ refused: false, firstUnclearAt: record.firstUnclearAt ?? record.creditCalledAt });
    if (!fresh) {
      // Written before the call: an attempt cut short leaves its time, and the next one looks before crediting.
      record = { ...record, creditCalledAt: deps.now().toISOString() };
      await prisma.savAction.update({ where: { id }, data: { result: record as Prisma.InputJsonValue } });
    }

    type Credit = { storeCreditAccountCredit: { storeCreditAccountTransaction: { id?: string | null; account?: { id?: string | null } | null } | null; userErrors: { message: string }[] } | null };
    let res: GqlResult<Credit>;
    try {
      res = await deps.gql<Credit>(BONUS_MUTATION, { id: job.customerId, creditInput: { creditAmount: { amount: job.amount.toFixed(2), currencyCode: job.currency } } }, { estimatedQueryCost: 10, maxAttempts: 1 });
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      console.error("[sav] return bonus:", message);
      if (refusedBeforeTheBooks(err)) return close("FAILED", scopeMissing(message) ? BONUS_SCOPE_MISSING : `La boutique a refusé le bonus : ${message.slice(0, 200)}`, { refused: true });
      return close("FAILED", BONUS_UNCLEAR, unclear());
    }
    const payload = res.data?.storeCreditAccountCredit ?? null;
    const tx = payload?.storeCreditAccountTransaction ?? null;
    if (tx) return close("DONE", null, { refused: false, transactionId: tx.id ? String(tx.id) : null, accountId: tx.account?.id ? String(tx.account.id) : null });
    const errs = [...(res.errors ?? []), ...(payload?.userErrors ?? [])];
    if (errs.length && !(res.errors ?? []).some(unclearGqlError)) {
      const denied = errs.some((e) => scopeMissing(String(e.message ?? ""), (e as { extensions?: { code?: unknown } }).extensions?.code));
      return close("FAILED", denied ? BONUS_SCOPE_MISSING : `La boutique a refusé le bonus : ${errs.map((e) => e.message).join(" ; ")}`, { refused: true });
    }
    return close("FAILED", BONUS_UNCLEAR, unclear());
  }

  /** The bonus right after the refund: whatever happens to it, the refund stays done and the person is told. */
  async function creditBonusAfterRefund(job: BonusJob): Promise<ReturnBonusOutcome> {
    try {
      return (await grantReturnBonus(job)).outcome;
    } catch (err) {
      console.error("[sav] return bonus:", (err as Error)?.message ?? err);
      const busy = err instanceof SavActionError && err.status === 409;
      return {
        returnId: job.returnId,
        amount: job.amount,
        currency: job.currency,
        status: busy ? "PENDING" : "FAILED",
        error: err instanceof SavActionError ? err.message : "Le bonus n'a pas pu être lancé : « Réessayer le bonus » le reprend, sans jamais le créditer deux fois.",
        action: null,
      };
    }
  }

  /**
   * « Réessayer le bonus »: the bonus of a store credit refund made from the order file, keyed by its return file.
   * Credited at most once, whatever the clicks: see grantReturnBonus.
   */
  async function retryReturnBonus(input: { orderName: string; returnId?: string | null }, role: ActorRole): Promise<{ message: string; bonus: ReturnBonusOutcome; repeated: boolean }> {
    if (!deps.enabled()) throw new SavActionError(`${SAV_ACTIONS_OFF} : rien n'a été fait. Créditer le bonus dans Shopify, avec le montant de la fiche.`, 403);
    if (role !== "admin" && role !== "sav") throw new SavActionError("Cette action est réservée au SAV et à Théo.", 403);
    const orderName = normalizeOrderName(input.orderName);
    const returnId = String(input.returnId ?? "").trim();
    if (!orderName || !returnId) throw new SavActionError("Retour introuvable : recharger la fiche.");
    const refunds = await prisma.savAction.findMany({ where: { orderName, mode: "RETURN_STORE_CREDIT", status: "DONE" }, orderBy: { createdAt: "desc" } });
    const refund = refunds.find((r) => journalReturnId(r.result) === returnId) ?? null;
    const facts = refund?.result && typeof refund.result === "object" && !Array.isArray(refund.result) ? (refund.result as Record<string, unknown>) : {};
    const due = typeof facts.bonus === "number" ? round2(facts.bonus) : 0;
    if (!refund || !(due > 0)) throw new SavActionError("Pas de bonus à créditer pour ce retour : il n'a pas été remboursé en avoir depuis la fiche.", 404);
    const customerId = typeof facts.customerId === "string" ? facts.customerId : "";
    if (!customerId) throw new SavActionError("Compte client inconnu pour ce remboursement : créditer le bonus dans Shopify, avec Théo.", 409);
    const currency = refund.currency ?? "CHF";
    const { outcome, repeated } = await grantReturnBonus({ returnId, amount: due, currency, customerId, orderName, shopifyOrderId: refund.shopifyOrderId, lineId: refund.lineId, refundActionId: refund.id, role });
    const money = `${due.toFixed(2)} ${currency}`;
    const message =
      outcome.status === "DONE"
        ? repeated
          ? `Le bonus de ${money} est déjà crédité sur le compte d'avoir du client.`
          : `Bonus de ${money} crédité sur le compte d'avoir du client.`
        : `Le bonus de ${money} n'a pas été crédité : ${outcome.error ?? "réessayer dans un instant."}`;
    if (outcome.status === "DONE" && !repeated) {
      await deps.notify({ title: `SAV ${orderName} : bonus ${money}`, message: `${message} Fait par ${role === "admin" ? "Théo" : "le SAV"}.` }).catch(() => undefined);
    }
    return { message, bonus: outcome, repeated };
  }

  /**
   * The same action asked again once done (a lost answer, then a second click). A store credit refund also says where
   * its bonus stands, so the screen never shows the total as credited while the bonus is not.
   */
  async function alreadyDone(before: Parameters<typeof toRow>[0]): Promise<{ message: string; action: SavActionRow; repeated: true; bonus: ReturnBonusOutcome | null }> {
    const action = toRow(before);
    if (action.mode !== "RETURN_STORE_CREDIT" || !action.returnId || !(action.bonusDue && action.bonusDue > 0)) return { message: "Cette action a déjà été faite.", action, repeated: true, bonus: null };
    const currency = action.currency ?? "CHF";
    const money = (n: number) => `${n.toFixed(2)} ${currency}`;
    const found = await prisma.savAction.findUnique({ where: { opKey: returnBonusKey(action.returnId) } });
    const row = found && found.mode === "RETURN_CREDIT_BONUS" ? found : null;
    const stale = row?.status === "PENDING" && deps.now().getTime() - row.updatedAt.getTime() >= STALE_PENDING_MS;
    const status: ReturnBonusOutcome["status"] = row?.status === "DONE" ? "DONE" : row?.status === "PENDING" && !stale ? "PENDING" : "FAILED";
    const error =
      status === "DONE"
        ? null
        : status === "PENDING"
          ? BONUS_BUSY
          : (row?.error ?? (stale ? "Le dernier essai du bonus a été interrompu : « Réessayer le bonus » regarde d'abord le compte d'avoir du client." : "Le bonus n'a pas encore été crédité : « Réessayer le bonus »."));
    const bonus: ReturnBonusOutcome = { returnId: action.returnId, amount: action.bonusDue, currency, status, error, action: row ? toRow(row) : null };
    const refunded = action.amount ?? 0;
    const message =
      status === "DONE"
        ? `Déjà fait : avoir de ${money(refunded + action.bonusDue)} créé pour le client (${money(refunded)} remboursés par le retour et ${money(action.bonusDue)} de bonus).`
        : `Remboursement en avoir de ${money(refunded)} déjà fait. Le bonus de ${money(action.bonusDue)} n'est pas crédité : ${error}`;
    return { message, action, repeated: true, bonus };
  }

  async function execute(
    input: ActionInput & { opKey: string; notifyCustomer?: boolean; note?: string | null; expectedAmount?: number | null },
    role: ActorRole
  ): Promise<{ message: string; action: SavActionRow; repeated: boolean; bonus: ReturnBonusOutcome | null }> {
    if (!deps.enabled()) throw new SavActionError(`${SAV_ACTIONS_OFF} : rien n'a été fait. Demander à Théo de les activer (SAV_ACTIONS_ENABLED) ; en attendant, rien ne se fait ailleurs sans lui.`, 403);
    const opKey = String(input.opKey ?? "").trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(opKey) || opKey.toLowerCase().startsWith(BONUS_KEY_PREFIX)) throw new SavActionError("Clé d'opération invalide : recharger la page.");
    const note = String(input.note ?? "").trim().slice(0, 300) || null;

    const before = await prisma.savAction.findUnique({ where: { opKey } });
    if (before?.status === "DONE") return alreadyDone(before);
    if (before?.status === "PENDING" && deps.now().getTime() - before.createdAt.getTime() < STALE_PENDING_MS) {
      throw new SavActionError("Cette action est en cours : patienter quelques secondes puis recharger la fiche.", 409);
    }

    const p = await plan(input, role);
    if (!p.preview.authorization.ok) throw new SavActionError(p.preview.authorization.reason, 403);
    if (p.preview.mode === "RETURN_REFUSE" && !note) throw new SavActionError("Indiquer la raison du refus : elle est écrite sur le dossier et dans la tâche SAV.");
    // What is done is what was shown: if the amount moved since the preview, the person reads it again.
    if (input.expectedAmount !== null && input.expectedAmount !== undefined && Math.abs(input.expectedAmount - p.preview.amount) > 0.005) {
      throw new SavActionError(`Le montant a changé depuis l'aperçu (${p.preview.amount.toFixed(2)} ${p.preview.currency} maintenant) : relire avant de confirmer.`, 409);
    }
    const { file } = p;

    // An action left "in progress" by a crash must not block the order for ever.
    await prisma.savAction.updateMany({
      where: { shopifyOrderId: file.shopifyOrderId, status: "PENDING", updatedAt: { lt: new Date(deps.now().getTime() - STALE_PENDING_MS) } },
      data: { status: "FAILED", error: "Interrompue avant la réponse de la boutique : vérifier la commande dans Shopify." },
    });

    // Store credit: this row is the refund through the return (the paid price); the bonus gets its own row.
    const split = p.returnFile ? p.split : null;
    const creditFacts = split ? { refund: split.refund, bonus: split.bonus, customerId: file.customer.id } : {};
    const data = {
      orderName: p.preview.orderName,
      shopifyOrderId: file.shopifyOrderId,
      lineId: p.preview.lineId,
      action: p.preview.kind,
      mode: p.preview.mode,
      amount: p.preview.mode === "ADDRESS_CHANGE" || p.preview.mode === "RETURN_REFUSE" ? null : new Prisma.Decimal((split ? split.refund : p.preview.amount).toFixed(2)),
      currency: p.preview.currency,
      note,
      status: "PENDING",
      error: null,
      by: role,
      requestId: p.preview.authorization.requestId,
      result: p.address
        ? ({ previousAddress: p.address.previous, newAddress: p.address.next } as unknown as Prisma.InputJsonValue)
        : p.returnFile
          ? ({ returnId: p.returnFile.id, method: p.preview.method, ...creditFacts } as Prisma.InputJsonValue)
          : Prisma.JsonNull,
    };
    let row;
    try {
      row = before ? await prisma.savAction.update({ where: { id: before.id }, data }) : await prisma.savAction.create({ data: { ...data, opKey } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new SavActionError("La même action est déjà en cours sur cette commande : patienter quelques secondes puis recharger la fiche.", 409);
      }
      throw err;
    }

    const fail = async (error: string, status = 502): Promise<never> => {
      await prisma.savAction.update({ where: { id: row.id }, data: { status: "FAILED", error: error.slice(0, 500) } }).catch(() => undefined);
      throw new SavActionError(error, status);
    };

    let result: Record<string, unknown> = {};
    /** True when the shop's own mail tells the customer about this return refund (Shopify's notification is then off). */
    let ownReturnMail = false;
    let message: string;
    const staffNote = [`SAV (${role})`, note].filter(Boolean).join(" : ");
    try {
      if (p.preview.mode === "ADDRESS_CHANGE") {
        const a = p.address!.next;
        const r = await deps.gql<{ orderUpdate: { userErrors: { message: string }[] } | null }>(
          ADDRESS_MUTATION,
          { input: { id: orderGid(file.shopifyOrderId), shippingAddress: { firstName: a.firstName, lastName: a.lastName, company: a.company || null, address1: a.address1, address2: a.address2 || null, zip: a.zip, city: a.city, countryCode: a.countryCode, phone: a.phone || null } } },
          { estimatedQueryCost: 10, maxAttempts: 1 }
        );
        const errs = [...(r.errors ?? []), ...(r.data?.orderUpdate?.userErrors ?? [])];
        if (errs.length || !r.data?.orderUpdate) return await fail(`La boutique a refusé : ${errs.map((e) => e.message).join(" ; ") || "réponse vide"}`, 422);
        result = { previousAddress: p.address!.previous, newAddress: a };
        message = "Adresse de livraison modifiée.";
      } else if (p.preview.mode === "CANCEL_ORDER") {
        const r = await deps.gql<{ orderCancel: { job: { id: string } | null; orderCancelUserErrors: { message: string }[] } | null }>(
          CANCEL_MUTATION,
          { orderId: orderGid(file.shopifyOrderId), reason: p.cancelReason, notify: input.notifyCustomer !== false, note: staffNote },
          { estimatedQueryCost: 10, maxAttempts: 1 }
        );
        const errs = [...(r.errors ?? []), ...(r.data?.orderCancel?.orderCancelUserErrors ?? [])];
        if (errs.length || !r.data?.orderCancel) return await fail(`La boutique a refusé : ${errs.map((e) => e.message).join(" ; ") || "réponse vide"}`, 422);
        result = { jobId: r.data.orderCancel.job?.id ?? null };
        message = p.preview.amount > 0 ? `Commande annulée : ${p.preview.amount.toFixed(2)} ${p.preview.currency} en cours de remboursement.` : "Commande annulée (rien à rembourser).";
      } else if (p.preview.mode === "RETURN_REFUSE" && p.returnFile) {
        try {
          const res = await deps.refuseReturn({ id: p.returnFile.id, reason: note!, by: role === "admin" ? "Admin (fiche SAV)" : "SAV (fiche)" });
          if (!res?.ok) return await fail("Le retour n'a pas été refusé : réponse vide. Recharger la fiche avant de recommencer.", 502);
        } catch (err) {
          const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;
          if (status === null) {
            console.error("[sav] return refuse:", (err as Error)?.message ?? err);
            return await fail("Pas de réponse claire de Shopify pour ce retour : recharger la fiche et vérifier l'état du dossier avant de recommencer.");
          }
          return await fail(`Le retour n'a pas été refusé : ${(err as Error).message}`, status >= 500 ? 502 : status);
        }
        result = { returnId: p.returnFile.id, refused: true, reason: note };
        message = "Retour refusé : fermé dans Shopify sans remboursement.";
      } else if (p.returnFile && !p.refundLines) {
        // Through the return itself: Shopify processes and closes it, the order sheet shows the file refunded.
        // Store credit: the return refunds the paid price at most (Shopify refuses more); the bonus comes after.
        const card = p.preview.method === "CARD";
        const q = p.preview.returnQuote;
        const refunded = split ? split.refund : p.preview.amount;
        const byRule = q ? (card ? q.card.amount : q.storeCredit.amount) : p.preview.amount;
        const rule =
          p.preview.amount < byRule
            ? `montant confirmé par Théo, ${p.preview.amount.toFixed(2)} au lieu de ${byRule.toFixed(2)} ${p.preview.currency}`
            : card
              ? q?.eu
                ? "client UE, remboursement intégral"
                : (q?.card.feePercent ?? 0) > 0
                  ? `carte −${q?.card.feePercent} %`
                  : "carte, remboursement intégral"
              : (q?.storeCredit.bonus ?? 0) > 0
                ? `avoir, bonus de ${(q?.storeCredit.bonus ?? 0).toFixed(2)}`
                : "avoir";
        const apart = split && split.bonus > 0 ? ` ; ${split.refund.toFixed(2)} remboursés par le retour, bonus de ${split.bonus.toFixed(2)} crédité à part` : "";
        let res: { ok: boolean; shopifyStatus?: string | null };
        ownReturnMail = input.notifyCustomer !== false && Boolean(file.customer.email) && Boolean(deps.returnMail?.ready());
        try {
          res = await deps.refundReturn({
            id: p.returnFile.id,
            method: card ? "original" : "store_credit",
            amount: refunded,
            reason: `Règle de retour du 9.12.2026 : ${rule}${apart} (fiche SAV${note ? ` : ${note}` : ""})`,
            by: role === "admin" ? "Admin (fiche SAV)" : "SAV (fiche)",
            notifyCustomer: !ownReturnMail,
          });
        } catch (err) {
          const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;
          if (status === null) {
            // No clear answer: Shopify may have processed it. The return flow refuses a return already processed.
            console.error("[sav] return refund:", (err as Error)?.message ?? err);
            return await fail("Pas de réponse claire de Shopify pour ce retour : vérifier la commande dans Shopify et recharger la fiche avant de recommencer.");
          }
          return await fail(`Le retour n'a pas été remboursé : ${(err as Error).message}`, status >= 500 ? 502 : status);
        }
        if (!res?.ok) return await fail("Le retour n'a pas été remboursé : réponse vide. Recharger la fiche et vérifier la commande dans Shopify.", 502);
        result = { returnId: p.returnFile.id, method: p.preview.method, shopifyStatus: res.shopifyStatus ?? null, ...creditFacts };
        message = card ? `Retour remboursé : ${p.preview.amount.toFixed(2)} ${p.preview.currency} sur le moyen de paiement d'origine.` : `Avoir de ${refunded.toFixed(2)} ${p.preview.currency} créé pour le client.`;
      } else {
        const refund: Record<string, unknown> = {
          orderId: orderGid(file.shopifyOrderId),
          note: staffNote,
          notify: input.notifyCustomer !== false,
          transactions: p.parts.map((part) => ({ orderId: orderGid(file.shopifyOrderId), parentId: part.parentId, gateway: part.gateway, kind: "REFUND", amount: part.amount.toFixed(2) })),
        };
        if (p.preview.mode === "CANCEL_LINE") refund.refundLineItems = [{ lineItemId: lineGid(p.preview.lineId!), quantity: p.quantity, restockType: "CANCEL" }];
        if (p.preview.mode === "REFUND_SHIPPING") refund.shipping = { fullRefund: true };
        // Undelivered parcel: the lines come back through the order, the desk already took the pair in (no restock here).
        if (p.refundLines) refund.refundLineItems = p.refundLines.map((l) => ({ ...l, restockType: "NO_RESTOCK" }));
        const r = await deps.gql<{ refundCreate: { refund: { id: string; totalRefundedSet?: { shopMoney?: { amount?: string } } } | null; userErrors: { message: string }[] } | null }>(
          REFUND_MUTATION,
          { input: refund, key: opKey },
          { estimatedQueryCost: 20, maxAttempts: 1 }
        );
        const errs = [...(r.errors ?? []), ...(r.data?.refundCreate?.userErrors ?? [])];
        if (errs.length || !r.data?.refundCreate?.refund) return await fail(`La boutique a refusé : ${errs.map((e) => e.message).join(" ; ") || "réponse vide"}`, 422);
        result = { refundId: r.data.refundCreate.refund.id, refunded: num(r.data.refundCreate.refund.totalRefundedSet?.shopMoney?.amount), ...(p.returnFile ? { returnId: p.returnFile.id, method: p.preview.method, undeliverable: true } : {}) };
        message =
          p.preview.mode === "CANCEL_LINE"
            ? `Article annulé : ${p.preview.amount.toFixed(2)} ${p.preview.currency} remboursés.`
            : p.preview.mode === "REFUND_SHIPPING"
              ? `Livraison remboursée : ${p.preview.amount.toFixed(2)} ${p.preview.currency}.`
              : p.returnFile
                ? `Colis revenu remboursé : ${p.preview.amount.toFixed(2)} ${p.preview.currency} sur le moyen de paiement d'origine.`
                : `Geste de ${p.preview.amount.toFixed(2)} ${p.preview.currency} remboursé.`;
        if (p.returnFile) {
          // The refund is done: the file and its task follow, and a miss here is said, never retried through the shop.
          const closed = await deps.completeReturnFile({ id: p.returnFile.id, amount: p.preview.amount, currency: p.preview.currency, reason: `Colis revenu non livré, remboursé depuis la fiche SAV${note ? ` : ${note}` : ""}`, by: role === "admin" ? "Admin (fiche SAV)" : "SAV (fiche)", refundId: String(result.refundId ?? "") || null }).catch(() => false);
          if (!closed) message += " Le dossier de retour n'a pas pu être marqué remboursé : le fermer à la main (« Vérifier / remettre à plat »).";
          result.fileCompleted = closed;
        }
      }
    } catch (err) {
      if (err instanceof SavActionError) throw err;
      console.error("[sav] action:", (err as Error)?.message ?? err);
      return await fail("Pas de réponse claire de la boutique : vérifier la commande dans Shopify avant de recommencer (le même bouton ne rembourse pas deux fois).");
    }

    const saved = await prisma.savAction.update({ where: { id: row.id }, data: { status: "DONE", error: null, result: result as Prisma.InputJsonValue } });

    // Store credit bonus: apart, only now that the refund went through. Whatever happens to it, the refund is done.
    let bonus: ReturnBonusOutcome | null = null;
    let credited = p.preview.amount;
    if (p.returnFile && split && split.bonus > 0 && file.customer.id) {
      bonus = await creditBonusAfterRefund({
        returnId: p.returnFile.id,
        amount: split.bonus,
        currency: p.preview.currency,
        customerId: file.customer.id,
        orderName: p.preview.orderName,
        shopifyOrderId: file.shopifyOrderId,
        lineId: p.preview.lineId,
        refundActionId: row.id,
        role,
      });
      const money = (n: number) => `${n.toFixed(2)} ${p.preview.currency}`;
      if (bonus.status === "DONE") {
        message = `Avoir de ${money(p.preview.amount)} créé pour le client : ${money(split.refund)} remboursés par le retour et ${money(split.bonus)} de bonus.`;
      } else {
        credited = split.refund;
        message = `Remboursement en avoir de ${money(split.refund)} fait. Le bonus de ${money(split.bonus)} n'a pas été crédité : ${bonus.error ?? "le reprendre avec « Réessayer le bonus »."}`;
      }
    }

    // The customer's mail for a refunded return: one per case (card, store credit with its bonus), in his language.
    if (ownReturnMail && deps.returnMail && file.customer.email) {
      const storeCredit = p.preview.mode === "RETURN_STORE_CREDIT";
      const bonusPaid = storeCredit && bonus?.status === "DONE" && split ? split.bonus : 0;
      const sent = await deps.returnMail
        .send(
          file.customer.email,
          { kind: storeCredit ? "store_credit" : "card", orderName: p.preview.orderName, firstName: file.customer.firstName, amount: storeCredit ? credited : p.preview.amount, bonus: bonusPaid, currency: p.preview.currency },
          file.language
        )
        .catch((err) => ({ sent: false, reason: (err as Error)?.message }));
      if (!sent.sent) message += " Le mail de confirmation au client n'est pas parti : lui écrire depuis le ticket.";
    }

    if (p.preview.mode === "RETURN_REFUSE") {
      await deps.notify({ title: `SAV ${p.preview.orderName} : retour refusé`, message: `${message} Raison : ${note}. Fait par ${role === "admin" ? "Théo" : "le SAV"}.` }).catch(() => undefined);
    } else if (p.preview.mode !== "ADDRESS_CHANGE") {
      const line = p.preview.lineId ? file.order.lines.find((l) => l.id === p.preview.lineId) : null;
      const keeps = line && (line.stage === "BOUGHT" || line.stage === "ARRIVED") ? ` La paire achetée (${line.title}${line.size ? `, ${line.size}` : ""}) reste chez nous.` : "";
      await deps
        .notify({ title: `SAV ${p.preview.orderName} : ${credited.toFixed(2)} ${p.preview.currency}${bonus && bonus.status !== "DONE" ? ", bonus pas crédité" : ""}`, message: `${message}${keeps} Fait par ${role === "admin" ? "Théo" : "le SAV"}.` })
        .catch(() => undefined);
    }
    return { message, action: toRow(saved), repeated: false, bonus };
  }

  return { preview, execute, retryReturnBonus };
}
