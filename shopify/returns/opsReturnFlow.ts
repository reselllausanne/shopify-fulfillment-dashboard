import { settlesByItself } from "@/decathlon/returns/receipt/settleRule";
import { prisma } from "@/app/lib/prisma";
import { validateGtin } from "@/app/lib/normalize";
import { extractGtinFromOfferSku } from "@/decathlon/returns/restockFromReturnLine";
import { feePolicyFor, quoteReturnRefund } from "@/lib/sav/returnFees";
import { closeReturnTasksForFile, openReturnDecisionTask, type ReturnInspection, type SavTaskDetails } from "@/lib/sav/tasks";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { resolveProcessReturnLineItems } from "@/shopify/returns/returnLineItemsForReceipt";
import { computeReturnRestockingFeeTotal } from "@/shopify/returns/restockingFee";
import { applyShopifyReturnToOrderMatches } from "@/shopify/returns/applyReturnToOrderMatch";
import { resolveReturnPairs, type ReturnPair } from "@/shopify/returns/returnPairs";
import { cancelExchangePart, releaseExchangeAfterCheck } from "@/lib/sav/exchange";

/**
 * Two-step return handling for the ops console, every channel's return file (Shopify, Decathlon, Galaxus):
 *   1. The returns desk receives the parcel and records the condition (one pop-up). Only an "ok" pair goes back
 *      to stock; anything else stays aside. The same gesture opens (or completes) the customer-service task of
 *      the file (lib/sav/tasks), so nobody has to say twice that the parcel is here.
 *   2. The SAV decides from its sheet: refund (store credit or original payment, Shopify) or close without refund.
 *      That decision closes the task by itself. Decathlon and Galaxus money moves on their portals.
 *
 * Statuses on marketplace_returns: pending_receipt -> inspected -> completed | rejected.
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
    where: { id, localStatus: { in: from } },
    data: { localStatus: to },
  });
  if (res.count !== 1) {
    throw new OpsReturnError("Ce retour a changé d'état entre-temps. Recharge la page.", 409);
  }
}

/** The channel word of the customer-service screens for a return file's platform. */
export function channelForPlatform(platform: string | null | undefined): string {
  const p = String(platform ?? "shopify").toLowerCase();
  if (p === "decathlon") return "DECATHLON";
  if (p.startsWith("galaxus")) return "GALAXUS";
  return "SHOPIFY";
}

/** The return file platform behind a warehouse sale channel (SHOPIFY, GALAXUS_WAREHOUSE, DECATHLON…); null when none. */
export function platformForChannel(channel: string | null | undefined): string | null {
  const c = String(channel ?? "").toUpperCase();
  if (c.startsWith("SHOPIFY")) return "shopify";
  if (c.startsWith("DECATHLON")) return "decathlon";
  if (c.startsWith("GALAXUS")) return "galaxus";
  return null;
}

type MarketplaceRowLike = { sku: string | null; productTitle: string | null; quantity: number; rawJson: unknown; externalReturnId?: string | null };

/**
 * A parcel of ours that came back undelivered (lib/outboundTracking): a return file with no marketplace or Shopify
 * return behind it. Its lines are its own (title, size, barcode), whatever the platform.
 */
export function isUndeliverableFile(row: { externalReturnId?: string | null; rawJson: unknown }): boolean {
  const raw = (row.rawJson as any) || {};
  return raw.kind === "UNDELIVERABLE" || String(row.externalReturnId ?? "").startsWith("undeliverable:");
}

/**
 * The pairs of a marketplace (non-Shopify) or undeliverable return file, from what the file holds: its lines when
 * they carry a barcode, else the offer SKU (`STX_<gtin>`), one entry per pair. Without a barcode the desk takes the
 * pair in by scanning its box.
 */
