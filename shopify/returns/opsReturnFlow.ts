import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { resolveProcessReturnLineItems } from "@/shopify/returns/returnLineItemsForReceipt";
import { computeReturnRestockingFeeTotal } from "@/shopify/returns/restockingFee";
import { applyShopifyReturnToOrderMatches } from "@/shopify/returns/applyReturnToOrderMatch";
import { restockShopifyReturnOnReceipt } from "@/shopify/returns/restockOnReceipt";
import { intakeLocalStockLotsFromReturnReceipt } from "@/shopify/localStock/intakeFromReturnReceipt";

/**
 * Two-step Shopify return handling for the ops console:
 *   1. Logistics receives the parcel and records the condition. Only an "ok" pair
 *      goes back to stock; anything else stays in quarantine.
 *   2. SAV refunds (store credit or original payment, amount editable) or refuses.
 *
 * Statuses on marketplace_returns: pending_receipt -> inspected -> completed | rejected.
 * The legacy one-shot receipt (`confirmShopifyReturnReceipt`) refuses rows owned by this flow.
 */

export const OPS_FLOW_STATUSES = ["inspecting", "inspected", "refunding"] as const;
const RECEIVABLE = ["pending_receipt", "failed"];

export type InspectionCondition = "ok" | "worn" | "damaged" | "wrong_item";
export type RefundMethod = "store_credit" | "original";

export class OpsReturnError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const RETURN_PROCESS_MUTATION = /* GraphQL */ `
  mutation OpsReturnProcess($input: ReturnProcessInput!) {
    returnProcess(input: $input) {
      return { id status }
      userErrors { field message code }
    }
  }
`;

const RETURN_CLOSE_MUTATION = /* GraphQL */ `
  mutation OpsReturnClose($id: ID!) {
    returnClose(id: $id) {
      return { id status }
      userErrors { field message code }
    }
  }
`;

const ORDER_TRANSACTIONS_QUERY = /* GraphQL */ `
  query OpsOrderTransactions($query: String!) {
    orders(first: 1, query: $query) {
      edges {
        node {
          id
          name
          transactions(first: 50) {
            id
            kind
            status
            gateway
            amountSet { shopMoney { amount currencyCode } }
            parentTransaction { id }
          }
        }
      }
    }
  }
`;

type Audit = Record<string, unknown>;

function pushAudit(existing: unknown, entry: Audit) {
  return [...(Array.isArray(existing) ? existing : []), entry];
}

function userErrorMessage(errors: Array<{ message?: string | null }> | undefined | null) {
  return (errors ?? []).map((e) => String(e?.message || "").trim()).filter(Boolean).join("; ");
}

/** Claims a row by moving it from one of `from` to `to`; fails if another action got there first. */
async function claim(id: string, from: string[], to: string) {
  const res = await prisma.marketplaceReturn.updateMany({
    where: { id, platform: "shopify", localStatus: { in: from } },
    data: { localStatus: to },
  });
  if (res.count !== 1) {
    throw new OpsReturnError("Ce retour a changé d'état entre-temps. Recharge la page.", 409);
  }
}

async function restockTrio(row: { id: string; externalOrderId: string; returnReasonCode: string | null }, raw: any, lineItems: any[]) {
  const now = new Date();
  let restock: Awaited<ReturnType<typeof restockShopifyReturnOnReceipt>> = { ok: false, lines: [] };
  try {
    restock = await restockShopifyReturnOnReceipt({ rawJson: { ...raw, lineItems } });
  } catch (error) {
    console.error("[OPS][RETURN] restock failed", row.id, error);
  }
  let orderMatchApply: Awaited<ReturnType<typeof applyShopifyReturnToOrderMatches>> | null = null;
  try {
    orderMatchApply = await applyShopifyReturnToOrderMatches({
      externalOrderId: row.externalOrderId,
      lineItems,
      returnReasonCode: row.returnReasonCode,
      marketplaceReturnId: row.id,
      appliedAt: now,
    });
  } catch (error) {
    console.error("[OPS][RETURN] order match apply failed", row.id, error);
  }
  let localStockIntake: Awaited<ReturnType<typeof intakeLocalStockLotsFromReturnReceipt>> | null = null;
  try {
    localStockIntake = await intakeLocalStockLotsFromReturnReceipt({
      marketplaceReturnId: row.id,
      updatedMatchIds: orderMatchApply?.updatedMatchIds ?? [],
      restockLines: restock.lines,
      now,
    });
  } catch (error) {
    console.error("[OPS][RETURN] local stock intake failed", row.id, error);
  }
  return { restock, orderMatchApply, localStockIntake };
}

