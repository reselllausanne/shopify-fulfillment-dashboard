import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { resolveProcessReturnLineItems } from "@/shopify/returns/returnLineItemsForReceipt";
import { computeReturnRestockingFeeTotal } from "@/shopify/returns/restockingFee";
import { applyShopifyReturnToOrderMatches } from "@/shopify/returns/applyReturnToOrderMatch";
import { resolveReturnPairs, type ReturnPair } from "@/shopify/returns/returnPairs";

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
          shippingAddress { countryCodeV2 }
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

/**
 * A pair checked « ok » goes back to stock in the warehouse module only (its desk then creates the pair, prints its
 * label and reserves its rack place). Nothing is added on Shopify any more (no +1 on « AAAAAAA-Warehouse
 * Bussigny », no old THE_ lot): the warehouse is the single stock. The order-match ledger still records the return.
 */
async function backToStock(row: { id: string; externalOrderId: string; returnReasonCode: string | null }, raw: any, lineItems: any[]) {
  let orderMatchApply: Awaited<ReturnType<typeof applyShopifyReturnToOrderMatches>> | null = null;
  try {
    orderMatchApply = await applyShopifyReturnToOrderMatches({
      externalOrderId: row.externalOrderId,
      lineItems,
      returnReasonCode: row.returnReasonCode,
      marketplaceReturnId: row.id,
      appliedAt: new Date(),
      countryCode: raw?.order?.countryCode ?? null,
    });
  } catch (error) {
    console.error("[OPS][RETURN] order match apply failed", row.id, error);
  }
  let pairs: ReturnPair[] = [];
  try {
    pairs = await resolveReturnPairs(lineItems);
  } catch (error) {
    console.error("[OPS][RETURN] pairs lookup failed", row.id, error);
  }
  return { orderMatchApply, pairs };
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
    const side = restocked ? await backToStock(row, raw, lineItems) : null;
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
          ...(side ? { orderMatchApply: side.orderMatchApply, warehousePairs: side.pairs } : {}),
        },
        auditLogJson: pushAudit(row.auditLogJson, {
          ...inspection,
          step: "ops_return_inspected",
          ok: true,
          warehousePairs: side?.pairs.length ?? null,
        }),
      },
    });
    return { ok: true, restocked, returnId: row.id, orderName: raw?.order?.name ?? row.externalOrderId, pairs: side?.pairs ?? [] };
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
  await claim(row.id, ["inspected"], "inspecting");
  try {
    const lineItems = Array.isArray(raw.lineItems) ? raw.lineItems : [];
    const side = await backToStock(row, raw, lineItems);
    const now = new Date();
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "inspected",
        rawJson: {
          ...raw,
          opsInspection: { ...raw.opsInspection, restocked: true, restockedBy: input.by, restockedAt: now.toISOString() },
          orderMatchApply: side.orderMatchApply,
          warehousePairs: side.pairs,
        },
        auditLogJson: pushAudit(row.auditLogJson, {
          at: now.toISOString(),
          step: "ops_return_restocked_after_quarantine",
          ok: true,
          by: input.by,
          warehousePairs: side.pairs.length,
        }),
      },
    });
    return { ok: true, returnId: row.id, orderName: raw?.order?.name ?? row.externalOrderId, pairs: side.pairs };
  } catch (error) {
    await prisma.marketplaceReturn.update({ where: { id: row.id }, data: { localStatus: "inspected" } });
    throw error;
  }
}

/** The pairs of a return put back to stock, for the warehouse desk to take them in (labels, rack places). */
export async function returnPairsFor(input: { id: string }) {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || row.platform !== "shopify") throw new OpsReturnError("Retour introuvable", 404);
  const raw = (row.rawJson as any) || {};
  if (!raw.opsInspection?.restocked) throw new OpsReturnError("Cette paire n'a pas été remise en stock au contrôle.", 409);
  const stored = Array.isArray(raw.warehousePairs) ? (raw.warehousePairs as ReturnPair[]) : null;
  const pairs = stored && stored.length ? stored : await resolveReturnPairs(Array.isArray(raw.lineItems) ? raw.lineItems : []);
  if (!stored?.length && pairs.length) {
    await prisma.marketplaceReturn.update({ where: { id: row.id }, data: { rawJson: { ...raw, warehousePairs: pairs } } });
  }
  return { ok: true, returnId: row.id, orderName: raw?.order?.name ?? row.externalOrderId, pairs };
}

/** The desk says the pairs of this return are not on the shelves (sold meanwhile, never came back): stop listing it. */
export async function skipReturnIntake(input: { id: string; by: string }) {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || row.platform !== "shopify") throw new OpsReturnError("Retour introuvable", 404);
  const raw = (row.rawJson as any) || {};
  const at = new Date().toISOString();
  await prisma.marketplaceReturn.update({
    where: { id: row.id },
    data: {
      rawJson: { ...raw, warehouseIntake: { skipped: true, by: input.by, at } },
      auditLogJson: pushAudit(row.auditLogJson, { at, step: "warehouse_intake_skipped", ok: true, by: input.by }),
    },
  });
  return { ok: true };
}

export type OrderPayment = {
  paid: number;
  refunded: number;
  refundable: Array<{ id: string; gateway: string; remaining: number }>;
  currency: string;
  /** Delivery country (two letters): an EU customer is refunded in full. Null when unknown. */
  countryCode: string | null;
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
    countryCode: String(order.shippingAddress?.countryCodeV2 ?? "").trim().toUpperCase() || null,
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

/** Local estimate: list price minus the return's fee (Shopify's line fees, else the rule; none for an EU delivery). */
export function suggestedRefund(row: { returnAmount: unknown; rawJson: unknown }) {
  const raw = (row.rawJson as any) || {};
  const gross = Number(row.returnAmount ?? 0) || 0;
  const lineItems = Array.isArray(raw.lineItems) ? raw.lineItems : [];
  const { restockingFeeTotal, netAmount } = computeReturnRestockingFeeTotal({
    lineItems,
    grossAmount: gross,
    countryCode: raw.order?.countryCode ?? null,
  });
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
          countryCode: raw.order?.countryCode ?? null,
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