export function pairsFromMarketplaceRow(row: MarketplaceRowLike): ReturnPair[] {
  const raw = (row.rawJson as any) || {};
  const lines: any[] = Array.isArray(raw.lineItems) ? raw.lineItems : [];
  if (lines.some((l) => l?.gtin || l?.title)) {
    return lines.flatMap((l, i) => {
      const digits = String(l?.gtin ?? "").replace(/\D/g, "");
      const lineSku = String(l?.sku ?? "").trim() || null;
      const gtin = (digits && validateGtin(digits) ? digits : null) ?? extractGtinFromOfferSku(lineSku);
      const quantity = Math.max(1, Math.trunc(Number(l?.quantity ?? 1) || 1));
      return Array.from({ length: quantity }, (_, k) => ({
        key: `${i}:${k}`,
        sku: lineSku,
        gtin,
        name: String(l?.title ?? "").trim() || lineSku || "Article retourné",
        sizeLabel: String(l?.variantTitle ?? "").trim() || null,
        styleCode: null,
        imageUrl: String(l?.imageUrl ?? "").trim() || null,
        problem: gtin ? null : "Code-barres inconnu du dossier : scanner celui de la boîte sur la page Retours",
      }));
    });
  }
  const sku = String(row.sku ?? raw.offerSku ?? raw.sku ?? "").trim() || null;
  const given = String(raw.gtin ?? raw.ean ?? "").replace(/\D/g, "");
  const gtin = (given && validateGtin(given) ? given : null) ?? extractGtinFromOfferSku(sku) ?? (sku && validateGtin(sku) ? sku : null);
  const name = String(row.productTitle ?? raw.productTitle ?? "").trim() || sku || "Article retourné";
  const sizeLabel = String(raw.sizeLabel ?? raw.size ?? "").trim() || null;
  const quantity = Math.max(1, Math.trunc(Number(row.quantity ?? 1) || 1));
  return Array.from({ length: quantity }, (_, k) => ({
    key: `0:${k}`,
    sku,
    gtin,
    name,
    sizeLabel,
    styleCode: null,
    imageUrl: null,
    problem: gtin ? null : "Code-barres inconnu du dossier : scanner celui de la boîte sur la page Retours",
  }));
}

const INSPECTION_UNIT_CONDITION: Record<InspectionCondition, string> = { ok: "NEW", worn: "USED", damaged: "DAMAGED", wrong_item: "UNKNOWN" };

type FileRow = { id: string; platform: string; externalOrderId: string; externalReturnId?: string | null; returnLabelNumber: string | null; productTitle: string | null; returnAmount: unknown; returnReasonCode?: string | null; currency?: string | null; rawJson: unknown };

/**
 * Pure: what the customer gets back for a Shopify return file by the rule of 2026-12-09, from what the file holds
 * (the list price of the return; the order sheet refines it with the paid price). Null when the file has no amount
 * or is not a Shopify file: a marketplace refund is the portal's.
 */
export function returnTaskQuote(row: Pick<FileRow, "platform" | "returnAmount" | "returnReasonCode" | "currency" | "externalReturnId" | "rawJson">): SavTaskDetails["refundQuote"] {
  if (row.platform !== "shopify") return null;
  const gross = Number(row.returnAmount ?? 0) || 0;
  if (!(gross > 0)) return null;
  const raw = (row.rawJson as any) || {};
  const currency = String(row.currency || "CHF");
  const undeliverable = isUndeliverableFile(row);
  const q = quoteReturnRefund({
    items: [{ unitPrice: gross, quantity: 1 }],
    currency,
    deliveredAt: null,
    countryCode: raw.order?.countryCode ?? null,
    policy: feePolicyFor({ reasonCode: row.returnReasonCode ?? null, undeliverable }),
  });
  return { currency: q.currency, gross: q.gross, card: q.card.amount, storeCredit: undeliverable ? null : q.storeCredit.amount, fullRefund: q.card.feePercent === 0 };
}

/**
 * The desk controlled the parcel: the customer-service task of the file opens (or is completed) with what was seen,
 * whatever the channel. The SAV refunds a Shopify return from its sheet; a Decathlon or Galaxus one on the portal.
 * Never fails the control: an error comes back as null and is logged.
 */
export async function openTaskForInspectedFile(row: FileRow, raw: any, inspection: ReturnInspection, pairs: ReturnPair[]): Promise<{ id: string; title: string } | null> {
  try {
    const first = pairs[0] ?? null;
    const line = Array.isArray(raw.lineItems) ? raw.lineItems[0] : null;
    const gross = suggestedRefund(row).gross;
    const task = await openReturnDecisionTask({
      channel: channelForPlatform(row.platform),
      orderRef: row.externalOrderId,
      orderName: raw?.order?.name ?? row.externalOrderId,
      marketplaceReturnId: row.id,
      details: {
        seenBy: "WAREHOUSE",
        productName: first?.name ?? line?.title ?? row.productTitle ?? null,
        sizeLabel: first?.sizeLabel ?? line?.variantTitle ?? null,
        gtin: first?.gtin ?? null,
        returnKind: isUndeliverableFile(row) ? "SHIPMENT_CANCELLED" : "CUSTOMER_RETURN",
        qcState: inspection.condition === "ok" ? "PASSED" : "QUARANTINE",
        condition: INSPECTION_UNIT_CONDITION[inspection.condition] ?? "UNKNOWN",
        boxCondition: inspection.boxOk === false ? "DAMAGED" : inspection.boxOk ? "GOOD" : "UNKNOWN",
        note: inspection.note,
        returnRef: raw?.return?.name ?? row.returnLabelNumber ?? null,
        soldChf: gross > 0 ? gross : null,
        inspection,
        refundQuote: returnTaskQuote(row),
      },
      by: inspection.by ?? "warehouse",
    });
    return { id: task.id, title: task.title };
  } catch (error) {
    console.error("[OPS][RETURN] customer-service task", row.id, error);
    return null;
  }
}