export async function inspectShopifyReturn(input: {
  id: string;
  condition: InspectionCondition;
  boxOk: boolean;
  note: string;
  by: string;
}) {
  const note = input.note.trim();
  if (input.condition !== "ok" && !note) {
    throw new OpsReturnError("Décris le problème quand la paire n'est pas ok.");
  }
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || row.platform !== "shopify") throw new OpsReturnError("Retour introuvable", 404);
  if (!RECEIVABLE.includes(row.localStatus)) {
    throw new OpsReturnError(`Ce retour n'attend pas de colis (état : ${row.localStatus}).`, 409);
  }
  await claim(row.id, RECEIVABLE, "inspecting");

  try {
    const raw = (row.rawJson as any) || {};
    const resolved = await resolveProcessReturnLineItems({ rawJson: raw, returnId: row.externalReturnId });
    const lineItems = resolved.lineItemsForStorage.length ? resolved.lineItemsForStorage : raw.lineItems ?? [];
    const restocked = input.condition === "ok";
    const side = restocked ? await restockTrio(row, raw, lineItems) : null;
    const now = new Date();
    const inspection = {
      condition: input.condition,
      boxOk: input.boxOk,
      note: note || null,
      restocked,
      by: input.by,
      at: now.toISOString(),
    };
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "inspected",
        processStep: "awaiting_refund",
        receivedAt: now,
        failureMessage: null,
        rawJson: {
          ...raw,
          lineItems,
          opsInspection: inspection,
          ...(side ? { restock: side.restock, orderMatchApply: side.orderMatchApply, localStockIntake: side.localStockIntake } : {}),
        },
        auditLogJson: pushAudit(row.auditLogJson, {
          ...inspection,
          step: "ops_return_inspected",
          ok: true,
          restockOk: side?.restock.ok ?? null,
          restockLines: side?.restock.lines ?? null,
        }),
      },
    });
    return { ok: true, restocked, restockOk: side?.restock.ok ?? null };
  } catch (error) {
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: { localStatus: row.localStatus, failureMessage: error instanceof Error ? error.message : String(error) },
    });
    throw error;
  }
}

/** SAV puts a quarantined pair back to stock after all. */
export async function restockInspectedShopifyReturn(input: { id: string; by: string }) {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || row.platform !== "shopify") throw new OpsReturnError("Retour introuvable", 404);
  const raw = (row.rawJson as any) || {};
  if (row.localStatus !== "inspected" || raw.opsInspection?.restocked) {
    throw new OpsReturnError("Seule une paire contrôlée et pas encore remise en stock peut l'être.", 409);
  }
  if (raw.opsInspection?.stockBy === "warehouse") {
    // The pair is in the warehouse stock (its quarantine): a Shopify restock here would count it twice.
    throw new OpsReturnError("La paire est à l'entrepôt : la sortir de quarantaine depuis sa fiche (Entrepôt).", 409);
  }
  await claim(row.id, ["inspected"], "inspecting");
  try {
    const lineItems = Array.isArray(raw.lineItems) ? raw.lineItems : [];
    const side = await restockTrio(row, raw, lineItems);
    const now = new Date();
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "inspected",
        rawJson: {
          ...raw,
          opsInspection: { ...raw.opsInspection, restocked: true, restockedBy: input.by, restockedAt: now.toISOString() },
          restock: side.restock,
          orderMatchApply: side.orderMatchApply,
          localStockIntake: side.localStockIntake,
        },
        auditLogJson: pushAudit(row.auditLogJson, {
          at: now.toISOString(),
          step: "ops_return_restocked_after_quarantine",
          ok: true,
          by: input.by,
          restockOk: side.restock.ok,
        }),
      },
    });
    return { ok: true, restockOk: side.restock.ok };
  } catch (error) {
    await prisma.marketplaceReturn.update({ where: { id: row.id }, data: { localStatus: "inspected" } });
    throw error;
  }
}

