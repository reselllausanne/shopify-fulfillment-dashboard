import type { MailLanguage } from "@/app/lib/mailer/language";
import { buildFounderNoteMail } from "@/app/lib/mailer/templates/founderNote";
import type { RenderedMail } from "@/app/lib/mailer/templates/mailLayout";
import { buildOrderStepMail } from "@/app/lib/mailer/templates/orderSteps";
import { buildRefundMail, type RefundMailKind } from "@/app/lib/mailer/templates/refund";
import { buildUnavailableMail } from "@/app/lib/mailer/templates/unavailable";
import type { StockXMilestoneEmailInput } from "@/app/lib/mailer/types";
import type { DeliveryPromise } from "@/app/lib/shopifyLineItemDelivery";
import { buildExchangeMail } from "@/lib/sav/exchangeMail";
import { buildDelayMailDoc } from "@/lib/stockxDelayRebuy/emails";
import { buildCustomerNarrative, type RefundMailFacts } from "@/lib/stockxDelayRebuy/narratives";
import type { DelayNarrativeKind, DelayRebuyCase } from "@/lib/stockxDelayRebuy/types";
import { renderMail } from "@/app/lib/mailer/templates/mailLayout";
import { previewShopifyNotification, type ShopifySampleCase } from "@/shopify/notifications/preview";
import type { ShopifyNotificationId } from "@/shopify/notifications/source";

/**
 * Every customer mail of the app, each with a made-up order, for the preview page (/admin/mails) and for
 * the tests. Nothing here reads the database or sends anything.
 */
export type CatalogMail = {
  id: string;
  /** Shown to the shop owner, in French. */
  title: string;
  group:
    | "Étapes de commande"
    | "Retard et vendeur"
    | "Remboursements"
    | "Retours et échanges"
    | "Relation client"
    | "Mails envoyés par Shopify";
  /** When the mail goes out, in one sentence. */
  when: string;
  render: (lang: MailLanguage) => RenderedMail;
};

const IMAGE =
  "https://cdn.shopify.com/s/files/1/0675/8324/6625/files/img01_d279e7d9-01d0-401c-9304-02cc14d25b17.webp?v=1782307913";
const FIRST_NAME: Record<MailLanguage, string> = { fr: "Camille", de: "Lena", en: "Alex" };
const LOCALE: Record<MailLanguage, string> = { fr: "fr-CH", de: "de-CH", en: "en-CH" };

function stepInput(
  lang: MailLanguage,
  key: string,
  done: number,
  opts: { promise: DeliveryPromise; express?: boolean; posted?: boolean }
): StockXMilestoneEmailInput {
  return {
    to: "apercu@example.com",
    customerLocale: LOCALE[lang],
    deliveryPromise: opts.promise,
    stockxStates: Array.from({ length: 4 }, (_, i) => ({
      title: `Step ${i + 1}`,
      status: i < done ? "SUCCESS" : "UPCOMING",
      progress: i < done ? "COMPLETED" : "UPCOMING",
    })),
    match: {
      id: "apercu",
      shopifyOrderName: "#8123",
      shopifyProductTitle: "Nike Dunk Low Reverse Panda - 42",
      shopifySku: "DJ6188-101",
      shopifySizeEU: "42",
      shopifyTotalPriceChf: 149,
      shopifyLineItemImageUrl: IMAGE,
      shopifyCustomerFirstName: FIRST_NAME[lang],
      shopifyCustomerLastName: null,
      stockxCheckoutType: opts.express ? "EXPRESS_STANDARD" : "STANDARD",
      stockxOrderNumber: opts.express ? "01-APERCU" : "03-APERCU",
      stockxTrackingUrl: null,
      stockxAwb: null,
      swissPostTrackingNumber: opts.posted ? "99.60.123456.12345678" : null,
      swissPostTrackingUrl: opts.posted
        ? "https://service.post.ch/ekp-web/ui/entry/search/99.60.123456.12345678"
        : null,
      stockxEstimatedDelivery: new Date("2027-01-12T12:00:00Z"),
      stockxLatestEstimatedDelivery: new Date("2027-01-15T12:00:00Z"),
    },
    milestone: { key, title: key, description: "" },
  };
}

function delayCase(lang: MailLanguage): DelayRebuyCase {
  return {
    orderMatchId: "apercu",
    shopifyOrderName: "#8123",
    shopifyLineItemId: "1",
    shopifyOrderId: "1",
    productTitle: "Nike Dunk Low Reverse Panda - 42",
    sku: "DJ6188-101",
    sizeEU: "42",
    saleChf: 149,
    imageUrl: IMAGE,
    customerFirstName: FIRST_NAME[lang],
    customerEmail: "apercu@example.com",
    trackingToken: null,
    stockxOrderNumber: null,
    stockxStatus: null,
    checkoutType: "STANDARD",
    rebuyLane: "STANDARD",
    etaStart: new Date("2027-01-12T12:00:00Z"),
    etaEnd: new Date("2027-01-20T12:00:00Z"),
    daysPastEta: 2,
    precheck: { status: "buyable", stock: 1, expectedBuyChf: 100, marginPct: 0.2, detail: "", supplierVariantId: null } as unknown as DelayRebuyCase["precheck"],
    slug: null,
    sizeUS: null,
    stockxCheckoutUrl: null,
    stockxPdpUrl: null,
    rebuyEtaStart: new Date("2027-01-18T12:00:00Z"),
    rebuyEtaEnd: new Date("2027-01-26T12:00:00Z"),
    announceEtaStart: new Date("2027-01-18T12:00:00Z"),
    announceEtaEnd: new Date("2027-01-26T12:00:00Z"),
  };
}

