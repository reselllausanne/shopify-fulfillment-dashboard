import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { assertNoErrors, refundInput, resolveReturnReasonDefinitionId, suggestedOutcome } from "@/shopify/returns/customerNativeExchange";
import { sortSizesForExchange } from "@/shopify/returns/exchangeSizeOrder";
import { frankingLicenseForLabelMode, generateShopifyReturnLabel } from "@/shopify/returns/label";
import { ORIGINAL_PAYMENT_REFUND_MAX_CHF } from "@/shopify/returns/refundPreference";
import { exchangeSplit, type ExchangeSplit, type PurchaseCost } from "@/shopify/returns/exchangeOffer";
import { overSelfDecideCap, type ActorRole } from "./actionRules";
import { purchaseCostOf, purchaseCosts } from "./exchangeCost";
import { releasePaidExchangeFulfillmentHolds } from "@/shopify/returns/exchangeReturnShipping";
import { mailLanguageFromEmailDomain, mailLanguageFromLocale } from "@/app/lib/mailer/language";
import { buildExchangeMail, sendExchangeMailWithShopMailer } from "./exchangeMail";
import { exchangeOf, releaseStep, type ExchangeInfo, type ExchangeState } from "./exchangeState";
import { closeReturnTasksForFile } from "./tasks";
import { zurichParts } from "@/lib/alerts/time";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { isEuCountry } from "./returnFees";

/**
 * Size exchanges, done by the SAV alone (rule of 2026-12-20, Théo):
 *
 *   1. « Changer en échange » on a return file: the Shopify return becomes an exchange (same pair back, the new size
 *      out), with the label the customer already has. No label yet (the customer was to buy it): we send a prepaid
 *      one, an exchange never costs the customer the label.
 *   2. Nothing is bought then. The warehouse receives the pair and checks it (ops console or pair scan).
 *   3. Checked « ok »: the exchange is processed in Shopify (releaseExchange): the new size becomes a line of the order,
 *      the StockX buyer takes it (lib/stockxBuyer/shopifyQueue.ts), Shopify mails the customer. A cheaper size: the
 *      difference goes back (card up to 50 CHF, store credit above). A dearer one: Shopify invoices it and the buy
 *      waits until it is paid (sweepExchanges watches the order).
 *   Price difference (2026-12-21, shopify/returns/exchangeOffer.ts): under 20 more is offered (discount on the
 *   exchange line), 20 or more is invoiced after the check, then reminded by itself (3 and 7 days), unless the SAV
 *   offers it, all or part (2026-12-26). « Achat à la main »: the size costs less elsewhere, a person buys it, the
 *   buyer leaves the new line alone and says so on the phone once the pair is checked. The customer gets
 *   one mail when the exchange is recorded, saying which (lib/sav/exchangeMail.ts): the SAV writes nothing.
 *   4. Checked not ok: nothing happens by itself. The SAV validates the exchange anyway, or refunds with a deduction /
 *      refuses from the order file (the exchange part is then taken off the return: cancelExchangePart).
 *
 * The state lives in the return file (MarketplaceReturn.rawJson.customerExchange), read by lib/sav/exchangeState.ts.
 */

export class ExchangeError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * Delivered in the EU: no exchange. The new size would cross customs again (import VAT a second time for the
 * customer) and the Post return label only works from Switzerland and Liechtenstein. The return is refunded and the
 * customer orders the size he wants.
 */
function assertExchangeAllowed(order: { shippingAddress?: { countryCodeV2?: string | null } | null }): void {
  if (isEuCountry(order.shippingAddress?.countryCodeV2)) {
    throw new ExchangeError("Commande livrée dans l'UE : pas d'échange (la nouvelle taille repasserait la douane). Rembourser le retour, le client commande la taille voulue.", 409);
  }
}

type Audit = Record<string, unknown>;
const pushAudit = (existing: unknown, entry: Audit) => [...(Array.isArray(existing) ? existing : []), entry];
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const money = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

const RETURN_QUERY = /* GraphQL */ `
  query SavExchangeReturn($id: ID!) {
    return(id: $id) {
      id
      name
      status
      createdAt
      order {
        id
        name
        email
        totalOutstandingSet { shopMoney { amount currencyCode } }
        shippingAddress { countryCodeV2 }
      }
      returnLineItems(first: 20) {
        nodes {
          id
          quantity
          processableQuantity
          returnReasonNote
          returnReasonDefinition { id handle }
          ... on ReturnLineItem {
            fulfillmentLineItem {
              id
              lineItem {
                id
                title
                sku
                variantTitle
                variant { id }
                product { id }
                discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount currencyCode } }
              }
            }
          }
        }
      }
      exchangeLineItems(first: 20) {
        nodes { id quantity processableQuantity processedQuantity variantId lineItems { id sku } }
      }
      reverseFulfillmentOrders(first: 5) {
        nodes {
          id
          status
          reverseDeliveries(first: 3) {
            nodes {
              id
              deliverable {
                ... on ReverseDeliveryShippingDeliverable {
                  tracking { number url }
                  label { publicFileUrl }
                }
              }
            }
          }
        }
      }
    }
  }
`;

type ShopifyReturnNode = {
  id: string;
  name: string | null;
  status: string;
  createdAt: string | null;
  order: { id: string; name: string; email: string | null; totalOutstandingSet?: { shopMoney?: { amount?: string } } | null; shippingAddress?: { countryCodeV2?: string | null } | null };
  returnLineItems: {
    nodes: Array<{
      id: string;
      quantity: number;
      processableQuantity: number;
      returnReasonNote?: string | null;
      returnReasonDefinition?: { id: string; handle: string } | null;
      fulfillmentLineItem?: {
        id: string;
        lineItem?: {
          id: string;
          title: string | null;
          sku: string | null;
          variantTitle: string | null;
          variant?: { id: string } | null;
          product?: { id: string } | null;
          discountedUnitPriceAfterAllDiscountsSet?: { shopMoney?: { amount?: string; currencyCode?: string } } | null;
        } | null;
      } | null;
    }>;
  };
  exchangeLineItems: { nodes: Array<{ id: string; quantity: number; processableQuantity: number; processedQuantity: number; variantId: string | null; lineItems?: Array<{ id: string; sku: string | null }> | null }> };
  reverseFulfillmentOrders: {
    nodes: Array<{
      id: string;
      status: string;
      reverseDeliveries?: { nodes?: Array<{ id: string; deliverable?: { tracking?: { number?: string | null; url?: string | null } | null; label?: { publicFileUrl?: string | null } | null } | null }> } | null;
    }>;
  };
};