export type OrderPayment = {
  paid: number;
  refunded: number;
  refundable: Array<{ id: string; gateway: string; remaining: number }>;
  currency: string;
};

export async function fetchOrderPayment(orderName: string): Promise<OrderPayment | null> {
  const name = orderName.startsWith("#") ? orderName : `#${orderName}`;
  const res = await shopifyGraphQL<{ orders: { edges: Array<{ node: any }> } }>(ORDER_TRANSACTIONS_QUERY, {
    query: `name:${name}`,
  });
  const order = res.data?.orders?.edges?.[0]?.node;
  if (!order) return null;
  const txs: any[] = order.transactions ?? [];
  const ok = txs.filter((t) => t.status === "SUCCESS");
  const amount = (t: any) => Number(t.amountSet?.shopMoney?.amount ?? 0);
  const charges = ok.filter((t) => t.kind === "SALE" || t.kind === "CAPTURE");
  const refunds = ok.filter((t) => t.kind === "REFUND");
  const refundedFor = (id: string) =>
    refunds.filter((r) => r.parentTransaction?.id === id).reduce((s, r) => s + amount(r), 0);
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    paid: round(charges.reduce((s, t) => s + amount(t), 0)),
    refunded: round(refunds.reduce((s, t) => s + amount(t), 0)),
    refundable: charges
      .map((t) => ({ id: String(t.id), gateway: String(t.gateway || ""), remaining: round(amount(t) - refundedFor(String(t.id))) }))
      .filter((t) => t.remaining > 0),
    currency: charges[0]?.amountSet?.shopMoney?.currencyCode ?? "CHF",
  };
}

const SUGGESTED_REFUND_QUERY = /* GraphQL */ `
  query OpsSuggestedRefund($id: ID!, $lines: [ReturnRefundLineItemInput!]!) {
    return(id: $id) {
      suggestedRefund(returnRefundLineItems: $lines) {
        amount { shopMoney { amount currencyCode } }
      }
    }
  }
`;

/**
 * Shopify's own suggestion: discounted line price minus the restocking fee set on the return.
 * Falls back to the local estimate (list price minus fee) when Shopify has no answer.
 */
export async function fetchSuggestedRefund(row: { externalReturnId: string; returnAmount: unknown; rawJson: unknown }) {
  const local = suggestedRefund(row);
  try {
    const resolved = await resolveProcessReturnLineItems({ rawJson: row.rawJson, returnId: row.externalReturnId });
    if (!resolved.items.length) return { ...local, source: "local" as const };
    const res = await shopifyGraphQL<{
      return?: { suggestedRefund?: { amount?: { shopMoney?: { amount?: string | null } | null } | null } | null } | null;
    }>(SUGGESTED_REFUND_QUERY, {
      id: row.externalReturnId,
      lines: resolved.items.map((l) => ({ returnLineItemId: l.id, quantity: l.quantity })),
    });
    const amount = Number(res.data?.return?.suggestedRefund?.amount?.shopMoney?.amount);
    if (Number.isFinite(amount) && amount > 0) {
      return { ...local, net: Math.round(amount * 100) / 100, source: "shopify" as const };
    }
  } catch (error) {
    console.warn("[OPS][RETURN] suggestedRefund lookup failed", row.externalReturnId, error);
  }
  return { ...local, source: "local" as const };
}

export function suggestedRefund(row: { returnAmount: unknown; rawJson: unknown }) {
  const raw = (row.rawJson as any) || {};
  const gross = Number(row.returnAmount ?? 0) || 0;
  const lineItems = Array.isArray(raw.lineItems) ? raw.lineItems : [];
  const { restockingFeeTotal, netAmount } = computeReturnRestockingFeeTotal({ lineItems, grossAmount: gross });
  return { gross, fee: restockingFeeTotal, net: netAmount };
}