function delayMail(lang: MailLanguage, kind: DelayNarrativeKind, refund?: RefundMailFacts): RenderedMail {
  const c = delayCase(lang);
  return renderMail(buildDelayMailDoc(c, buildCustomerNarrative(c, kind, lang, refund, "standard")));
}

function refundMail(lang: MailLanguage, kind: RefundMailKind, amount: number): RenderedMail {
  return buildRefundMail({ kind, lang, firstName: FIRST_NAME[lang], orderName: "#8123", amount, product: "Nike Dunk Low Reverse Panda, 42" });
}

function exchange(lang: MailLanguage, split: { due: number; offered: number; credit: number }): RenderedMail {
  const m = buildExchangeMail(
    {
      orderName: "#8123",
      firstName: FIRST_NAME[lang],
      product: "Nike Dunk Low Reverse Panda",
      oldSize: "42",
      newSize: "43",
      split: split as never,
      currency: "CHF",
      newLabelSent: true,
    },
    lang
  );
  return { subject: m.subject, html: m.htmlBody, text: m.textBody };
}

/** Shopify's own notifications (shopify/notifications), rendered here with a made-up order. */
const SHOPIFY_SAMPLES: ReadonlyArray<readonly [ShopifyNotificationId, ShopifySampleCase, string, string]> = [
  ["order-confirmation", "h48", "Confirmation de commande, Express 48 h", "Juste après l'achat, pour toutes les commandes."],
  ["order-confirmation", "express", "Confirmation de commande, Express 2 à 5 jours", "Juste après l'achat."],
  ["order-confirmation", "standard", "Confirmation de commande, standard", "Juste après l'achat."],
  ["order-confirmation", "mixed", "Confirmation de commande, plusieurs articles", "Un article en 48 h, un en standard, la protection du colis."],
  ["shipping-confirmation", "standard", "Colis expédié", "Quand le colis est remis au transporteur."],
  ["shipping-update", "standard", "Suivi mis à jour", "Quand le numéro de suivi change."],
  ["out-for-delivery", "standard", "En cours de livraison", "Le jour de la livraison (à activer dans Shopify)."],
  ["delivered", "standard", "Colis livré", "Quand le transporteur annonce la remise (à activer dans Shopify)."],
  ["order-refund", "standard", "Remboursement", "À chaque remboursement fait dans Shopify."],
  ["order-canceled", "standard", "Commande annulée", "Quand une commande est annulée dans Shopify."],
];