async function readReturn(id: string): Promise<ShopifyReturnNode> {
  const res = await shopifyGraphQL<{ return?: ShopifyReturnNode | null }>(RETURN_QUERY, { id });
  if (res.errors?.length) throw new ExchangeError(`Shopify : ${JSON.stringify(res.errors).slice(0, 200)}`, 502);
  const node = res.data?.return;
  if (!node?.id) throw new ExchangeError("Retour introuvable sur Shopify.", 404);
  return node;
}

const VARIANTS_QUERY = /* GraphQL */ `
  query SavExchangeVariants($id: ID!) {
    product(id: $id) {
      id
      title
      variants(first: 100) {
        nodes { id sku barcode title price availableForSale selectedOptions { name value } }
      }
    }
  }
`;

const VARIANT_QUERY = /* GraphQL */ `
  query SavExchangeVariant($id: ID!) {
    productVariant(id: $id) { id sku title displayName price product { id } }
  }
`;

const MAIL_FACTS_QUERY = /* GraphQL */ `
  query SavExchangeMailFacts($id: ID!) {
    order(id: $id) { id email customerLocale presentmentCurrencyCode customer { firstName } }
  }
`;

type MailFacts = { email: string | null; locale: string | null; currency: string | null; firstName: string | null };

/** Best effort: a missing customer scope or a timeout must not stop the exchange. */
async function readMailFacts(orderId: string): Promise<MailFacts | null> {
  try {
    const res = await shopifyGraphQL<{ order?: { email?: string | null; customerLocale?: string | null; presentmentCurrencyCode?: string | null; customer?: { firstName?: string | null } | null } | null }>(MAIL_FACTS_QUERY, { id: orderId });
    const o = res.data?.order;
    if (!o) return null;
    return { email: o.email ?? null, locale: o.customerLocale ?? null, currency: o.presentmentCurrencyCode ?? null, firstName: o.customer?.firstName ?? null };
  } catch {
    return null;
  }
}

const RETURN_CANCEL = /* GraphQL */ `
  mutation SavExchangeReturnCancel($id: ID!) {
    returnCancel(id: $id) { return { id status } userErrors { field message code } }
  }
`;

const RETURN_CREATE = /* GraphQL */ `
  mutation SavExchangeReturnCreate($returnInput: ReturnInput!) {
    returnCreate(returnInput: $returnInput) {
      return {
        id
        name
        status
        exchangeLineItems(first: 20) { nodes { id quantity variantId } }
        reverseFulfillmentOrders(first: 5) { nodes { id } }
      }
      userErrors { field message code }
    }
  }
`;

const REVERSE_DELIVERY_CREATE = /* GraphQL */ `
  mutation SavExchangeReverseDelivery($rfo: ID!, $labelFileUrl: URL!, $trackingNumber: String, $trackingUrl: URL, $notifyCustomer: Boolean!) {
    reverseDeliveryCreateWithShipping(
      reverseFulfillmentOrderId: $rfo
      labelInput: { fileUrl: $labelFileUrl }
      reverseDeliveryLineItems: []
      trackingInput: { number: $trackingNumber, url: $trackingUrl }
      notifyCustomer: $notifyCustomer
    ) {
      reverseDelivery { id }
      userErrors { field message code }
    }
  }
`;

const RETURN_PROCESS = /* GraphQL */ `
  mutation SavExchangeReturnProcess($input: ReturnProcessInput!) {
    returnProcess(input: $input) { return { id status } userErrors { field message code } }
  }
`;

const RETURN_CLOSE = /* GraphQL */ `
  mutation SavExchangeReturnClose($id: ID!) {
    returnClose(id: $id) { return { id status } userErrors { field message code } }
  }
`;

const REMOVE_FROM_RETURN = /* GraphQL */ `
  mutation SavExchangeRemove($returnId: ID!, $exchangeLineItems: [ExchangeLineItemRemoveFromReturnInput!]) {
    removeFromReturn(returnId: $returnId, exchangeLineItems: $exchangeLineItems) { return { id status } userErrors { field message code } }
  }
`;

const ORDER_INVOICE_SEND = /* GraphQL */ `
  mutation SavExchangeInvoice($id: ID!, $email: EmailInput) {
    orderInvoiceSend(id: $id, email: $email) { order { id } userErrors { field message } }
  }
`;

const ORDER_OUTSTANDING = /* GraphQL */ `
  query SavExchangeOutstanding($id: ID!) {
    order(id: $id) { id totalOutstandingSet { shopMoney { amount } } }
  }
`;

async function mutate<T>(step: string, query: string, variables: Record<string, unknown>, pick: (d: any) => { userErrors?: Array<{ message: string; code?: string | null; field?: string[] | null }> } | undefined): Promise<T> {
  const res = await shopifyGraphQL<any>(query, variables);
  try {
    assertNoErrors(step, res.errors, pick(res.data)?.userErrors);
  } catch (err) {
    throw new ExchangeError(`Shopify (${step}) : ${(err as Error).message}`, 502);
  }
  return res.data as T;
}

/** A return file of the shop that can still change (not refunded, not refused, not a parcel of ours that came back). */
async function loadOpenShopifyFile(fileId: string) {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: fileId } });
  if (!row || row.platform !== "shopify") throw new ExchangeError("Dossier de retour introuvable.", 404);
  const raw = obj(row.rawJson);
  if (raw.kind === "UNDELIVERABLE" || String(row.externalReturnId).startsWith("undeliverable:")) {
    throw new ExchangeError("Colis revenu non livré : pas d'échange possible, réexpédier depuis /scan.");
  }
  return { row, raw };
}

export type ExchangeOption = {
  variantId: string;
  sku: string | null;
  size: string;
  price: number | null;
  delta: number | null;
  /** False: sold out on the site, so nowhere to buy it at our price. Shown, not offered. */
  available: boolean;
  /** What it costs us on StockX, when known: the amount proposed to the customer follows it. */
  cost: PurchaseCost | null;
  /** Far dearer on StockX, or not to be had there: GOAT is looked at once the size is picked. */
  dear: boolean;
};

export type ExchangeOptions = {
  fileId: string;
  orderName: string;
  current: { title: string; size: string | null; paid: number | null; currency: string };
  options: ExchangeOption[];
};