/** Splits `amount` over the order's charges, oldest first, without exceeding what is left on each. */
export function allocateOriginalRefund(amount: number, refundable: OrderPayment["refundable"]) {
  const out: Array<{ parentId: string; amount: number }> = [];
  let left = Math.round(amount * 100) / 100;
  for (const t of refundable) {
    if (left <= 0) break;
    const take = Math.min(left, t.remaining);
    out.push({ parentId: t.id, amount: Math.round(take * 100) / 100 });
    left = Math.round((left - take) * 100) / 100;
  }
  return { allocations: out, uncovered: left };
}

export async function refundShopifyReturn(input: {
  id: string;
  method: RefundMethod;
  amount: number;
  reason: string;
  by: string;
}) {
  const amount = Math.round(Number(input.amount) * 100) / 100;
  if (!(amount > 0)) throw new OpsReturnError("Montant invalide");
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || row.platform !== "shopify") throw new OpsReturnError("Retour introuvable", 404);
  if (row.localStatus !== "inspected") {
    throw new OpsReturnError("Le remboursement se fait après le contrôle du colis.", 409);
  }
  const suggested = await fetchSuggestedRefund(row);
  const corrected = Math.abs(amount - suggested.net) >= 0.01;
  if (corrected && !input.reason.trim()) {
    throw new OpsReturnError("Indique pourquoi le montant est corrigé.");
  }
  const raw = (row.rawJson as any) || {};
  const currency = String(row.currency || "CHF");

  let financialTransfer: Record<string, unknown>;
  if (input.method === "store_credit") {
    financialTransfer = {
      issueRefund: {
        orderTransactions: [],
        refundMethods: [{ storeCreditRefund: { amount: { amount: amount.toFixed(2), currencyCode: currency } } }],
      },
    };
  } else {
    const payment = await fetchOrderPayment(row.externalOrderId);
    if (!payment) throw new OpsReturnError("Commande introuvable sur Shopify", 404);
    const { allocations, uncovered } = allocateOriginalRefund(amount, payment.refundable);
    if (uncovered > 0) {
      throw new OpsReturnError(
        `Montant trop élevé : il reste ${(amount - uncovered).toFixed(2)} ${currency} remboursables sur le paiement d'origine.`
      );
    }
    financialTransfer = {
      issueRefund: {
        orderTransactions: allocations.map((a) => ({
          parentId: a.parentId,
          transactionAmount: { amount: a.amount.toFixed(2), currencyCode: currency },
        })),
      },
    };
  }

  await claim(row.id, ["inspected"], "refunding");
  try {
    const resolved = await resolveProcessReturnLineItems({ rawJson: raw, returnId: row.externalReturnId });
    if (!resolved.items.length) throw new OpsReturnError("Lignes du retour introuvables sur Shopify", 502);
    const processResult = await shopifyGraphQL<{
      returnProcess?: { return?: { status?: string | null } | null; userErrors?: Array<{ message?: string | null }> };
    }>(RETURN_PROCESS_MUTATION, {
      input: {
        returnId: row.externalReturnId,
        returnLineItems: resolved.items,
        financialTransfer,
        notifyCustomer: true,
      },
    });
    const processError =
      userErrorMessage(processResult.errors) || userErrorMessage(processResult.data?.returnProcess?.userErrors);
    if (processError) throw new OpsReturnError(`Shopify : ${processError}`, 502);

    let shopifyStatus = String(processResult.data?.returnProcess?.return?.status || "").toUpperCase();
    if (shopifyStatus !== "CLOSED") {
      const close = await shopifyGraphQL<{
        returnClose?: { return?: { status?: string | null } | null; userErrors?: Array<{ message?: string | null }> };
      }>(RETURN_CLOSE_MUTATION, { id: row.externalReturnId });
      const closeError = userErrorMessage(close.errors) || userErrorMessage(close.data?.returnClose?.userErrors);
      if (closeError) console.warn("[OPS][RETURN] returnClose soft-fail", row.id, closeError);
      else shopifyStatus = String(close.data?.returnClose?.return?.status || "CLOSED").toUpperCase();
    }

    if (!raw.orderMatchApply) {
      try {
        raw.orderMatchApply = await applyShopifyReturnToOrderMatches({
          externalOrderId: row.externalOrderId,
          lineItems: Array.isArray(raw.lineItems) ? raw.lineItems : [],
          returnReasonCode: row.returnReasonCode,
          marketplaceReturnId: row.id,
          appliedAt: new Date(),
        });
      } catch (error) {
        console.error("[OPS][RETURN] order match apply failed", row.id, error);
      }
    }

    const now = new Date();
    const refund = {
      method: input.method,
      amount: amount.toFixed(2),
      currencyCode: currency,
      suggested: suggested.net,
      correction: corrected ? input.reason.trim() : null,
      by: input.by,
      at: now.toISOString(),
    };
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "completed",
        processStep: "close_done",
        completedAt: now,
        failureMessage: null,
        miraklStatus: shopifyStatus || "CLOSED",
        rawJson: {
          ...raw,
          restockingFee: { total: suggested.fee, appliedDefaultPercent: false },
          opsRefund: refund,
          ...(input.method === "store_credit"
            ? { storeCredit: { issuedAt: now.toISOString(), method: "returnProcess", amount: refund.amount, currencyCode: currency } }
            : {}),
        },
        auditLogJson: pushAudit(row.auditLogJson, { ...refund, step: "ops_return_refunded", ok: true, shopifyStatus }),
      },
    });
    return { ok: true, shopifyStatus };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "inspected",
        failureMessage: message,
        auditLogJson: pushAudit(row.auditLogJson, { at: new Date().toISOString(), step: "ops_return_refund_failed", ok: false, error: message, by: input.by }),
      },
    });
    throw error;
  }
}