/** The task of a return file closes with the SAV's decision; never fails the decision itself. */
async function closeTaskOfFile(fileId: string, decision: string, by: string): Promise<void> {
  try {
    await closeReturnTasksForFile(fileId, decision, by);
  } catch (error) {
    console.warn("[OPS][RETURN] task close soft-fail", fileId, error);
  }
}

/**
 * The lines of a marketplace return file as the control stores them (what the marketplace gave, one line).
 */
function marketplaceLineItems(row: { sku: string | null; productTitle: string | null; quantity: number }, raw: any): any[] {
  return Array.isArray(raw.lineItems) && raw.lineItems.length ? raw.lineItems : [{ title: row.productTitle, sku: row.sku, quantity: row.quantity }];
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
  if (!row) throw new OpsReturnError("Retour introuvable", 404);
  if (!RECEIVABLE.includes(row.localStatus)) {
    throw new OpsReturnError(`Ce retour n'attend pas de colis (état : ${row.localStatus}).`, 409);
  }
  await claim(row.id, RECEIVABLE, "inspecting");

  try {
    const raw = (row.rawJson as any) || {};
    // An undelivered parcel of ours has no Shopify return to ask: its file knows its lines.
    const shopify = row.platform === "shopify" && !isUndeliverableFile(row);
    let lineItems: any[];
    if (shopify) {
      const resolved = await resolveProcessReturnLineItems({ rawJson: raw, returnId: row.externalReturnId });
      lineItems = resolved.lineItemsForStorage.length ? resolved.lineItemsForStorage : raw.lineItems ?? [];
    } else {
      lineItems = marketplaceLineItems(row, raw);
    }
    const restocked = input.condition === "ok";
    // Shopify: the order-match ledger records the return and the pairs are read from the shop. A marketplace file
    // has no ledger line: its pairs come from the offer SKU.
    const side = restocked ? (shopify ? await backToStock(row, raw, lineItems) : { orderMatchApply: null, pairs: await filePairsWithBarcodes(row) }) : null;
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
    // A Decathlon pair checked ok is refunded by itself within minutes (decathlon/returns/receipt/settle.ts): nothing
    // to decide, customer service hears of it only when Decathlon keeps refusing.
    const autoRefund = settlesByItself({ ...row, localStatus: "inspected", rawJson: { ...raw, opsInspection: inspection } });
    const savTask = autoRefund ? null : await openTaskForInspectedFile(row, raw, inspection, side?.pairs ?? []);
    // A size exchange checked ok: the new size goes to the buyer now (never on a pair that came back not ok).
    if (restocked) await releaseExchangeAfterCheck(row.id, input.by);
    return { ok: true, restocked, returnId: row.id, platform: row.platform, orderName: raw?.order?.name ?? row.externalOrderId, pairs: side?.pairs ?? [], savTask, autoRefund };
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
  if (!row) throw new OpsReturnError("Retour introuvable", 404);
  const raw = (row.rawJson as any) || {};
  if (row.localStatus !== "inspected" || raw.opsInspection?.restocked) {
    throw new OpsReturnError("Seule une paire contrôlée et pas encore remise en stock peut l'être.", 409);
  }
  await claim(row.id, ["inspected"], "inspecting");
  try {
    const lineItems = Array.isArray(raw.lineItems) ? raw.lineItems : [];
    const side = row.platform === "shopify" && !isUndeliverableFile(row) ? await backToStock(row, raw, lineItems) : { orderMatchApply: null, pairs: await filePairsWithBarcodes(row) };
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
/**
 * The pairs of a file that has no Shopify return behind it (an undelivered parcel of ours, a marketplace line), with
 * their barcodes: from the file, and for a shop order whose file knows no barcode, from the shop by SKU (the variant's
 * barcode). Without it the desk had no barcode to take the pair in with (2026-12-21, #7901).
 */
export async function filePairsWithBarcodes(row: MarketplaceRowLike & { platform?: string | null }): Promise<ReturnPair[]> {
  const raw = (row.rawJson as any) || {};
  const pairs = pairsFromMarketplaceRow(row);
  if (String(row.platform ?? "") !== "shopify" || (pairs.length && pairs.every((p) => p.gtin))) return pairs;
  const fromShop = await resolveReturnPairs(Array.isArray(raw.lineItems) ? raw.lineItems : []).catch(() => [] as ReturnPair[]);
  return fromShop.length && fromShop.filter((p) => p.gtin).length >= pairs.filter((p) => p.gtin).length ? fromShop : pairs;
}

export async function returnPairsFor(input: { id: string }) {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row) throw new OpsReturnError("Retour introuvable", 404);
  const raw = (row.rawJson as any) || {};
  if (!raw.opsInspection?.restocked) throw new OpsReturnError("Cette paire n'a pas été remise en stock au contrôle.", 409);
  const stored = Array.isArray(raw.warehousePairs) ? (raw.warehousePairs as ReturnPair[]) : null;
  // Pairs kept from an earlier read are reused only when every one has its barcode: a pair kept without one (an
  // undeliverable parcel read from its file, 2026-12-21 #7901) is read again from Shopify by its SKU.
  const complete = Boolean(stored?.length && stored.every((p) => p.gtin));
  const pairs = complete ? stored! : row.platform === "shopify" && !isUndeliverableFile(row) ? await resolveReturnPairs(Array.isArray(raw.lineItems) ? raw.lineItems : []) : await filePairsWithBarcodes(row);
  if (!complete && pairs.length) {
    await prisma.marketplaceReturn.update({ where: { id: row.id }, data: { rawJson: { ...raw, warehousePairs: pairs } } });
  }
  return { ok: true, returnId: row.id, orderName: raw?.order?.name ?? row.externalOrderId, pairs };
}

/** The desk says the pairs of this return are not on the shelves (sold meanwhile, never came back): stop listing it. */
export async function skipReturnIntake(input: { id: string; by: string }) {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row) throw new OpsReturnError("Retour introuvable", 404);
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
  /** False when the shop sends its own mail for this refund (lib/sav/returnMail.ts). Default: Shopify notifies. */
  notifyCustomer?: boolean;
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
    // An exchange the SAV refunds instead (pair not ok): the new size comes off the return first.
    const cancelledExchange = await cancelExchangePart({ fileId: row.id, by: input.by, why: "remboursé à la place de l'échange" });
    if (cancelledExchange) raw.customerExchange = cancelledExchange;
    const resolved = await resolveProcessReturnLineItems({ rawJson: raw, returnId: row.externalReturnId });
    if (!resolved.items.length) throw new OpsReturnError("Lignes du retour introuvables sur Shopify", 502);
    const processResult = await shopifyGraphQL<{
      returnProcess?: { return?: { status?: string | null } | null; userErrors?: Array<{ message?: string | null }> };
    }>(RETURN_PROCESS_MUTATION, {
      input: {
        returnId: row.externalReturnId,
        returnLineItems: resolved.items,
        financialTransfer,
        notifyCustomer: input.notifyCustomer !== false,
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
    await closeTaskOfFile(row.id, `Remboursé ${amount.toFixed(2)} ${currency} ${input.method === "store_credit" ? "en avoir" : "sur le moyen de paiement d'origine"}${input.reason.trim() ? ` — ${input.reason.trim()}` : ""}.`, input.by);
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
    const cancelledExchange = await cancelExchangePart({ fileId: row.id, by: input.by, why: `refusé : ${reason}` });
    const close = await shopifyGraphQL<{
      returnClose?: { return?: { status?: string | null } | null; userErrors?: Array<{ message?: string | null }> };
    }>(RETURN_CLOSE_MUTATION, { id: row.externalReturnId });
    const closeError = userErrorMessage(close.errors) || userErrorMessage(close.data?.returnClose?.userErrors);
    if (closeError) throw new OpsReturnError(`Shopify : ${closeError}`, 502);
    const now = new Date();
    const raw = (row.rawJson as any) || {};
    if (cancelledExchange) raw.customerExchange = cancelledExchange;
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
    await closeTaskOfFile(row.id, `Fermé sans remboursement : ${reason}`, input.by);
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
 * An undelivered parcel's file (no Shopify return behind it) once the order sheet refunded its lines through the
 * order itself (refundCreate, lib/sav/actions.ts): the file is marked refunded and its SAV task closes with the
 * decision. Nothing is sent to Shopify here. False when the file is not an undeliverable one waiting for a decision.
 */
export async function completeUndeliverableReturnFile(input: { id: string; amount: number; currency: string; reason: string; by: string; refundId: string | null }): Promise<boolean> {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || !isUndeliverableFile(row) || row.localStatus !== "inspected") return false;
  const now = new Date();
  const raw = (row.rawJson as any) || {};
  const amount = Math.round(Number(input.amount) * 100) / 100;
  const refund = { method: "original", amount: amount.toFixed(2), currencyCode: input.currency, suggested: amount, correction: null, by: input.by, at: now.toISOString(), via: "order_refund", refundId: input.refundId };
  await prisma.marketplaceReturn.update({
    where: { id: row.id },
    data: {
      localStatus: "completed",
      processStep: "close_done",
      completedAt: now,
      failureMessage: null,
      rawJson: { ...raw, opsRefund: refund },
      auditLogJson: pushAudit(row.auditLogJson, { ...refund, step: "ops_return_refunded", ok: true }),
    },
  });
  await closeTaskOfFile(row.id, `Remboursé ${amount.toFixed(2)} ${input.currency} sur le moyen de paiement d'origine (colis revenu non livré) — ${input.reason}.`, input.by);
  return true;
}

/** The announced return file of an order a labelled pair came back from, when there is exactly one to receive. */
export async function findReturnFileForOrder(channel: string | null | undefined, orderRef: string | null | undefined): Promise<{ id: string; localStatus: string } | null> {
  const platform = platformForChannel(channel);
  const ref = String(orderRef ?? "").trim();
  if (!platform || !ref) return null;
  const bare = ref.replace(/^#/, "");
  const rows = await prisma.marketplaceReturn.findMany({
    where: { platform, externalOrderId: { in: [...new Set([ref, bare, `#${bare}`])] }, localStatus: { in: [...RECEIVABLE, "inspected"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, localStatus: true },
    take: 5,
  });
  const awaiting = rows.filter((r) => RECEIVABLE.includes(r.localStatus));
  if (awaiting.length === 1) return awaiting[0];
  if (awaiting.length === 0 && rows.length === 1) return rows[0];
  return null;
}

/**
 * A labelled pair scanned back at the desk belongs to an announced return file: the file is received and controlled
 * in that same gesture (no second « Contrôler »). The pair already is a warehouse unit, so there is nothing to take
 * in. False when the file was not waiting for a parcel (already controlled, closed).
 */
export async function receiveReturnFileByPairScan(input: { id: string; inspection: ReturnInspection; by: string; labelCode: string | null }): Promise<boolean> {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.id } });
  if (!row || !RECEIVABLE.includes(row.localStatus)) return false;
  const taken = await prisma.marketplaceReturn.updateMany({ where: { id: row.id, localStatus: { in: RECEIVABLE } }, data: { localStatus: "inspecting" } });
  if (taken.count !== 1) return false;
  const raw = (row.rawJson as any) || {};
  const now = new Date();
  const restocked = input.inspection.condition === "ok";
  let orderMatchApply = raw.orderMatchApply ?? null;
  if (row.platform === "shopify" && !isUndeliverableFile(row) && restocked && !orderMatchApply) {
    try {
      orderMatchApply = await applyShopifyReturnToOrderMatches({
        externalOrderId: row.externalOrderId,
        lineItems: Array.isArray(raw.lineItems) ? raw.lineItems : [],
        returnReasonCode: row.returnReasonCode,
        marketplaceReturnId: row.id,
        appliedAt: now,
        countryCode: raw?.order?.countryCode ?? null,
      });
    } catch (error) {
      console.error("[OPS][RETURN] order match apply failed", row.id, error);
    }
  }
  const inspection = { condition: input.inspection.condition, boxOk: input.inspection.boxOk ?? true, note: input.inspection.note, restocked, by: input.by, at: now.toISOString(), viaPairScan: true, pairLabel: input.labelCode };
  try {
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "inspected",
        processStep: "awaiting_refund",
        receivedAt: now,
        failureMessage: null,
        rawJson: {
          ...raw,
          opsInspection: inspection,
          ...(orderMatchApply ? { orderMatchApply } : {}),
          // The pair is already a pair of the warehouse: nothing to take in from this file.
          warehouseIntake: { skipped: true, by: input.by, at: now.toISOString(), reason: "paire étiquetée, déjà une paire de l'entrepôt" },
        },
        auditLogJson: pushAudit(row.auditLogJson, { ...inspection, step: "ops_return_inspected", ok: true, warehousePairs: null }),
      },
    });
  } catch (error) {
    await prisma.marketplaceReturn.update({ where: { id: row.id }, data: { localStatus: row.localStatus, failureMessage: error instanceof Error ? error.message : String(error) } });
    throw error;
  }
  if (restocked) await releaseExchangeAfterCheck(row.id, input.by);
  return true;
}