/** The sizes the SAV can offer for the pair of a return file, the likeliest first (too small → bigger first). */
export async function exchangeOptions(fileId: string): Promise<ExchangeOptions> {
  const { row } = await loadOpenShopifyFile(fileId);
  const ret = await readReturn(row.externalReturnId);
  assertExchangeAllowed(ret.order);
  const lines = ret.returnLineItems.nodes.filter((l) => l.fulfillmentLineItem?.lineItem);
  if (lines.length !== 1 || lines[0].quantity !== 1) throw new ExchangeError("Échange possible pour un retour d'une seule paire : sinon, demander à Théo.");
  const li = lines[0].fulfillmentLineItem!.lineItem!;
  if (!li.product?.id) throw new ExchangeError("Produit introuvable sur Shopify (supprimé ?) : pas d'échange possible.");
  const paidRaw = li.discountedUnitPriceAfterAllDiscountsSet?.shopMoney;
  const paid = paidRaw?.amount !== undefined ? money(paidRaw.amount) : null;
  const res = await shopifyGraphQL<{ product?: { variants?: { nodes?: Array<{ id: string; sku: string | null; barcode?: string | null; title: string | null; price: string | null; availableForSale?: boolean; selectedOptions?: Array<{ name: string; value: string }> }> } } | null }>(VARIANTS_QUERY, { id: li.product.id });
  if (res.errors?.length) throw new ExchangeError("Tailles introuvables sur Shopify : réessayer dans un instant.", 502);
  const currentVariant = li.variant?.id ?? null;
  const options = (res.data?.product?.variants?.nodes ?? [])
    .filter((v) => v.id && v.id !== currentVariant)
    .map((v) => {
      const price = v.price === null || v.price === undefined ? null : money(v.price);
      const size = (v.selectedOptions ?? []).map((o) => o.value).filter(Boolean).join(" / ") || v.title || v.sku || v.id;
      return { variantId: v.id, sku: v.sku ?? null, size, price, delta: price !== null && paid !== null ? money(price - paid) : null, available: v.availableForSale !== false, barcode: v.barcode ?? null, optionLabel: size };
    });
  const { costs, dear } = await purchaseCosts({ title: li.title, paid }, options);
  const reason = String(lines[0].returnReasonDefinition?.handle ?? "");
  const sorted = sortSizesForExchange(options, li.variantTitle, reason === "too-small" ? "SIZE_TOO_SMALL" : reason === "too-big" ? "SIZE_TOO_LARGE" : null);
  return {
    fileId,
    orderName: ret.order.name,
    current: { title: li.title ?? "Article", size: li.variantTitle, paid, currency: paidRaw?.currencyCode ?? row.currency ?? "CHF" },
    options: sorted.map(({ optionLabel: _o, barcode: _b, ...rest }) => ({ ...rest, cost: costs.get(rest.variantId) ?? null, dear: dear.has(rest.variantId) })),
  };
}

/**
 * Turns an open return into an exchange towards another size of the same pair. Shopify cannot add a size to an open
 * return, so the return is cancelled and opened again with the exchange, and the label the customer already has is
 * put back on it (same parcel number: the parcel still finds its file at the desk). Nothing is bought here.
 * Already checked ok at the warehouse: released at once.
 */