/** SAV refuses the refund: the return is closed on Shopify without money back. */
export async function refuseShopifyReturn(input: { id: string; reason: string; by: string }) {
  const reason = input.reason.trim();
  if (!reason) throw new OpsReturnError("Indique la raison du refus.");
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || row.platform !== "shopify") throw new OpsReturnError("Retour introuvable", 404);
  if (row.localStatus !== "inspected") throw new OpsReturnError("Le refus se fait après le contrôle du colis.", 409);
  await claim(row.id, ["inspected"], "refunding");
  try {
    const close = await shopifyGraphQL<{
      returnClose?: { return?: { status?: string | null } | null; userErrors?: Array<{ message?: string | null }> };
    }>(RETURN_CLOSE_MUTATION, { id: row.externalReturnId });
    const closeError = userErrorMessage(close.errors) || userErrorMessage(close.data?.returnClose?.userErrors);
    if (closeError) throw new OpsReturnError(`Shopify : ${closeError}`, 502);
    const now = new Date();
    const raw = (row.rawJson as any) || {};
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "rejected",
        processStep: "close_done",
        completedAt: now,
        failureMessage: null,
        staffNote: reason,
        miraklStatus: String(close.data?.returnClose?.return?.status || "CLOSED").toUpperCase(),
        rawJson: { ...raw, opsRefusal: { reason, by: input.by, at: now.toISOString() } },
        auditLogJson: pushAudit(row.auditLogJson, { at: now.toISOString(), step: "ops_return_refused", ok: true, reason, by: input.by }),
      },
    });
    return { ok: true };
  } catch (error) {
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: { localStatus: "inspected", failureMessage: error instanceof Error ? error.message : String(error) },
    });
    throw error;
  }
}

/**
 * A pair of a Shopify order scanned back at the warehouse (« Retours », Entrepôt) and declared checked there
 * (« Contrôlée » or « Problème »). That is the logistics step of the two-step flow above: the return file of the
 * order becomes `inspected` and the refund opens on the SAV order file, without a second control in
 * « Suivi des retours ».
 *
 * - Nothing is sent to Shopify and no stock moves here: the warehouse scan already put the pair in the warehouse
 *   stock (or its quarantine), so the Shopify restock of `inspectShopifyReturn` is not run (it would count it twice).
 * - A return of several pairs opens once the last pair is scanned; each scan is kept on the file (one per pair).
 * - Idempotent: the same pair scanned twice, or a file already checked, changes nothing.
 * - Never throws: the warehouse return is never undone by this; what could not be done comes back as a message.
 */
