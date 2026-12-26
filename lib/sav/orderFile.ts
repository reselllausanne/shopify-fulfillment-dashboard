import { prisma } from "@/app/lib/prisma";
import { refreshSwissPostTrackingUrl } from "@/app/lib/swissPostCustomerTracking";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { addBusinessDays, PUBLIC_RETURN_FULFILL_TO_DELIVERY_BUSINESS_DAYS } from "@/shopify/returns/returnWindow";
import type { AddressFields } from "./actionRules";
import { isServiceLine, lineStage, toOrderSearch, type MatchFacts } from "./orderFacts";
import { autoRefundDue, configFromEnv } from "@/lib/unbuyableRefund/decide";

/** The order predates the automatic refund of unbuyable pairs: no automatic date to show. */
function beforeAutoRefund(orderCreatedAt: string | null | undefined): boolean {
  const since = configFromEnv().ordersSince;
  if (!since) return false;
  const t = Date.parse(String(orderCreatedAt ?? ""));
  return !Number.isFinite(t) || t < since.getTime();
}
import { toReturnFile, type SavReturnFile, isUndeliverableReturnRow, RESENT_WORD } from "./returnFiles";
import { savDecidesAloneNow } from "./actionRules";
import { compactNumber, resentParcel } from "@/lib/outboundTracking/resent";
import { assessOrder, settledBySav, type SavAssessment, type SavLine, type SavOrder } from "./rules";

export { isServiceLine, lineStage, toOrderSearch };

/**
 * The SAV order file: one order as the shop says it right now (payment, cancellation, refunds, parcels:
 * the database copy of an order is not trusted for those), joined with what we know about each line's
 * supply (bought or not, arrived, served from our stock) and its returns. Read-only.
 */

export type OrderFile = {
  order: SavOrder;
  shopifyOrderId: string;
  /** Opens the order in the shop's admin, where money actions are done. */
  adminUrl: string | null;
  /** id: the shop's customer (gid), where store credit goes; null for an order without a customer account. */
  customer: { id: string | null; firstName: string | null; lastName: string | null; email: string | null };
  /** Language the customer shopped in (fr, de, en), for the reply draft. */
  language: "fr" | "de" | "en";
  shippingAddress: string | null;
  /** The same address field by field, to prefill a change. */
  address: AddressFields | null;
  shippingTitle: string | null;
  fulfillmentStatus: string;
  /** Lines that are not an article (parcel protection): part of the total, nothing to ship or return. */
  services: { title: string; amount: number }[];
  refunds: { at: string; amount: number; note: string | null }[];
  /** Shopify return files of this order, newest first: articles, paid price, delivery, state. */
  returns: SavReturnFile[];
  assessment: SavAssessment;
};