export async function convertReturnToExchange(input: { fileId: string; variantId: string; by: string; publicBaseUrl?: string | null; customerPays?: number | null; buyByHand?: boolean; role?: ActorRole }): Promise<{ message: string; exchange: ExchangeInfo; released: boolean }> {
  const { row, raw } = await loadOpenShopifyFile(input.fileId);
  if (exchangeOf(raw)) throw new ExchangeError("Ce dossier est déjà un échange.", 409);
  if (!["pending_receipt", "failed", "inspected"].includes(row.localStatus) || raw.opsRefund || raw.storeCredit) {
    throw new ExchangeError("Ce retour n'est plus ouvert (remboursé, refusé ou en cours) : pas d'échange possible.", 409);
  }
  const variantId = String(input.variantId ?? "").trim();
  if (!variantId.startsWith("gid://shopify/ProductVariant/")) throw new ExchangeError("Choisir la nouvelle taille.");

  const old = await readReturn(row.externalReturnId);
  assertExchangeAllowed(old.order);
  if (String(old.status).toUpperCase() !== "OPEN") throw new ExchangeError(`Retour ${old.name ?? ""} pas ouvert sur Shopify (${old.status}) : le remettre à plat d'abord.`, 409);
  const lines = old.returnLineItems.nodes.filter((l) => l.fulfillmentLineItem?.id);
  if (lines.length !== 1 || lines[0].quantity !== 1) throw new ExchangeError("Échange possible pour un retour d'une seule paire : sinon, demander à Théo.");
  const line = lines[0];
  const li = line.fulfillmentLineItem!.lineItem!;

  const variantRes = await shopifyGraphQL<{ productVariant?: { id: string; sku: string | null; title: string | null; displayName: string | null; price: string | null; product?: { id: string } | null } | null }>(VARIANT_QUERY, { id: variantId });
  const variant = variantRes.data?.productVariant;
  if (!variant?.id) throw new ExchangeError("Taille introuvable sur Shopify.", 404);
  if (li.product?.id && variant.product?.id !== li.product.id) throw new ExchangeError("La nouvelle taille doit être du même modèle.");
  if (variant.id === li.variant?.id) throw new ExchangeError("C'est la taille déjà commandée.");
  const paid = li.discountedUnitPriceAfterAllDiscountsSet?.shopMoney?.amount;
  const price = variant.price === null || variant.price === undefined ? null : money(variant.price);
  const delta = price !== null && paid !== undefined ? money(price - money(paid)) : null;
  const split = exchangeSplit(delta, input.customerPays);
  const shopCurrency = li.discountedUnitPriceAfterAllDiscountsSet?.shopMoney?.currencyCode ?? row.currency ?? "CHF";
  const tooMuch = overSelfDecideCap({ role: input.role ?? "admin", amount: split.offered, totalRefunded: null, currency: shopCurrency });
  if (tooMuch) throw new ExchangeError(tooMuch, 403);
  const facts = await readMailFacts(old.order.id);
  // The offered part: a discount on the new line, so Shopify asks nothing. In the order's own currency when it is the
  // shop's (an amount); another currency (EU checkout): the same share as a percentage of the new size's price.
  const sameCurrency = !facts?.currency || facts.currency === shopCurrency;
  const appliedDiscount =
    split.offered > 0 && price
      ? {
          description: "Différence offerte (échange de taille)",
          value: sameCurrency ? { amount: { amount: split.offered.toFixed(2), currencyCode: shopCurrency } } : { percentage: Math.round((split.offered / price) * 1_000_000) / 10_000 },
        }
      : null;

  // The label of the old return is put back on the new one only when it was prepaid (our shipping licence). The Post
  // return label of a card refund is paid by the customer at the counter: an exchange gets a prepaid one instead.
  const oldPrepaid = obj(raw.form).labelMode === "standard_license";
  const oldDelivery = oldPrepaid ? old.reverseFulfillmentOrders.nodes.flatMap((rfo) => rfo.reverseDeliveries?.nodes ?? []).find((d) => d.deliverable?.label?.publicFileUrl) ?? null : null;
  const labelUrl = oldPrepaid ? oldDelivery?.deliverable?.label?.publicFileUrl ?? raw.reverseDelivery?.labelPublicFileUrl ?? raw.generatedLabel?.url ?? null : null;
  const tracking = oldPrepaid ? oldDelivery?.deliverable?.tracking?.number ?? row.returnLabelNumber ?? null : null;
  const trackingUrl = oldPrepaid ? oldDelivery?.deliverable?.tracking?.url ?? raw.reverseDelivery?.trackingUrl ?? null : null;

  // Where the new size is best bought and for how much: kept on the file, for the alert and the weekly list.
  const purchase = split.offered > 0 || input.buyByHand ? await purchaseCostOf(variant.id, paid === undefined ? null : money(paid)) : null;
  const reasonId = line.returnReasonDefinition?.id ?? (await resolveReturnReasonDefinitionId("OTHER"));
  const at = new Date();

  await mutate("returnCancel", RETURN_CANCEL, { id: old.id }, (d) => d?.returnCancel);
  let created: { id: string; name: string; status: string; exchangeLineItems: { nodes: Array<{ id: string }> }; reverseFulfillmentOrders: { nodes: Array<{ id: string }> } };
  try {
    const data = await mutate<any>(
      "returnCreate",
      RETURN_CREATE,
      {
        returnInput: {
          orderId: old.order.id,
          requestedAt: old.createdAt ?? at.toISOString(),
          returnLineItems: [{ fulfillmentLineItemId: line.fulfillmentLineItem!.id, quantity: 1, returnReasonDefinitionId: reasonId, returnReasonNote: `Échange vers ${variant.title ?? variant.sku ?? "autre taille"}`.slice(0, 255) }],
          exchangeLineItems: [{ variantId: variant.id, quantity: 1, ...(appliedDiscount ? { appliedDiscount } : {}) }],
        },
      },
      (d) => d?.returnCreate
    );
    created = data.returnCreate.return;
    if (!created?.id) throw new ExchangeError("Shopify n'a pas créé l'échange.", 502);
  } catch (err) {
    // The old return is cancelled and the new one did not open: said loudly on the file, the SAV reopens it in Shopify.
    const message = `Échange pas créé, l'ancien retour ${old.name ?? ""} est annulé sur Shopify : le rouvrir dans Shopify ou demander à Théo. (${(err as Error).message})`;
    await prisma.marketplaceReturn.update({ where: { id: row.id }, data: { failureMessage: message.slice(0, 500), auditLogJson: pushAudit(row.auditLogJson, { at: at.toISOString(), step: "exchange_convert_failed", ok: false, by: input.by, error: message }) } });
    throw new ExchangeError(message, 502);
  }

  const rfo = created.reverseFulfillmentOrders.nodes[0]?.id ?? null;
  let label = { url: labelUrl as string | null, tracking: tracking as string | null, trackingUrl: trackingUrl as string | null, key: null as string | null, storage: null as string | null, sentNow: false };
  let labelError: string | null = null;
  try {
    if (!rfo) throw new Error("pas de retour à expédier sur Shopify");
    if (!label.url) {
      const base = String(input.publicBaseUrl || process.env.RETURNS_PUBLIC_BASE_URL || "").trim();
      const made = await generateShopifyReturnLabel({ reference: created.name || old.order.name, publicBaseUrl: base, frankingLicenseOverride: frankingLicenseForLabelMode("standard_license") });
      label = { url: made.labelPublicUrl, tracking: made.trackingNumber, trackingUrl: made.trackingUrl, key: made.labelKey, storage: made.labelStorageUrl, sentNow: true };
    }
    await mutate("reverseDeliveryCreateWithShipping", REVERSE_DELIVERY_CREATE, { rfo, labelFileUrl: label.url, trackingNumber: label.tracking, trackingUrl: label.trackingUrl, notifyCustomer: label.sentNow }, (d) => d?.reverseDeliveryCreateWithShipping);
  } catch (err) {
    labelError = (err as Error).message;
  }

  const exchange = {
    intent: "exchange" as const,
    state: "waiting_return" as ExchangeState,
    openedBy: "staff" as const,
    lines: [{ fulfillmentLineItemId: line.fulfillmentLineItem!.id, replacementVariantId: variant.id, replacementSku: variant.sku, replacementTitle: variant.displayName ?? variant.title, unitPriceDelta: delta, offered: split.offered, ...(purchase ? { purchase } : {}) }],
    priceDifferenceDue: split.due,
    priceOffered: split.offered,
    priceCreditDue: split.credit,
    paymentRequired: split.due > 0,
    ...(input.customerPays != null && split.offered > 0 ? { offerChosen: true } : {}),
    ...(input.buyByHand ? { buyByHand: true } : {}),
    ...(purchase && paid !== undefined ? { realExtra: money(purchase.chf - money(paid)) } : {}),
    convertedFrom: { returnId: old.id, name: old.name },
    by: input.by,
    at: at.toISOString(),
  };
  await prisma.marketplaceReturn.update({
    where: { id: row.id },
    data: {
      externalReturnId: created.id,
      returnReasonCode: "EXCHANGE",
      returnReasonLabel: "Échange de taille",
      miraklStatus: created.status,
      ...(label.tracking ? { returnLabelNumber: label.tracking } : {}),
      ...(label.key ? { labelKey: label.key, labelStorageUrl: label.storage } : {}),
      failureMessage: labelError ? `Échange créé mais étiquette pas rattachée sur Shopify : ${labelError}`.slice(0, 500) : null,
      rawJson: {
        ...raw,
        customerExchange: exchange,
        return: { id: created.id, name: created.name, status: created.status, createdAt: old.createdAt ?? raw.return?.createdAt ?? null },
        reverseFulfillmentOrderId: rfo,
        reverseDelivery: { ...(obj(raw.reverseDelivery)), labelPublicFileUrl: label.url, trackingNumber: label.tracking, trackingUrl: label.trackingUrl },
        form: { ...obj(raw.form), labelMode: "standard_license" },
      } as Prisma.InputJsonValue,
      auditLogJson: pushAudit(row.auditLogJson, { at: at.toISOString(), step: "exchange_converted", ok: true, by: input.by, from: old.id, to: created.id, variant: variant.id, delta, offered: split.offered, labelReused: !label.sentNow, labelError }),
    },
  });

  const size = variant.displayName ?? variant.title ?? "la nouvelle taille";
  let released = false;
  if (row.localStatus === "inspected" && obj(raw.opsInspection).condition === "ok") {
    try {
      await releaseExchange({ fileId: row.id, by: input.by });
      released = true;
    } catch (err) {
      console.error("[sav-exchange] release after convert", row.id, (err as Error).message);
    }
  }
  // The customer is told once, by us (Shopify's own mails come at the release). Not when released at once:
  // Shopify's processing mail (and its invoice, if any) is then the news.
  let mailWords = "";
  if (!released) {
    const mail = await mailCustomer({ row, facts, orderName: old.order.name, orderEmail: old.order.email, product: li.title ?? "Article", oldSize: li.variantTitle, newSize: variant.title ?? variant.sku ?? "nouvelle taille", split, currency: facts?.currency ?? shopCurrency, newLabelSent: label.sentNow, by: input.by });
    mailWords = mail.sent ? " Le client est prévenu par mail." : ` Mail au client pas parti (${mail.reason ?? "?"}) : le prévenir.`;
  }
  const after = exchangeOf((await prisma.marketplaceReturn.findUnique({ where: { id: row.id }, select: { rawJson: true } }))?.rawJson) ?? exchangeOf({ customerExchange: exchange })!;
  const money_ = [
    split.due > 0 ? ` Le client paiera ${split.due.toFixed(2)} de plus après le contrôle.` : "",
    split.offered > 0 ? ` Différence de ${split.offered.toFixed(2)} offerte.` : "",
    split.credit > 0 ? ` ${split.credit.toFixed(2)} lui seront rendus après le contrôle.` : "",
  ].join("");
  const message = released
    ? `Échange vers ${size} validé : la paire était déjà contrôlée ok, la nouvelle taille ${input.buyByHand ? "est à acheter à la main" : "part à l'achat"}.${money_}`
    : `Échange vers ${size} enregistré. ${label.sentNow ? "Étiquette prépayée envoyée au client." : "Même étiquette pour le client."} La nouvelle taille sera ${input.buyByHand ? "à acheter à la main" : "achetée"} dès que la paire revenue est contrôlée ok.${money_}${mailWords}${labelError ? ` Attention : étiquette pas rattachée sur Shopify (${labelError}).` : ""}`;
  return { message, exchange: after, released };
}

