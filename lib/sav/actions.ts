import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import {
  addressOneLine,
  authorizeAction,
  authorizeReturnRefund,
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
import type { ReturnRefundQuote } from "./returnFees";
import { REQUEST_DATE_UNKNOWN, quoteReturnFile, returnRequestDate, type SavReturnFile } from "./returnFiles";

/**
 * The SAV buttons that change an order in the shop: cancel and refund a line (or the whole order), refund
 * the delivery fee, goodwill refund, change the delivery address, refund a received return (card −5 % or
 * store credit +5 %, EU in full: rule of 2026-12-09, lib/sav/returnFees.ts).
 *
 * - Off unless SAV_ACTIONS_ENABLED is set: the preview always works (it only reads), the execution refuses.
 * - The rules are checked again on the live order at the moment of the click, whatever the screen showed.
 * - Every action is written to SavAction before the shop is called. The same opKey is the same action: a
 *   retry or a double click cannot refund twice (the key is also given to the shop for refunds; a return is
 *   also locked on its own file while it is processed).
 * - A refund cannot be taken back. An address change can: the journal keeps the previous address.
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

export type ActionMode = "CANCEL_ORDER" | "CANCEL_LINE" | "REFUND_SHIPPING" | "GESTURE" | "ADDRESS_CHANGE" | "RETURN_CARD" | "RETURN_STORE_CREDIT";

export type ActionInput = {
  orderName: string;
  kind: SavActionKind;
  lineId?: string | null;
  amount?: number | null;
  address?: Partial<Record<keyof AddressFields, unknown>> | null;
  /** Return refund: the return file (MarketplaceReturn id) and how the money goes back. */
  returnId?: string | null;
  method?: ReturnRefundMethod | null;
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
  /** Address before an address change, to put it back. */
  previousAddress: AddressFields | null;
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
  refundReturn: (input: { id: string; method: "original" | "store_credit"; amount: number; reason: string; by: string }) => Promise<{ ok: boolean; shopifyStatus?: string | null }>;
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

/** The documents sent to the shop, exported so they can be checked against its schema. */
export const SAV_ACTION_DOCUMENTS = { preview: PREVIEW_QUERY, refund: REFUND_MUTATION, cancel: CANCEL_MUTATION, address: ADDRESS_MUTATION } as const;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const orderGid = (id: string) => `gid://shopify/Order/${id}`;
const lineGid = (id: string) => `gid://shopify/LineItem/${id}`;
const STALE_PENDING_MS = 10 * 60_000;

type Plan = {
  file: OrderFile;
  preview: ActionPreview;
  parts: RefundPart[];
  quantity: number;
  address: { previous: AddressFields | null; next: AddressFields } | null;
  cancelReason: "CUSTOMER" | "INVENTORY";
  /** Return refund: the file refunded. */
  returnFile: SavReturnFile | null;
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

/**
 * A received return, refunded by the rule of 2026-12-09. Reads only: the amounts come from the paid price of the
 * returned articles (lib/sav/returnFiles.ts), the delivery country, the delivery date and the customer's request
 * date (the file date when unknown, and the preview says so). An agreement of Théo on an amount caps the refund:
 * a deduction he decided on a worn pair is what goes back, never more than the rule gives.
 */
function planReturnRefund(args: {
  input: ActionInput;
  role: ActorRole;
  file: OrderFile;
  agreements: Agreement[];
  done: { action: string; result: Prisma.JsonValue | null }[];
  enabled: boolean;
}): Plan {
  const { input, file } = args;
  const { order } = file;
  const ret = (file.returns ?? []).find((r) => r.id === String(input.returnId ?? "")) ?? null;
  if (!ret) throw new SavActionError("Dossier de retour introuvable sur cette commande.", 404);
  const method: ReturnRefundMethod | null = input.method === "CARD" || input.method === "STORE_CREDIT" ? input.method : null;
  if (!method) throw new SavActionError("Choisir comment rembourser : sur la carte ou en avoir.");
  const country = order.shippingCountry ?? file.address?.countryCode ?? null;
  const quote = quoteReturnFile(ret, { currency: order.currency, countryCode: country });
  const asked = returnRequestDate(ret);
  const already = args.done.some((d) => d.action === "RETURN_REFUND" && journalReturnId(d.result) === ret.id);
  const authorization: Authorization = already ? { ok: false, reason: "Ce retour a déjà été remboursé depuis la fiche." } : authorizeReturnRefund({ role: args.role, file: ret, quote, agreements: args.agreements });
  const cap = authorization.ok && authorization.maxAmount !== undefined ? authorization.maxAmount : null;
  const capAt = (n: number) => (cap !== null ? Math.min(n, cap) : n);
  const card = capAt(quote.card.amount);
  const credit = capAt(quote.storeCredit.amount);
  const amount = method === "CARD" ? card : credit;
  const money = (n: number) => `${n.toFixed(2)} ${order.currency}`;

  const summary: string[] = [`Retour${ret.name ? ` ${ret.name}` : ""} : ${ret.items.map((i) => `${i.quantity > 1 ? `${i.quantity} × ` : ""}${itemLabel(i.title, i.size)}`).join(", ")}, payé ${money(quote.gross)}.`];
  if (ret.items.some((i) => !i.priceFromOrder)) summary.push("Article pas retrouvé sur la commande : prix catalogue du dossier de retour, pas forcément le prix payé.");
  const askedOn = asked.known ? `retour demandé le ${dayOf(asked.at)}` : `dossier de retour ouvert le ${dayOf(asked.at)} (${REQUEST_DATE_UNKNOWN})`;
  summary.push(
    quote.days === null
      ? `Date de livraison inconnue : le délai de ${quote.windowDays} jours ne peut pas être vérifié (${askedOn}).`
      : `Livré le ${dayOf(ret.deliveredAt)}, ${askedOn} : ${quote.days} jour${quote.days > 1 ? "s" : ""}, ${quote.withinWindow ? "dans le délai" : "hors délai"} de ${quote.windowDays} jours.`
  );
  if (ret.inspection && ret.inspection.condition !== "ok") summary.push(`Au contrôle, la paire est ${CONDITION_WORDS[ret.inspection.condition] ?? ret.inspection.condition}${ret.inspection.note ? ` (${ret.inspection.note})` : ""}.`);
  if (!authorization.ok && authorization.ask === "AMOUNT") summary.push("Montant à confirmer par Théo : les montants ci-dessous ne sont que le calcul de la règle.");
  if (cap !== null) summary.push(`Accord de Théo sur le montant : ${money(cap)} au plus.`);
  if (method === "CARD") {
    summary.push(
      card < quote.card.amount
        ? `${money(card)} remboursés sur le moyen de paiement d'origine : montant confirmé par Théo (la règle donne ${money(quote.card.amount)}).`
        : quote.eu
          ? `Client livré dans l'UE (${String(country).toUpperCase()}) : ${money(card)} remboursés en entier sur le moyen de paiement d'origine, sans frais.`
          : `${money(card)} remboursés sur le moyen de paiement d'origine : ${money(quote.gross)} moins ${quote.card.feePercent} % de frais de retour (${money(quote.card.fee)}).`
    );
    summary.push(`L'autre choix du client : un avoir de ${money(credit)}.`);
  } else {
    summary.push(
      credit < quote.storeCredit.amount
        ? `Avoir de ${money(credit)} sur le compte client : montant confirmé par Théo (la règle donne ${money(quote.storeCredit.amount)}).`
        : `Avoir de ${money(credit)} sur le compte client${quote.storeCredit.bonus > 0 ? ` : ${money(quote.gross)} plus ${quote.storeCredit.bonusPercent} % de bonus (${money(quote.storeCredit.bonus)})` : ""}, utilisable tout de suite dans la boutique.`
    );
    summary.push(`L'autre choix du client : ${money(card)} sur la carte.`);
  }
  summary.push("Le retour est ensuite fermé dans Shopify et marqué remboursé dans « Suivi des retours ».");
  if (amount > 0) summary.push("Un remboursement ne peut pas être repris une fois lancé.");

  return {
    file,
    preview: {
      kind: "RETURN_REFUND",
      mode: method === "CARD" ? "RETURN_CARD" : "RETURN_STORE_CREDIT",
      orderName: order.name,
      lineId: ret.lineIds[0] ?? null,
      amount,
      currency: order.currency,
      methods: [{ label: RETURN_METHOD_LABEL[method], amount }],
      items: ret.items.map((i) => ({ label: `${itemLabel(i.title, i.size)}${i.priceFromOrder ? "" : " (prix catalogue)"}`, quantity: i.quantity, amount: round2(i.unitPrice * i.quantity) })),
      summary,
      customerNotice: "La boutique envoie au client son e-mail de remboursement (toujours, pour un retour).",
      reversible: false,
      enabled: args.enabled,
      authorization,
      returnId: ret.id,
      method,
      returnQuote: quote,
    },
    parts: [],
    quantity: 0,
    address: null,
    cancelReason: "CUSTOMER",
    returnFile: ret,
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
  result: Prisma.JsonValue | null;
}): SavActionRow => {
  const result = r.result && typeof r.result === "object" && !Array.isArray(r.result) ? (r.result as Record<string, unknown>) : {};
  const previous = result.previousAddress && typeof result.previousAddress === "object" ? checkAddress(result.previousAddress as Record<string, unknown>) : null;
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
    previousAddress: previous?.ok ? previous.address : null,
  };
};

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
    if (input.kind === "RETURN_REFUND") return planReturnRefund({ input, role, file, agreements, done, enabled: deps.enabled() });
    const gesturesDone = round2(done.filter((d) => d.action === "GESTURE").reduce((a, d) => a + (d.amount ? Number(d.amount.toString()) : 0), 0));
    const wanted = input.amount === null || input.amount === undefined ? null : round2(Number(input.amount));
    // The shop may take a moment to show a cancellation: what the journal says was done is not offered again.
    const repeated = (input.kind === "CANCEL" || input.kind === "REFUND_SHIPPING") && done.some((d) => d.action === input.kind && (d.lineId ?? null) === lineId);
    const authorization: Authorization = repeated
      ? { ok: false, reason: input.kind === "CANCEL" ? "Cet article a déjà été annulé depuis la fiche : recharger la page dans un instant." : "La livraison a déjà été remboursée depuis la fiche." }
      : authorizeAction({ kind: input.kind, lineId, amount: wanted, role, decisions: file.assessment.decisions, agreements, gesturesDone, currency: order.currency });
    const base = { kind: input.kind, orderName, lineId, currency: order.currency, enabled: deps.enabled(), authorization, returnId: null, method: null, returnQuote: null };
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
      if (line && (line.stage === "BOUGHT" || line.stage === "ARRIVED")) summary.push("La paire déjà achetée pour ce client reste chez nous : Théo est prévenu automatiquement.");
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
      preview: { ...base, mode, amount, methods: parts.map((p) => ({ label: p.label, amount: p.amount })), items, summary, customerNotice, reversible: false },
      parts,
      quantity: line?.quantity ?? 0,
      address: null,
      cancelReason: line?.stage === "SUPPLIER_CANCELLED" ? "INVENTORY" : "CUSTOMER",
      returnFile: null,
    };
  }

  async function preview(input: ActionInput, role: ActorRole): Promise<ActionPreview> {
    return (await plan(input, role)).preview;
  }

  async function execute(input: ActionInput & { opKey: string; notifyCustomer?: boolean; note?: string | null; expectedAmount?: number | null }, role: ActorRole): Promise<{ message: string; action: SavActionRow; repeated: boolean }> {
    if (!deps.enabled()) throw new SavActionError(`${SAV_ACTIONS_OFF} : rien n'a été fait. Faire l'opération là où elle se fait aujourd'hui (Shopify, « Suivi des retours »), avec les montants de l'aperçu.`, 403);
    const opKey = String(input.opKey ?? "").trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(opKey)) throw new SavActionError("Clé d'opération invalide : recharger la page.");
    const note = String(input.note ?? "").trim().slice(0, 300) || null;

    const before = await prisma.savAction.findUnique({ where: { opKey } });
    if (before?.status === "DONE") return { message: "Cette action a déjà été faite.", action: toRow(before), repeated: true };
    if (before?.status === "PENDING" && deps.now().getTime() - before.createdAt.getTime() < STALE_PENDING_MS) {
      throw new SavActionError("Cette action est en cours : patienter quelques secondes puis recharger la fiche.", 409);
    }

    const p = await plan(input, role);
    if (!p.preview.authorization.ok) throw new SavActionError(p.preview.authorization.reason, 403);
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

    const data = {
      orderName: p.preview.orderName,
      shopifyOrderId: file.shopifyOrderId,
      lineId: p.preview.lineId,
      action: p.preview.kind,
      mode: p.preview.mode,
      amount: p.preview.mode === "ADDRESS_CHANGE" ? null : new Prisma.Decimal(p.preview.amount.toFixed(2)),
      currency: p.preview.currency,
      note,
      status: "PENDING",
      error: null,
      by: role,
      requestId: p.preview.authorization.requestId,
      result: p.address
        ? ({ previousAddress: p.address.previous, newAddress: p.address.next } as unknown as Prisma.InputJsonValue)
        : p.returnFile
          ? ({ returnId: p.returnFile.id, method: p.preview.method } as Prisma.InputJsonValue)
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
      } else if (p.returnFile) {
        // Through the return itself: Shopify processes and closes it, « Suivi des retours » shows it refunded.
        const card = p.preview.method === "CARD";
        const q = p.preview.returnQuote;
        const byRule = q ? (card ? q.card.amount : q.storeCredit.amount) : p.preview.amount;
        const rule =
          p.preview.amount < byRule
            ? `montant confirmé par Théo, ${p.preview.amount.toFixed(2)} au lieu de ${byRule.toFixed(2)} ${p.preview.currency}`
            : card
              ? q?.eu
                ? "client UE, remboursement intégral"
                : `carte −${q?.card.feePercent ?? 5} %`
              : `avoir +${q?.storeCredit.bonusPercent ?? 5} %`;
        let res: { ok: boolean; shopifyStatus?: string | null };
        try {
          res = await deps.refundReturn({
            id: p.returnFile.id,
            method: card ? "original" : "store_credit",
            amount: p.preview.amount,
            reason: `Règle de retour du 9.12.2026 : ${rule} (fiche SAV${note ? ` : ${note}` : ""})`,
            by: role === "admin" ? "Admin (fiche SAV)" : "SAV (fiche)",
          });
        } catch (err) {
          const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;
          if (status === null) {
            // No clear answer: Shopify may have processed it. The return flow refuses a return already processed.
            console.error("[sav] return refund:", (err as Error)?.message ?? err);
            return await fail("Pas de réponse claire de Shopify pour ce retour : vérifier dans « Suivi des retours » et dans Shopify avant de recommencer.");
          }
          return await fail(`Le retour n'a pas été remboursé : ${(err as Error).message}`, status >= 500 ? 502 : status);
        }
        if (!res?.ok) return await fail("Le retour n'a pas été remboursé : réponse vide. Vérifier dans « Suivi des retours ».", 502);
        result = { returnId: p.returnFile.id, method: p.preview.method, shopifyStatus: res.shopifyStatus ?? null };
        message = card ? `Retour remboursé : ${p.preview.amount.toFixed(2)} ${p.preview.currency} sur le moyen de paiement d'origine.` : `Avoir de ${p.preview.amount.toFixed(2)} ${p.preview.currency} créé pour le client.`;
      } else {
        const refund: Record<string, unknown> = {
          orderId: orderGid(file.shopifyOrderId),
          note: staffNote,
          notify: input.notifyCustomer !== false,
          transactions: p.parts.map((part) => ({ orderId: orderGid(file.shopifyOrderId), parentId: part.parentId, gateway: part.gateway, kind: "REFUND", amount: part.amount.toFixed(2) })),
        };
        if (p.preview.mode === "CANCEL_LINE") refund.refundLineItems = [{ lineItemId: lineGid(p.preview.lineId!), quantity: p.quantity, restockType: "CANCEL" }];
        if (p.preview.mode === "REFUND_SHIPPING") refund.shipping = { fullRefund: true };
        const r = await deps.gql<{ refundCreate: { refund: { id: string; totalRefundedSet?: { shopMoney?: { amount?: string } } } | null; userErrors: { message: string }[] } | null }>(
          REFUND_MUTATION,
          { input: refund, key: opKey },
          { estimatedQueryCost: 20, maxAttempts: 1 }
        );
        const errs = [...(r.errors ?? []), ...(r.data?.refundCreate?.userErrors ?? [])];
        if (errs.length || !r.data?.refundCreate?.refund) return await fail(`La boutique a refusé : ${errs.map((e) => e.message).join(" ; ") || "réponse vide"}`, 422);
        result = { refundId: r.data.refundCreate.refund.id, refunded: num(r.data.refundCreate.refund.totalRefundedSet?.shopMoney?.amount) };
        message =
          p.preview.mode === "CANCEL_LINE"
            ? `Article annulé : ${p.preview.amount.toFixed(2)} ${p.preview.currency} remboursés.`
            : p.preview.mode === "REFUND_SHIPPING"
              ? `Livraison remboursée : ${p.preview.amount.toFixed(2)} ${p.preview.currency}.`
              : `Geste de ${p.preview.amount.toFixed(2)} ${p.preview.currency} remboursé.`;
      }
    } catch (err) {
      if (err instanceof SavActionError) throw err;
      console.error("[sav] action:", (err as Error)?.message ?? err);
      return await fail("Pas de réponse claire de la boutique : vérifier la commande dans Shopify avant de recommencer (le même bouton ne rembourse pas deux fois).");
    }

    const saved = await prisma.savAction.update({ where: { id: row.id }, data: { status: "DONE", error: null, result: result as Prisma.InputJsonValue } });
    if (p.preview.mode !== "ADDRESS_CHANGE") {
      const line = p.preview.lineId ? file.order.lines.find((l) => l.id === p.preview.lineId) : null;
      const keeps = line && (line.stage === "BOUGHT" || line.stage === "ARRIVED") ? ` La paire achetée (${line.title}${line.size ? `, ${line.size}` : ""}) reste chez nous.` : "";
      await deps
        .notify({ title: `SAV ${p.preview.orderName} : ${p.preview.amount.toFixed(2)} ${p.preview.currency}`, message: `${message}${keeps} Fait par ${role === "admin" ? "Théo" : "le SAV"}.` })
        .catch(() => undefined);
    }
    return { message, action: toRow(saved), repeated: false };
  }

  return { preview, execute };
}