export type WarehouseReturnReceiptInput = {
  channel: string | null;
  orderRef: string | null;
  /** The return number typed at the warehouse, when any: picks the file when the order has several. */
  returnRef: string | null;
  returnKind: string | null;
  /** PENDING (to check), PASSED (checked, like new), QUARANTINE (problem). */
  qcState: string | null;
  unitId: string | null;
  labelCode: string | null;
  boxCondition: string | null;
  note: string | null;
  by: string;
};

export type WarehouseReturnReceipt = {
  /**
   * unlocked: the file is checked, the SAV may refund. partial: pairs still to come. already: nothing to do.
   * not_checked: pair declared « À contrôler ». none / ambiguous / error: the control stays manual.
   * skipped: not a Shopify customer return.
   */
  status: "unlocked" | "partial" | "already" | "not_checked" | "none" | "ambiguous" | "error" | "skipped";
  returnId: string | null;
  message: string | null;
};

type WarehouseReceiptEntry = { unitId: string; labelCode: string | null; qcState: string; note: string | null; boxCondition: string | null; by: string; at: string };

const MANUAL = "le contrôle se fait à la main dans « Suivi des retours »";

function orderNameVariants(ref: string): string[] {
  const bare = ref.replace(/^#/, "");
  return [...new Set([ref, bare, `#${bare}`])];
}

function returnQuantity(row: { quantity?: number | null }, raw: any): number {
  const lines = Array.isArray(raw?.lineItems) ? raw.lineItems : [];
  const fromLines = lines.reduce((sum: number, l: any) => sum + (Number(l?.quantity) > 0 ? Number(l.quantity) : 0), 0);
  if (fromLines > 0) return fromLines;
  return Number(row.quantity) > 0 ? Number(row.quantity) : 1;
}

function matchesReturnRef(row: { id: string; externalReturnId: string; returnLabelNumber: string | null }, raw: any, ref: string): boolean {
  const want = ref.trim().toLowerCase().replace(/^#/, "");
  if (!want) return false;
  const keys = [row.id, row.externalReturnId, row.externalReturnId.split("/").pop(), row.returnLabelNumber, raw?.return?.name]
    .map((k) => String(k ?? "").trim().toLowerCase().replace(/^#/, ""))
    .filter(Boolean);
  return keys.includes(want);
}

export async function receiveShopifyReturnFromWarehouse(input: WarehouseReturnReceiptInput): Promise<WarehouseReturnReceipt> {
  const skip: WarehouseReturnReceipt = { status: "skipped", returnId: null, message: null };
  if (!String(input.channel ?? "").toUpperCase().startsWith("SHOPIFY")) return skip;
  if (input.returnKind !== "CUSTOMER_RETURN") return skip;
  const ref = String(input.orderRef ?? "").trim();
  const unitId = String(input.unitId ?? "").trim();
  if (!ref || !unitId) return skip;
  const orderName = ref.startsWith("#") ? ref : `#${ref}`;
  try {
    if (input.qcState !== "PASSED" && input.qcState !== "QUARANTINE") {
      return {
        status: "not_checked",
        returnId: null,
        message: `Paire « à contrôler » : le remboursement de la commande ${orderName} reste bloqué au SAV ; une fois la paire contrôlée, ${MANUAL}.`,
      };
    }
    const rows = await prisma.marketplaceReturn.findMany({
      where: { platform: "shopify", externalOrderId: { in: orderNameVariants(ref) } },
      orderBy: { createdAt: "desc" },
    });
    const withRaw = rows.map((row) => ({ row, raw: ((row.rawJson as any) || {}) as any }));
    const seen = withRaw.find(({ raw }) => Array.isArray(raw.warehouseReceipts) && raw.warehouseReceipts.some((r: any) => r?.unitId === unitId));
    if (seen) return { status: "already", returnId: seen.row.id, message: null };

    const typed = input.returnRef ? withRaw.filter(({ row, raw }) => matchesReturnRef(row, raw, input.returnRef!)) : [];
    const pool = typed.length ? typed : withRaw;
    const open = pool.filter(({ row }) => RECEIVABLE.includes(row.localStatus));
    if (open.length === 0) {
      if (pool.length) {
        return { status: "already", returnId: pool[0].row.id, message: `Le retour de la commande ${orderName} est déjà contrôlé.` };
      }
      return {
        status: "none",
        returnId: null,
        message: `Aucun dossier retour Shopify pour la commande ${orderName} : rien à débloquer au SAV (si le client a un retour, ${MANUAL}).`,
      };
    }
    if (open.length > 1) {
      return {
        status: "ambiguous",
        returnId: null,
        message: `Plusieurs retours ouverts pour la commande ${orderName} : ${MANUAL} (ou saisir le numéro de retour).`,
      };
    }

    const { row, raw } = open[0];
    const now = new Date();
    const by = `Entrepôt (${input.by})`;
    const receipt: WarehouseReceiptEntry = {
      unitId,
      labelCode: input.labelCode ?? null,
      qcState: input.qcState,
      note: input.note?.trim() || null,
      boxCondition: input.boxCondition ?? null,
      by,
      at: now.toISOString(),
    };
    const receipts: WarehouseReceiptEntry[] = [...(Array.isArray(raw.warehouseReceipts) ? raw.warehouseReceipts : []), receipt];
    const needed = returnQuantity(row, raw);

    if (receipts.length < needed) {
      const res = await prisma.marketplaceReturn.updateMany({
        where: { id: row.id, platform: "shopify", localStatus: { in: RECEIVABLE } },
        data: {
          rawJson: { ...raw, warehouseReceipts: receipts },
          auditLogJson: pushAudit(row.auditLogJson, { ...receipt, step: "warehouse_return_pair_received", ok: true, of: needed }),
        },
      });
      if (res.count !== 1) return { status: "error", returnId: row.id, message: `Le retour de la commande ${orderName} a changé d'état entre-temps : ${MANUAL}.` };
      return {
        status: "partial",
        returnId: row.id,
        message: `${receipts.length} paire(s) sur ${needed} reçue(s) pour le retour de la commande ${orderName} : le remboursement SAV se débloque à la dernière.`,
      };
    }

    const problems = receipts.filter((r) => r.qcState === "QUARANTINE");
    const inspection = {
      condition: (problems.length ? "damaged" : "ok") as InspectionCondition,
      boxOk: !receipts.some((r) => r.boxCondition === "DAMAGED" || r.boxCondition === "MISSING"),
      note: problems.length ? problems.map((r) => r.note).filter(Boolean).join(" · ") || "Problème constaté à l'entrepôt." : null,
      // In the warehouse stock (not in its quarantine). Shopify stock is not touched here: see above.
      restocked: problems.length === 0,
      stockBy: "warehouse",
      by,
      at: now.toISOString(),
    };
    const res = await prisma.marketplaceReturn.updateMany({
      where: { id: row.id, platform: "shopify", localStatus: { in: RECEIVABLE } },
      data: {
        localStatus: "inspected",
        processStep: "awaiting_refund",
        receivedAt: now,
        failureMessage: null,
        rawJson: { ...raw, warehouseReceipts: receipts, opsInspection: inspection },
        auditLogJson: pushAudit(row.auditLogJson, { ...inspection, step: "warehouse_return_inspected", ok: true, units: receipts.map((r) => r.unitId) }),
      },
    });
    if (res.count !== 1) return { status: "error", returnId: row.id, message: `Le retour de la commande ${orderName} a changé d'état entre-temps : ${MANUAL}.` };
    return {
      status: "unlocked",
      returnId: row.id,
      message: problems.length
        ? `Retour de la commande ${orderName} contrôlé (problème signalé) : le SAV décide du remboursement sur la fiche.`
        : `Retour de la commande ${orderName} contrôlé : le SAV peut rembourser depuis la fiche.`,
    };
  } catch (error) {
    console.error("[OPS][RETURN] warehouse receipt failed", orderName, error);
    return { status: "error", returnId: null, message: `Le dossier retour de la commande ${orderName} n'a pas pu être mis à jour : ${MANUAL}.` };
  }
}