async function mailCustomer(input: {
  row: { id: string; auditLogJson: unknown };
  facts: MailFacts | null;
  orderName: string;
  orderEmail: string | null;
  product: string;
  oldSize: string | null;
  newSize: string;
  split: ExchangeSplit;
  currency: string;
  newLabelSent: boolean;
  by: string;
}): Promise<{ sent: boolean; reason?: string }> {
  const to = String(input.facts?.email ?? input.orderEmail ?? "").trim();
  let result: { sent: boolean; reason?: string };
  if (!to) result = { sent: false, reason: "pas d'adresse mail sur la commande" };
  else {
    const lang = mailLanguageFromLocale(input.facts?.locale) ?? mailLanguageFromEmailDomain(to);
    const mail = buildExchangeMail({ orderName: input.orderName, firstName: input.facts?.firstName ?? null, product: input.product, oldSize: input.oldSize, newSize: input.newSize, split: input.split, currency: input.currency, newLabelSent: input.newLabelSent }, lang);
    result = await sendExchangeMailWithShopMailer(to, mail);
  }
  try {
    const fresh = await prisma.marketplaceReturn.findUnique({ where: { id: input.row.id }, select: { auditLogJson: true } });
    await prisma.marketplaceReturn.update({ where: { id: input.row.id }, data: { auditLogJson: pushAudit(fresh?.auditLogJson ?? input.row.auditLogJson, { at: new Date().toISOString(), step: "exchange_customer_mail", ok: result.sent, by: input.by, reason: result.reason ?? null }) } });
  } catch {
    /* the journal line is a nicety */
  }
  return result;
}

/**
 * Processes an exchange once its pair is checked ok (or when the SAV validates it anyway: force): the new size becomes
 * a line of the order and the difference is settled. Never twice: the file is claimed while it runs.
 */