export const MAIL_CATALOG: CatalogMail[] = [
  {
    id: "step-confirmed-standard",
    title: "Paire commandée (standard)",
    group: "Étapes de commande",
    when: "Dès que la paire est achetée chez le vendeur.",
    render: (l) => buildOrderStepMail(stepInput(l, "PURCHASE_CONFIRMED", 1, { promise: "standard" })),
  },
  {
    id: "step-confirmed-express",
    title: "Paire commandée (Express 2 à 5 jours)",
    group: "Étapes de commande",
    when: "Dès que la paire Express est achetée.",
    render: (l) => buildOrderStepMail(stepInput(l, "EXPRESS_CONFIRMED", 1, { promise: "express", express: true })),
  },
  {
    id: "step-to-check",
    title: "En route vers le contrôle",
    group: "Étapes de commande",
    when: "Quand le vendeur a expédié la paire vers le centre de contrôle.",
    render: (l) => buildOrderStepMail(stepInput(l, "SELLER_SHIPPED_TO_STOCKX", 2, { promise: "standard" })),
  },
  {
    id: "step-check",
    title: "Contrôle d'authenticité en cours",
    group: "Étapes de commande",
    when: "Quand la paire est au contrôle.",
    render: (l) => buildOrderStepMail(stepInput(l, "STOCKX_VERIFIED_AND_SHIPPED", 2, { promise: "standard" })),
  },
  {
    id: "step-verified",
    title: "Authenticité confirmée",
    group: "Étapes de commande",
    when: "Quand le contrôle est passé et que la paire part vers la Suisse.",
    render: (l) => buildOrderStepMail(stepInput(l, "DELIVERED_TO_SWISS_DISTRIBUTOR", 3, { promise: "standard" })),
  },
  {
    id: "step-express-on-the-way",
    title: "En route vers la Suisse (Express)",
    group: "Étapes de commande",
    when: "Quand la paire Express est expédiée vers la Suisse.",
    render: (l) => buildOrderStepMail(stepInput(l, "EXPRESS_SHIPPED_TO_SWISS", 2, { promise: "express", express: true })),
  },
  {
    id: "step-express-arrived",
    title: "Arrivée en Suisse (Express)",
    group: "Étapes de commande",
    when: "Quand la paire Express est arrivée en Suisse.",
    render: (l) => buildOrderStepMail(stepInput(l, "EXPRESS_DELIVERED_TO_SWISS", 3, { promise: "express", express: true })),
  },
  {
    id: "step-posted",
    title: "Remise à La Poste (paire 48 h)",
    group: "Étapes de commande",
    when: "Quand le colis est remis à La Poste.",
    render: (l) => buildOrderStepMail(stepInput(l, "CUSTOMER_SHIPPED_LA_POSTE", 4, { promise: "h48", posted: true })),
  },
  {
    id: "delay",
    title: "Retard : le vendeur n'a pas encore expédié",
    group: "Retard et vendeur",
    when: "Quand la date estimée est dépassée et que l'achat est toujours ouvert.",
    render: (l) => delayMail(l, "SUPPLIER_CHANGE_DELAY"),
  },
  {
    id: "seller-replaced",
    title: "Nouveau vendeur, nouvelle date",
    group: "Retard et vendeur",
    when: "Quand la commande passe à un autre vendeur.",
    render: (l) => delayMail(l, "SELLER_REPLACED"),
  },
  {
    id: "cancel-searching",
    title: "Achat annulé : nous cherchons un autre vendeur",
    group: "Retard et vendeur",
    when: "Quand l'achat est annulé ou remboursé par le vendeur.",
    render: (l) => delayMail(l, "ORDER_CANCELED"),
  },
  {
    id: "cancel-rebuy",
    title: "Article remplacé",
    group: "Retard et vendeur",
    when: "Quand une nouvelle paire est achetée après une annulation.",
    render: (l) => delayMail(l, "CANCEL_REBUY_LEGIT"),
  },
  {
    id: "refund-unbuyable",
    title: "Paire introuvable : remboursée, avec le code",
    group: "Remboursements",
    when: "Quand aucune paire n'est trouvée après le délai de recherche.",
    render: (l) => delayMail(l, "CANCEL_REFUNDED", { amount: 149, currency: "CHF", orderContinues: true, promoCode: "EXCUSE-7K2M9QXA" }),
  },
  {
    id: "refund-return",
    title: "Retour remboursé sur la carte",
    group: "Remboursements",
    when: "Modèle prêt, pas encore branché : aujourd'hui c'est le mail de Shopify qui part.",
    render: (l) => refundMail(l, "RETURN_REFUNDED", 149),
  },
  {
    id: "refund-credit",
    title: "Retour remboursé en crédit boutique",
    group: "Remboursements",
    when: "Modèle prêt, pas encore branché.",
    render: (l) => refundMail(l, "RETURN_STORE_CREDIT", 159),
  },
  {
    id: "refund-customer-cancel",
    title: "Annulation demandée par le client",
    group: "Remboursements",
    when: "Modèle prêt, pas encore branché.",
    render: (l) => refundMail(l, "CUSTOMER_CANCEL", 149),
  },
  {
    id: "refund-late",
    title: "Geste pour un retard",
    group: "Remboursements",
    when: "Modèle prêt, pas encore branché.",
    render: (l) => refundMail(l, "LATE_GESTURE", 20),
  },
  {
    id: "unavailable",
    title: "Article introuvable : remboursement ou crédit",
    group: "Remboursements",
    when: "Envoi manuel par script.",
    render: (l) =>
      buildUnavailableMail({ lang: l, name: FIRST_NAME[l], orderName: "#8123", product: "Nike Dunk Low Reverse Panda", size: "42", saleChf: 149, creditPct: 10 }),
  },
  {
    id: "exchange-free",
    title: "Échange de taille sans frais",
    group: "Retours et échanges",
    when: "Quand le SAV enregistre un échange.",
    render: (l) => exchange(l, { due: 0, offered: 0, credit: 0 }),
  },
  {
    id: "exchange-due",
    title: "Échange de taille avec supplément",
    group: "Retours et échanges",
    when: "Quand la nouvelle taille coûte plus cher.",
    render: (l) => exchange(l, { due: 25, offered: 0, credit: 0 }),
  },
  {
    id: "founder-note",
    title: "Mot du fondateur",
    group: "Relation client",
    when: "Une fois, quelques heures après la première commande. Éteint par défaut (FOUNDER_NOTE).",
    render: (l) => buildFounderNoteMail({ lang: l, firstName: FIRST_NAME[l], orderName: "#8123" }),
  },
  ...SHOPIFY_SAMPLES.map(
    ([id, kind, title, when]): CatalogMail => ({
      id: `shopify-${id}${kind === "standard" ? "" : `-${kind}`}`,
      title,
      group: "Mails envoyés par Shopify",
      when,
      render: (l) => previewShopifyNotification(id, l, kind),
    })
  ),
];

export function catalogMail(id: string): CatalogMail | null {
  return MAIL_CATALOG.find((m) => m.id === id) ?? null;
}
