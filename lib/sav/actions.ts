import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import {
  addressOneLine,
  authorizeAction,
  cancelMode,
  checkAddress,
  splitRefund,
  type ActorRole,
  type AddressFields,
  type Agreement,
  type Authorization,
  type RefundPart,
  type SavActionKind,
} from "./actionRules";
import { normalizeOrderName } from "./orderFacts";
import type { OrderFile } from "./orderFile";

/**
 * The SAV buttons that change an order in the shop: cancel and refund a line (or the whole order), refund
 * the delivery fee, goodwill refund, change the delivery address.
 *
 * - Off unless SAV_ACTIONS_ENABLED is set: the preview always works (it only reads), the execution refuses.
 * - The rules are checked again on the live order at the moment of the click, whatever the screen showed.
 * - Every action is written to SavAction before the shop is called. The same opKey is the same action: a
 *   retry or a double click cannot refund twice (the key is also given to the shop for refunds).
 * - A refund cannot be taken back. An address change can: the journal keeps the previous address.
 */

export class SavActionError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

export const isSavActionsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => ["1", "true", "yes", "on"].includes(String(env.SAV_ACTIONS_ENABLED ?? "").trim().toLowerCase());

export type ActionMode = "CANCEL_ORDER" | "CANCEL_LINE" | "REFUND_SHIPPING" | "GESTURE" | "ADDRESS_CHANGE";

export type ActionInput = {
  orderName: string;
  kind: SavActionKind;
  lineId?: string | null;
  amount?: number | null;
  address?: Partial<Record<keyof AddressFields, unknown>> | null;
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
  /** What happens, in plain sentences. */
  summary: string[];
  /** False for a refund: money sent back cannot be recalled. */
  reversible: boolean;
  /** Whether the buttons are switched on at all. */
  enabled: boolean;
  authorization: Authorization;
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
};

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
      prisma.savAction.findMany({ where: { orderName, status: "DONE" }, select: { action: true, lineId: true, amount: true, requestId: true } }),
    ]);
    const used = new Set(done.map((d) => d.requestId).filter(Boolean));
    const agreements: Agreement[] = approved.filter((r) => !used.has(r.id)).map((r) => ({ id: r.id, action: r.action, lineId: r.lineId, amount: r.amount === null ? null : Number(r.amount.toString()) }));
    const gesturesDone = round2(done.filter((d) => d.action === "GESTURE").reduce((a, d) => a + (d.amount ? Number(d.amount.toString()) : 0), 0));
    const wanted = input.amount === null || input.amount === undefined ? null : round2(Number(input.amount));
    // The shop may take a moment to show a cancellation: what the journal says was done is not offered again.
    const repeated = (input.kind === "CANCEL" || input.kind === "REFUND_SHIPPING") && done.some((d) => d.action === input.kind && (d.lineId ?? null) === lineId);
    const authorization: Authorization = repeated
      ? { ok: false, reason: input.kind === "CANCEL" ? "Cet article a déjà été annulé depuis la fiche : recharger la page dans un instant." : "La livraison a déjà été remboursée depuis la fiche." }
      : authorizeAction({ kind: input.kind, lineId, amount: wanted, role, decisions: file.assessment.decisions, agreements, gesturesDone, currency: order.currency });
    const base = { kind: input.kind, orderName, lineId, currency: order.currency, enabled: deps.enabled(), authorization };

    if (input.kind === "ADDRESS_CHANGE") {
      const checked = checkAddress(input.address);
      if (!checked.ok) throw new SavActionError(checked.reason);
      const summary = [`Nouvelle adresse de livraison : ${addressOneLine(checked.address)}.`, file.address ? `Adresse actuelle : ${addressOneLine(file.address)}.` : "Aucune adresse enregistrée jusqu'ici."];
      if (order.lines.some((l) => l.stage === "SHIPPED")) summary.push("Une partie est déjà partie : le changement ne vaut que pour ce qui reste à envoyer.");
      summary.push("L'ancienne adresse reste dans le journal : elle peut être remise en un clic.");
      return {
        file,
        preview: { ...base, mode: "ADDRESS_CHANGE", amount: 0, methods: [], summary, reversible: true },
        parts: [],
        quantity: 0,
        address: { previous: file.address, next: checked.address },
        cancelReason: "CUSTOMER",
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
    return {
      file,
      preview: { ...base, mode, amount, methods: parts.map((p) => ({ label: p.label, amount: p.amount })), summary, reversible: false },
      parts,
      quantity: line?.quantity ?? 0,
      address: null,
      cancelReason: line?.stage === "SUPPLIER_CANCELLED" ? "INVENTORY" : "CUSTOMER",
    };
  }

  async function preview(input: ActionInput, role: ActorRole): Promise<ActionPreview> {
    return (await plan(input, role)).preview;
  }

  async function execute(input: ActionInput & { opKey: string; notifyCustomer?: boolean; note?: string | null; expectedAmount?: number | null }, role: ActorRole): Promise<{ message: string; action: SavActionRow; repeated: boolean }> {
    if (!deps.enabled()) throw new SavActionError("Les actions directes ne sont pas activées : faire l'opération dans Shopify (bouton « Ouvrir dans Shopify »).", 403);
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
      result: p.address ? ({ previousAddress: p.address.previous, newAddress: p.address.next } as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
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