export async function releaseExchange(input: { fileId: string; by: string; force?: boolean }): Promise<{ state: ExchangeState; message: string }> {
  const { row, raw } = await loadOpenShopifyFile(input.fileId);
  const ex = exchangeOf(raw);
  if (!ex) throw new ExchangeError("Ce dossier n'est pas un échange.");
  if (ex.state !== "waiting_return") return { state: ex.state, message: "Échange déjà traité." };
  const condition = obj(raw.opsInspection).condition ? String(raw.opsInspection.condition) : null;
  const step = releaseStep({ localStatus: row.localStatus, inspectionCondition: condition, exchange: ex });
  if (input.force ? row.localStatus !== "inspected" : step !== "release") {
    throw new ExchangeError(row.localStatus === "inspected" ? "La paire n'est pas en bon état au contrôle : à la SAV de décider." : "La paire n'est pas encore reçue et contrôlée à l'entrepôt.", 409);
  }

  const claimed = await prisma.marketplaceReturn.updateMany({ where: { id: row.id, localStatus: "inspected" }, data: { localStatus: "refunding" } });
  if (claimed.count !== 1) throw new ExchangeError("Ce retour a changé d'état entre-temps. Recharger la page.", 409);
  const at = new Date();
  try {
    const ret = await readReturn(row.externalReturnId);
    const returnLineItems = ret.returnLineItems.nodes.filter((l) => l.processableQuantity > 0).map((l) => ({ id: l.id, quantity: l.processableQuantity }));
    const exchangeLineItems = ret.exchangeLineItems.nodes.filter((l) => l.processableQuantity > 0).map((l) => ({ id: l.id, quantity: l.processableQuantity }));
    if (!exchangeLineItems.length) throw new ExchangeError("Plus de nouvelle taille sur ce retour Shopify : demander à Théo.", 409);

    let outcome = await suggestedOutcome({ returnId: ret.id, returnLineItems, exchangeLineItems, allocation: "ORIGINAL_PAYMENT_METHODS" });
    let transfer: Record<string, unknown> | null = null;
    let settled: { kind: "refund" | "invoice" | "none"; amount: number; method?: string } = { kind: "none", amount: 0 };
    if (outcome?.__typename === "RefundReturnOutcome") {
      const amount = money(outcome.amount.presentmentMoney?.amount ?? outcome.amount.shopMoney.amount);
      if (amount > 0) {
        // Up to 50 CHF back on the card, above as store credit (shopify/returns/refundPreference.ts).
        if (amount > ORIGINAL_PAYMENT_REFUND_MAX_CHF) {
          outcome = await suggestedOutcome({ returnId: ret.id, returnLineItems, exchangeLineItems, allocation: "STORE_CREDIT" });
          if (outcome?.__typename !== "RefundReturnOutcome") throw new ExchangeError("Shopify ne propose pas l'avoir pour la différence.", 502);
          settled = { kind: "refund", amount, method: "store_credit" };
        } else {
          settled = { kind: "refund", amount, method: "original" };
        }
        transfer = refundInput(outcome);
      }
    } else if (outcome?.__typename === "InvoiceReturnOutcome") {
      settled = { kind: "invoice", amount: money(outcome.amount.presentmentMoney?.amount ?? outcome.amount.shopMoney.amount) };
    }

    const processed = await mutate<any>(
      "returnProcess",
      RETURN_PROCESS,
      { input: { returnId: ret.id, returnLineItems, exchangeLineItems, notifyCustomer: true, note: `Échange validé après contrôle à l'entrepôt${input.force ? " (validé par la SAV malgré l'état)" : ""}`, ...(transfer ? { financialTransfer: transfer } : {}) } },
      (d) => d?.returnProcess
    );
    if (String(processed?.returnProcess?.return?.status ?? "").toUpperCase() !== "CLOSED") {
      const close = await shopifyGraphQL<any>(RETURN_CLOSE, { id: ret.id });
      if (close.errors?.length || close.data?.returnClose?.userErrors?.length) console.warn("[sav-exchange] returnClose soft-fail", row.id);
    }

    const after = await readReturn(ret.id);
    const newLineItemIds = after.exchangeLineItems.nodes.flatMap((l) => (l.lineItems ?? []).map((x) => x.id));
    const outstanding = money(after.order.totalOutstandingSet?.shopMoney?.amount ?? 0);
    // An offered difference given as a percentage (other currency) can leave a few cents: never invoiced.
    const offered = money(obj(raw.customerExchange).priceOffered ?? 0);
    let state: ExchangeState = "released";
    if (outstanding > (offered > 0 ? 0.5 : 0.004)) {
      state = "awaiting_payment";
      const inv = await shopifyGraphQL<any>(ORDER_INVOICE_SEND, {
        id: after.order.id,
        email: after.order.email ? { to: after.order.email, customMessage: "Votre article est bien revenu : votre échange est validé. Réglez la différence et nous commandons aussitôt votre nouvel article." } : null,
      });
      if (inv.errors?.length || inv.data?.orderInvoiceSend?.userErrors?.length) console.warn("[sav-exchange] invoice send soft-fail", row.id, JSON.stringify(inv.errors ?? inv.data?.orderInvoiceSend?.userErrors).slice(0, 200));
    }

    // Nothing to pay: the new article must be free to buy and ship. If Shopify does not answer, the sweep does it.
    const holdClearedAt = state === "released" ? await clearHold(after.order.id, row.id) : null;

    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        localStatus: "completed",
        processStep: "close_done",
        completedAt: at,
        failureMessage: null,
        miraklStatus: "CLOSED",
        rawJson: {
          ...raw,
          customerExchange: {
            ...obj(raw.customerExchange),
            state,
            releasedAt: state === "released" ? at.toISOString() : null,
            processedAt: at.toISOString(),
            processedBy: input.by,
            newLineItemIds,
            holdClearedAt,
            settled,
            outstanding,
            ...(input.force ? { forcedBy: input.by } : {}),
          },
        } as Prisma.InputJsonValue,
        auditLogJson: pushAudit(row.auditLogJson, { at: at.toISOString(), step: "exchange_released", ok: true, by: input.by, force: Boolean(input.force), state, settled, newLineItemIds }),
      },
    });
    const size = ex.lines.map((l) => l.replacementTitle ?? l.replacementSku).join(", ");
    const words =
      state === "released"
        ? `Échange validé : ${size} ${ex.buyByHand ? "à acheter à la main" : "lancé à l'achat"}.${settled.kind === "refund" ? ` ${settled.amount.toFixed(2)} rendus ${settled.method === "store_credit" ? "en avoir" : "sur la carte"}.` : ""}`
        : `Échange validé, différence de ${outstanding.toFixed(2)} facturée au client : ${size} sera ${ex.buyByHand ? "à acheter à la main" : "acheté"} dès le paiement.`;
    try {
      await closeReturnTasksForFile(row.id, words, input.by);
    } catch (err) {
      console.warn("[sav-exchange] task close soft-fail", row.id, (err as Error).message);
    }
    return { state, message: words };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: { localStatus: "inspected", failureMessage: `Échange pas validé : ${message}`.slice(0, 500), auditLogJson: pushAudit(row.auditLogJson, { at: at.toISOString(), step: "exchange_release_failed", ok: false, by: input.by, error: message }) },
    });
    throw err instanceof ExchangeError ? err : new ExchangeError(`Échange pas validé : ${message}`, 502);
  }
}

/**
 * Before a refund or a refusal of an exchange not processed yet (the pair came back not ok and the SAV decided):
 * the new size is taken off the Shopify return, so it can be refunded or closed like a plain return.
 * No-op on a plain return.
 */
export async function cancelExchangePart(input: { fileId: string; by: string; why: string }): Promise<Record<string, unknown> | null> {
  const row = await prisma.marketplaceReturn.findUnique({ where: { id: input.fileId } });
  if (!row || row.platform !== "shopify") return null;
  const raw = obj(row.rawJson);
  const ex = exchangeOf(raw);
  if (!ex || ex.state !== "waiting_return") return null;
  const ret = await readReturn(row.externalReturnId);
  const items = ret.exchangeLineItems.nodes.filter((l) => l.processableQuantity > 0).map((l) => ({ exchangeLineItemId: l.id, quantity: l.processableQuantity }));
  if (items.length) await mutate("removeFromReturn", REMOVE_FROM_RETURN, { returnId: ret.id, exchangeLineItems: items }, (d) => d?.removeFromReturn);
  const at = new Date().toISOString();
  const customerExchange = { ...obj(raw.customerExchange), state: "cancelled", cancelledAt: at, cancelledBy: input.by, cancelledWhy: input.why };
  await prisma.marketplaceReturn.update({
    where: { id: row.id },
    data: {
      rawJson: { ...raw, customerExchange } as Prisma.InputJsonValue,
      auditLogJson: pushAudit(row.auditLogJson, { at, step: "exchange_cancelled", ok: true, by: input.by, why: input.why }),
    },
  });
  // The caller writes the file again from what it read before: it must carry this state, not the old one.
  return customerExchange;
}