const QUERY = /* GraphQL */ `
query SavOrderFile($q: String!) {
  orders(first: 5, query: $q, sortKey: CREATED_AT, reverse: true) {
    nodes {
      id
      name
      createdAt
      email
      customerLocale
      displayFinancialStatus
      displayFulfillmentStatus
      cancelledAt
      totalPriceSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalRefundedShippingSet { shopMoney { amount } }
      shippingLine { title }
      customer { id firstName lastName }
      shippingAddress { name firstName lastName company phone address1 address2 zip city countryCodeV2 }
      refunds { createdAt note totalRefundedSet { shopMoney { amount } } }
      fulfillments {
        createdAt
        deliveredAt
        status
        trackingInfo { number url company }
        fulfillmentLineItems(first: 30) { nodes { quantity lineItem { id } } }
      }
      lineItems(first: 30) {
        nodes {
          id
          title
          variantTitle
          sku
          quantity
          currentQuantity
          unfulfilledQuantity
          customAttributes { key value }
          variant { price }
          discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } }
        }
      }
    }
  }
}`;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numericId = (gid: string) => String(gid).replace(/^gid:\/\/shopify\/\w+\//, "");

function adminUrlFor(orderGid: string): string | null {
  const shop = String(process.env.SHOP_NAME_SHOPIFY ?? "").trim().replace(/\.myshopify\.com$/, "");
  return shop ? `https://admin.shopify.com/store/${shop}/orders/${numericId(orderGid)}` : null;
}

export async function loadOrderFiles(input: string, opts: { now?: Date; customerDeadline?: string | null } = {}): Promise<OrderFile[]> {
  const search = toOrderSearch(input);
  if (!search) return [];
  const { data, errors } = await shopifyGraphQL<{ orders: { nodes: any[] } }>(QUERY, { q: search }, { estimatedQueryCost: 120, maxAttempts: 2 });
  if (errors?.length || !data?.orders) throw new Error("La boutique n'a pas répondu : réessayer dans un instant.");
  const nodes = data.orders.nodes ?? [];
  if (nodes.length === 0) return [];

  const orderIds = nodes.map((n) => numericId(n.id));
  const names = nodes.map((n) => String(n.name));
  const [matches, returns] = await Promise.all([
    prisma.orderMatch.findMany({
      where: { OR: [{ shopifyOrderId: { in: [...orderIds, ...nodes.map((n) => String(n.id))] } }, { shopifyOrderName: { in: names } }] },
      select: { id: true, shopifyOrderName: true, shopifyLineItemId: true, stockxStatus: true, matchType: true, stockxOrderNumber: true, lastMilestoneKey: true, stockxLatestEstimatedDelivery: true, localStockLotId: true },
    }),
    prisma.marketplaceReturn.findMany({
      where: { platform: "shopify", externalOrderId: { in: names } },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        externalReturnId: true,
        externalOrderId: true,
        externalOrderLineId: true,
        productId: true,
        productTitle: true,
        sku: true,
        quantity: true,
        returnAmount: true,
        currency: true,
        localStatus: true,
        createdAt: true,
        returnLabelNumber: true,
        returnReasonCode: true,
        returnReasonLabel: true,
        rawJson: true,
      },
    }),
  ]);
  const matchByLine = new Map<string, MatchFacts>();
  for (const m of matches) matchByLine.set(numericId(String(m.shopifyLineItemId)), m);
  // Supplier-cancelled lines: the "looking for another seller" mail starts the clock of the automatic refund.
  const cancelMails = matches.length
    ? await prisma.stockXStatusEvent.findMany({
        where: { orderMatchId: { in: matches.map((m) => m.id) }, milestoneKey: "CUSTOMER_ORDER_CANCELED", emailedAt: { not: null } },
        select: { orderMatchId: true, emailedAt: true },
      })
    : [];
  const autoRefundByLine = new Map<string, string>();
  for (const e of cancelMails) {
    const m = matches.find((x) => x.id === e.orderMatchId);
    if (m && e.emailedAt) autoRefundByLine.set(numericId(String(m.shopifyLineItemId)), autoRefundDue(e.emailedAt).toISOString());
  }

  // While the SAV decides alone, the sheet and the Gorgias card speak to someone who decides (2026-12-26).
  const settle = savDecidesAloneNow() ? settledBySav : (a: SavAssessment) => a;
  return nodes.map((n) => {
    const currency = n.totalPriceSet?.shopMoney?.currencyCode ?? "CHF";
    // First parcel that carries the line: its date, tracking and (estimated) delivery.
    const parcelByLine = new Map<string, { shippedAt: string; deliveredAt: string | null; number: string | null; url: string | null }>();
    const mine = returns.filter((r) => r.externalOrderId === n.name);
    // Numbers of our parcels that came back undelivered: the customer is given the parcel sent after, not that one.
    const cameBack = new Set(mine.filter(isUndeliverableReturnRow).map((r) => compactNumber(r.returnLabelNumber)));
    for (const f of n.fulfillments ?? []) {
      if (String(f.status ?? "").toUpperCase() === "CANCELLED") continue;
      const infos: any[] = f.trackingInfo ?? [];
      const info = (cameBack.size ? infos.filter((t) => !cameBack.has(compactNumber(t?.number))).pop() : null) ?? infos[0] ?? null;
      const delivered = f.deliveredAt ?? (f.createdAt ? addBusinessDays(new Date(f.createdAt), PUBLIC_RETURN_FULFILL_TO_DELIVERY_BUSINESS_DAYS).toISOString() : null);
      for (const fl of f.fulfillmentLineItems?.nodes ?? []) {
        const id = numericId(String(fl.lineItem?.id ?? ""));
        if (id && !parcelByLine.has(id)) parcelByLine.set(id, { shippedAt: f.createdAt, deliveredAt: delivered, number: info?.number ?? null, url: info?.url ?? null });
      }
    }
    const allLines: any[] = n.lineItems?.nodes ?? [];
    const serviceOf = (li: any) => isServiceLine(String(li.title ?? ""), matchByLine.get(numericId(String(li.id))) ?? null);
    const services = allLines
      .filter((li) => serviceOf(li) && num(li.currentQuantity) > 0)
      .map((li) => ({ title: String(li.title), amount: num(li.discountedUnitPriceAfterAllDiscountsSet?.shopMoney?.amount) * Math.max(1, num(li.currentQuantity)) }));
    const lines: SavLine[] = allLines.filter((li) => !serviceOf(li)).map((li: any) => {
      const id = numericId(String(li.id));
      const match = matchByLine.get(id) ?? null;
      const parcel = parcelByLine.get(id) ?? null;
      const stage = lineStage({ currentQuantity: num(li.currentQuantity), unfulfilledQuantity: num(li.unfulfilledQuantity) }, match);
      return {
        id,
        title: String(li.title ?? "Article"),
        size: li.variantTitle ? String(li.variantTitle) : null,
        quantity: Math.max(1, num(li.currentQuantity) || num(li.quantity)),
        unitPrice: num(li.discountedUnitPriceAfterAllDiscountsSet?.shopMoney?.amount),
        stage,
        // A refunded line keeps the date of its parcel: the return file still needs it for the 14 days.
        shippedAt: stage === "SHIPPED" || stage === "REMOVED" ? (parcel?.shippedAt ?? null) : null,
        deliveredAt: stage === "SHIPPED" || stage === "REMOVED" ? (parcel?.deliveredAt ?? null) : null,
        trackingNumber: parcel?.number ?? null,
        // Older parcels carry the retired Swiss Post link (404): give the customer the current one.
        trackingUrl: refreshSwissPostTrackingUrl(parcel?.url, parcel?.number),
        etaEnd: match?.stockxLatestEstimatedDelivery ? new Date(match.stockxLatestEstimatedDelivery).toISOString() : null,
        returnStatus: null,
        sku: li.sku ? String(li.sku) : null,
        // Orders placed before the automatic refund started (UNBUYABLE_REFUND_ORDERS_SINCE) are refunded by a person.
        autoRefundOn: stage === "SUPPLIER_CANCELLED" && !beforeAutoRefund(n.createdAt) ? (autoRefundByLine.get(id) ?? null) : null,
        noAutoRefund: stage === "SUPPLIER_CANCELLED" && beforeAutoRefund(n.createdAt),
        express: Array.isArray(li.customAttributes) && li.customAttributes.some((a: any) => a?.key === "_delivery" && /express/i.test(String(a?.value ?? ""))),
        standardUnitPrice: li.variant?.price != null && num(li.variant.price) > 0 ? num(li.variant.price) : null,
      };
    });
    // Return files, newest first; each line shows the newest file it is in.
    const returnFiles = mine.map((r) => {
      const file = toReturnFile({ ...r, returnAmount: Number(r.returnAmount.toString()) }, lines, currency);
      if (!file.undeliverable || file.resent || !["pending_receipt", "failed", "inspected"].includes(file.localStatus)) return file;
      // Sent again since: said at once, the file itself is closed by the parcel watch (lib/outboundTracking/resent.ts).
      const again = resentParcel({ returnedNumber: r.returnLabelNumber, returnedAt: (r.rawJson as any)?.parcel?.returnedAt ?? null, fulfillments: n.fulfillments ?? [] });
      return again ? { ...file, resent: again, localStatus: "canceled", status: RESENT_WORD } : file;
    });
    // A cancelled return, or a parcel sent again, no longer holds the line: a real return can be opened.
    for (const l of lines) l.returnStatus = returnFiles.find((r) => r.localStatus !== "canceled" && r.lineIds.includes(l.id))?.status ?? null;
    const shippingTitle = n.shippingLine?.title ? String(n.shippingLine.title) : null;
    const order: SavOrder = {
      name: String(n.name),
      createdAt: String(n.createdAt),
      currency,
      totalPaid: num(n.totalPriceSet?.shopMoney?.amount),
      totalRefunded: num(n.totalRefundedSet?.shopMoney?.amount),
      shippingPaid: num(n.totalShippingPriceSet?.shopMoney?.amount),
      shippingRefunded: num(n.totalRefundedShippingSet?.shopMoney?.amount),
      express: /express/i.test(shippingTitle ?? ""),
      cancelledAt: n.cancelledAt ?? null,
      financialStatus: String(n.displayFinancialStatus ?? ""),
      lines,
      shippingCountry: n.shippingAddress?.countryCodeV2 ? String(n.shippingAddress.countryCodeV2) : null,
    };
    const a = n.shippingAddress;
    return {
      order,
      shopifyOrderId: numericId(n.id),
      adminUrl: adminUrlFor(String(n.id)),
      customer: { id: n.customer?.id ? String(n.customer.id) : null, firstName: n.customer?.firstName ?? null, lastName: n.customer?.lastName ?? null, email: n.email ?? null },
      language: /^de/i.test(String(n.customerLocale ?? "")) ? "de" : /^en/i.test(String(n.customerLocale ?? "")) ? "en" : "fr",
      shippingAddress: a ? [a.name, a.address1, a.address2, [a.zip, a.city].filter(Boolean).join(" "), a.countryCodeV2].filter(Boolean).join(", ") : null,
      address: a
        ? {
            firstName: String(a.firstName ?? ""),
            lastName: String(a.lastName ?? ""),
            company: String(a.company ?? ""),
            address1: String(a.address1 ?? ""),
            address2: String(a.address2 ?? ""),
            zip: String(a.zip ?? ""),
            city: String(a.city ?? ""),
            countryCode: String(a.countryCodeV2 ?? "CH"),
            phone: String(a.phone ?? ""),
          }
        : null,
      shippingTitle,
      fulfillmentStatus: String(n.displayFulfillmentStatus ?? ""),
      services,
      refunds: (n.refunds ?? []).map((r: any) => ({ at: String(r.createdAt), amount: num(r.totalRefundedSet?.shopMoney?.amount), note: r.note ?? null })),
      returns: returnFiles,
      assessment: settle(assessOrder(order, { now: opts.now, customerDeadline: opts.customerDeadline, returns: returnFiles })),
    };
  });
}