/** Exchange files still moving: not released, not cancelled. */
async function movingExchanges() {
  const rows = await prisma.marketplaceReturn.findMany({
    where: { platform: "shopify", rawJson: { path: ["customerExchange", "intent"], equals: "exchange" } },
    select: { id: true, externalOrderId: true, localStatus: true, rawJson: true },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  return rows.filter((r) => {
    const ex = exchangeOf(r.rawJson);
    return ex && (ex.state === "waiting_return" || ex.state === "awaiting_payment");
  });
}

/** When the hold on the new article was lifted (or there was none), null when Shopify could not be asked. */
async function clearHold(orderId: string, fileId: string): Promise<string | null> {
  try {
    const ids = await releasePaidExchangeFulfillmentHolds(orderId);
    if (ids.length) console.info("[sav-exchange] hold lifted", fileId, ids.length);
    return new Date().toISOString();
  } catch (err) {
    console.warn("[sav-exchange] hold not lifted", fileId, (err as Error).message);
    return null;
  }
}

const HANDED_OVER_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
type HandedOver = { id: string; externalOrderId: string; rawJson: unknown };

/** Exchanges given to the buyer in the last two months. */
const handedOver = (now: Date): Promise<HandedOver[]> =>
  prisma.marketplaceReturn.findMany({
    where: { platform: "shopify", rawJson: { path: ["customerExchange", "state"], equals: "released" }, createdAt: { gte: new Date(now.getTime() - HANDED_OVER_WINDOW_MS) } },
    select: { id: true, externalOrderId: true, rawJson: true },
    take: 200,
  });

/** A new article still not bought this long after the hand-over: something is stuck. */
const NOT_BOUGHT_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * One phone alert per exchange whose new article is still to buy a day after the hand-over, in the daytime. #8058 sat
 * there without a word, because the buyer did not even see the article. An article from our own stock is not « to buy ».
 */
async function alertNotBought(rows: HandedOver[], now: Date): Promise<string[]> {
  const hour = zurichParts(now).hour;
  if (hour < 9 || hour >= 19) return [];
  const late = rows.filter((r) => {
    const at = Date.parse(String(exchangeOf(r.rawJson)?.releasedAt ?? ""));
    return Number.isFinite(at) && now.getTime() - at >= NOT_BOUGHT_AFTER_MS;
  });
  const ids = late.flatMap((r) => exchangeOf(r.rawJson)!.newLineItemIds);
  if (!ids.length) return [];
  const open = await prisma.orderBookUnit.findMany({ where: { channel: "SHOPIFY", lineRef: { in: ids }, state: "ORDERED", closedAt: null }, select: { lineRef: true } });
  const toBuy = new Set(open.map((u) => u.lineRef));
  const said: string[] = [];
  for (const row of late) {
    const ex = exchangeOf(row.rawJson)!;
    if (!ex.newLineItemIds.some((id) => toBuy.has(id))) continue;
    await notifyNtfy({
      title: `Échange ${row.externalOrderId} : pas encore acheté`,
      message: `${ex.lines.map((l) => l.replacementTitle ?? l.replacementSku ?? "nouvel article").join(", ")}. ${ex.buyByHand ? "À acheter à la main." : "L'acheteur ne l'a pas pris depuis plus de 24 h."}`,
      priority: "default",
      tags: ["arrows_counterclockwise"],
      dedupeKey: `exchange-not-bought:${row.id}`,
      dedupeTtlMs: 30 * 24 * 60 * 60 * 1000,
    });
    said.push(row.externalOrderId);
  }
  return said;
}

/**
 * Exchanges handed to the buyer whose new article may still be on hold at Shopify: those released before this was done,
 * and those Shopify did not answer for. `releasedAt` moves to now: the buyer reads the lines of the order again.
 */
async function liftForgottenHolds(rows: HandedOver[]): Promise<string[]> {
  const lifted: string[] = [];
  for (const row of rows) {
    const raw = obj(row.rawJson);
    const ex = obj(raw.customerExchange);
    const orderId = String(raw.order?.id ?? "");
    // No release date: an old exchange processed at once, the buyer does not follow it either.
    if (!ex.releasedAt || ex.holdClearedAt || !orderId.startsWith("gid://shopify/Order/")) continue;
    const res = await shopifyGraphQL<{ order?: { totalOutstandingSet?: { shopMoney?: { amount?: string } } } | null }>(ORDER_OUTSTANDING, { id: orderId });
    if (res.errors?.length || !res.data?.order || money(res.data.order.totalOutstandingSet?.shopMoney?.amount ?? 0) > 0.5) continue;
    const at = await clearHold(orderId, row.id);
    if (!at) continue;
    const fresh = await prisma.marketplaceReturn.findUnique({ where: { id: row.id }, select: { rawJson: true, auditLogJson: true } });
    const freshRaw = obj(fresh?.rawJson);
    if (exchangeOf(freshRaw)?.state !== "released") continue;
    await prisma.marketplaceReturn.update({
      where: { id: row.id },
      data: {
        rawJson: { ...freshRaw, customerExchange: { ...obj(freshRaw.customerExchange), holdClearedAt: at, releasedAt: at } } as Prisma.InputJsonValue,
        auditLogJson: pushAudit(fresh?.auditLogJson, { at, step: "exchange_hold_lifted", ok: true }),
      },
    });
    lifted.push(row.externalOrderId);
  }
  return lifted;
}

/** The difference of a processed exchange is paid: the new size goes to the buyer. */
async function checkPayment(row: { id: string; rawJson: unknown }): Promise<boolean> {
  const raw = obj(row.rawJson);
  const orderId = String(raw.order?.id ?? "");
  if (!orderId.startsWith("gid://shopify/Order/")) return false;
  const res = await shopifyGraphQL<{ order?: { totalOutstandingSet?: { shopMoney?: { amount?: string } } } | null }>(ORDER_OUTSTANDING, { id: orderId });
  if (res.errors?.length || !res.data?.order) return false;
  if (money(res.data.order.totalOutstandingSet?.shopMoney?.amount ?? 0) > 0.004) return false;
  // Before the hand-over: the buyer keeps what it reads of an order, it must not read the article while it is held.
  const holdClearedAt = await clearHold(orderId, row.id);
  if (!holdClearedAt) return false;
  const at = new Date().toISOString();
  const fresh = await prisma.marketplaceReturn.findUnique({ where: { id: row.id }, select: { rawJson: true, auditLogJson: true } });
  const freshRaw = obj(fresh?.rawJson);
  if (exchangeOf(freshRaw)?.state !== "awaiting_payment") return false;
  await prisma.marketplaceReturn.update({
    where: { id: row.id },
    data: {
      rawJson: { ...freshRaw, customerExchange: { ...obj(freshRaw.customerExchange), state: "released", releasedAt: at, paidAt: at, holdClearedAt } } as Prisma.InputJsonValue,
      auditLogJson: pushAudit(fresh?.auditLogJson, { at, step: "exchange_paid", ok: true }),
    },
  });
  return true;
}

/** Unpaid difference: the invoice goes again 3 and 7 days after the release, in the daytime in Zurich. Then no more. */
export const PAYMENT_REMINDER_DAYS = [3, 7];
const DAY_MS = 24 * 60 * 60 * 1000;

const REMINDER_WORDS: Record<"fr" | "de" | "en", string> = {
  fr: "Rappel : votre article est bien revenu et votre échange est validé. Il reste la différence à régler : dès le paiement, nous commandons votre nouvel article. Vous préférez un crédit boutique ou un remboursement ? Répondez simplement à ce mail.",
  de: "Erinnerung: Ihr Artikel ist bei uns eingetroffen und Ihr Umtausch ist bestätigt. Es fehlt nur noch die Differenz: Sobald sie bezahlt ist, bestellen wir Ihren neuen Artikel. Lieber einen Shop-Gutschein oder eine Rückerstattung? Antworten Sie einfach auf diese E-Mail.",
  en: "Reminder: your item is back and your exchange is confirmed. Only the difference is left to pay: as soon as it is paid, we order your new item. Would you rather have store credit or a refund? Just reply to this email.",
};

/** Sends the invoice again when a reminder is due. True when one went out. */
async function remindPayment(row: { id: string; rawJson: unknown }, now: Date): Promise<boolean> {
  const raw = obj(row.rawJson);
  const ex = obj(raw.customerExchange);
  const since = Date.parse(String(ex.processedAt ?? ""));
  if (!Number.isFinite(since)) return false;
  const done = Array.isArray(ex.reminders) ? ex.reminders.length : 0;
  if (done >= PAYMENT_REMINDER_DAYS.length) return false;
  if (now.getTime() - since < PAYMENT_REMINDER_DAYS[done] * DAY_MS) return false;
  const hour = zurichParts(now).hour;
  if (hour < 9 || hour >= 19) return false;
  const orderId = String(raw.order?.id ?? "");
  if (!orderId.startsWith("gid://shopify/Order/")) return false;
  const facts = await readMailFacts(orderId);
  const lang = mailLanguageFromLocale(facts?.locale) ?? (facts?.email ? mailLanguageFromEmailDomain(facts.email) : "fr");
  const inv = await shopifyGraphQL<any>(ORDER_INVOICE_SEND, { id: orderId, email: facts?.email ? { to: facts.email, customMessage: REMINDER_WORDS[lang] } : null });
  const ok = !inv.errors?.length && !inv.data?.orderInvoiceSend?.userErrors?.length;
  const at = now.toISOString();
  const fresh = await prisma.marketplaceReturn.findUnique({ where: { id: row.id }, select: { rawJson: true, auditLogJson: true } });
  const freshRaw = obj(fresh?.rawJson);
  const freshEx = obj(freshRaw.customerExchange);
  // A failed send counts too: never a reminder every 15 minutes.
  await prisma.marketplaceReturn.update({
    where: { id: row.id },
    data: {
      rawJson: { ...freshRaw, customerExchange: { ...freshEx, reminders: [...(Array.isArray(freshEx.reminders) ? freshEx.reminders : []), { at, ok }] } } as Prisma.InputJsonValue,
      auditLogJson: pushAudit(fresh?.auditLogJson, { at, step: "exchange_payment_reminder", ok }),
    },
  });
  return ok;
}

/**
 * The background pass (scripts/workers/opsBackgroundWorker.ts, every 15 minutes): releases the exchanges checked ok
 * whose release did not go through at the check, hands over the ones whose difference got paid, and lifts the holds
 * Shopify left on articles already handed over.
 */
export async function sweepExchanges(by = "auto", now: Date = new Date()): Promise<{ released: string[]; paid: string[]; reminded: string[]; lifted: string[]; errors: Array<{ id: string; error: string }> }> {
  const out = { released: [] as string[], paid: [] as string[], reminded: [] as string[], lifted: [] as string[], errors: [] as Array<{ id: string; error: string }> };
  try {
    const rows = await handedOver(now);
    out.lifted = await liftForgottenHolds(rows);
    // Just lifted: the buyer has not had its chance yet.
    await alertNotBought(rows.filter((r) => !out.lifted.includes(r.externalOrderId)), now);
  } catch (err) {
    out.errors.push({ id: "handed-over", error: (err as Error).message });
  }
  for (const row of await movingExchanges()) {
    const ex = exchangeOf(row.rawJson)!;
    try {
      if (ex.state === "awaiting_payment") {
        if (await checkPayment(row)) out.paid.push(row.externalOrderId);
        else if (await remindPayment(row, now)) out.reminded.push(row.externalOrderId);
        continue;
      }
      const condition = obj(obj(row.rawJson).opsInspection).condition ?? null;
      if (releaseStep({ localStatus: row.localStatus, inspectionCondition: condition ? String(condition) : null, exchange: ex }) !== "release") continue;
      await releaseExchange({ fileId: row.id, by });
      out.released.push(row.externalOrderId);
    } catch (err) {
      out.errors.push({ id: row.id, error: (err as Error).message });
    }
  }
  return out;
}

/** Right after a check: an exchange checked ok is released at once (the sweep retries when this fails). */
export async function releaseExchangeAfterCheck(fileId: string, by: string): Promise<void> {
  try {
    const row = await prisma.marketplaceReturn.findUnique({ where: { id: fileId }, select: { localStatus: true, rawJson: true } });
    if (!row) return;
    const ex = exchangeOf(row.rawJson);
    const condition = obj(obj(row.rawJson).opsInspection).condition ?? null;
    if (releaseStep({ localStatus: row.localStatus, inspectionCondition: condition ? String(condition) : null, exchange: ex }) !== "release") return;
    await releaseExchange({ fileId, by });
  } catch (err) {
    console.error("[sav-exchange] release after check", fileId, (err as Error).message);
  }
}

