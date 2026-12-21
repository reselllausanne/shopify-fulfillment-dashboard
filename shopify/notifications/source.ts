import type { MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import { chromeCopy, deliveryPromiseLabel } from "@/app/lib/mailer/templates/copy";
import { MAIL_FONT, esc, mailFooterHtml, mailShellHtml } from "@/app/lib/mailer/templates/mailLayout";

/**
 * The mails Shopify itself sends (Settings → Notifications), written as Liquid in the same look as the
 * mails of the app. Shopify offers no API for these templates: `npm run mails:shopify` writes one file
 * per mail and language into shopify/notifications/dist, and each file is pasted by hand.
 *
 * Shopify gives a template no variable for the customer's language. It picks the translated copy of the
 * template instead, so every language is a complete template of its own.
 *
 * No promotion in any of them: these are order mails.
 */
export type ShopifyNotificationId =
  | "order-confirmation"
  | "shipping-confirmation"
  | "shipping-update"
  | "out-for-delivery"
  | "delivered"
  | "order-refund"
  | "order-canceled";

export type ShopifyNotification = {
  id: ShopifyNotificationId;
  /** Name of the notification in the Shopify admin (French admin). */
  adminName: string;
  lang: MailLanguage;
  /** Goes into the "Subject" field of the notification; Liquid allowed. */
  subject: string;
  /** Goes into the "Body" field. */
  body: string;
};

export const SHOPIFY_NOTIFICATION_IDS: readonly ShopifyNotificationId[] = [
  "order-confirmation",
  "shipping-confirmation",
  "shipping-update",
  "out-for-delivery",
  "delivered",
  "order-refund",
  "order-canceled",
];

const ADMIN_NAME: Record<ShopifyNotificationId, string> = {
  "order-confirmation": "Confirmation de commande",
  "shipping-confirmation": "Confirmation d'expédition",
  "shipping-update": "Mise à jour de l'expédition",
  "out-for-delivery": "En cours de livraison",
  delivered: "Livré",
  "order-refund": "Remboursement de la commande",
  "order-canceled": "Commande annulée",
};

type TemplateWords = {
  subject: string;
  preheader: string;
  headline: string;
  lead: string;
};

type Words = {
  hello: string;
  size: string;
  quantity: string;
  subtotal: string;
  discount: string;
  shipping: string;
  total: string;
  payment: string;
  shipTo: string;
  viewOrder: string;
  track: string;
  trackingNumber: string;
  carrier: string;
  deliveryTitle: string;
  /** One sentence per promise found in the order. */
  promiseNote: { h48: string; express: string; standardUnknown: string; standardDays: (min: number, max: number) => string };
  /** Steps when a line is bought for the customer and checked before it leaves. */
  nextSourced: readonly string[];
  /** Steps when everything is already in the warehouse, or when the lines say nothing. */
  nextStock: readonly string[];
  severalParcels: string;
  founderThanks: string;
  founderRole: string;
  help: string;
  refundAmount: string;
  refundHint: string;
  refundedItems: string;
  cancelRefunded: string;
  cancelVoided: string;
  canceledItems: string;
  templates: Record<ShopifyNotificationId, TemplateWords>;
};

/** Formal address everywhere. "Article", not "pair": the shop also sells clothing and collectibles. */
const WORDS: Record<MailLanguage, Words> = {
  fr: {
    hello: "Bonjour",
    size: "Taille",
    quantity: "Quantité",
    subtotal: "Sous-total",
    discount: "Réduction déduite",
    shipping: "Livraison",
    total: "Total",
    payment: "Paiement",
    shipTo: "Adresse de livraison",
    viewOrder: "Voir ma commande",
    track: "Suivre mon colis",
    trackingNumber: "Numéro de suivi",
    carrier: "Transporteur",
    deliveryTitle: "Votre livraison",
    promiseNote: {
      h48: "Express 48 h : votre article est en stock dans notre entrepôt et part directement de chez nous.",
      express: "Express : livraison en 2 à 5 jours ouvrés.",
      standardUnknown: "Standard : vous recevez la date de livraison estimée par e-mail dès qu'elle est connue.",
      standardDays: (min, max) => `Standard : livraison estimée en ${min} à ${max} jours ouvrés.`,
    },
    nextSourced: [
      "Nous réservons votre article auprès d'un vendeur vérifié.",
      "Il passe un contrôle d'authenticité.",
      "Nous préparons l'envoi et le remettons au transporteur : vous recevez le numéro de suivi par e-mail.",
    ],
    nextStock: [
      "Nous préparons votre commande.",
      "Dès qu'elle est remise au transporteur, vous recevez le numéro de suivi par e-mail.",
    ],
    severalParcels: "Si votre commande contient plusieurs articles, ils peuvent arriver dans des colis séparés.",
    founderThanks:
      "Merci pour votre confiance. Une question sur votre commande ? Répondez simplement à ce message, nous vous lisons.",
    founderRole: "fondateur de",
    help: "Une question ? Répondez à ce message, nous nous en occupons.",
    refundAmount: "Montant remboursé",
    refundHint: "Sur le moyen de paiement utilisé à la commande. Selon votre banque, jusqu'à 10 jours ouvrés.",
    refundedItems: "Articles concernés",
    cancelRefunded:
      "Le montant payé vous est remboursé sur le moyen de paiement utilisé. Selon votre banque, il apparaît sous 10 jours ouvrés au plus.",
    cancelVoided: "Aucun montant n'a été débité.",
    canceledItems: "Articles annulés",
    templates: {
      "order-confirmation": {
        subject: "Commande {{ name }} confirmée",
        preheader: "Merci pour votre commande. Voici la suite, étape par étape.",
        headline: "Merci, votre commande est confirmée",
        lead: "Nous avons bien reçu votre commande {{ name }}. Voici son détail et la suite.",
      },
      "shipping-confirmation": {
        subject: "Commande {{ name }} — votre colis est en route",
        preheader: "Votre colis est remis au transporteur. Voici le suivi.",
        headline: "Votre colis est en route",
        lead: "Nous l'avons remis au transporteur. Vous pouvez suivre la livraison ci-dessous.",
      },
      "shipping-update": {
        subject: "Commande {{ name }} — suivi mis à jour",
        preheader: "Les informations de suivi de votre colis ont changé.",
        headline: "Le suivi de votre colis a changé",
        lead: "Voici les informations de suivi à jour.",
      },
      "out-for-delivery": {
        subject: "Commande {{ name }} — livraison en cours",
        preheader: "Votre colis est en tournée de livraison.",
        headline: "Votre colis est en cours de livraison",
        lead: "Il est en tournée et devrait vous être remis aujourd'hui.",
      },
      delivered: {
        subject: "Commande {{ name }} — colis livré",
        preheader: "Selon le transporteur, votre colis a été remis.",
        headline: "Votre colis est livré",
        lead: "Selon le transporteur, votre colis a été remis. Nous espérons que tout vous plaît.",
      },
      "order-refund": {
        subject: "Commande {{ name }} — remboursement de {{ amount | money_with_currency }}",
        preheader: "Votre remboursement est émis.",
        headline: "Votre remboursement est émis",
        lead: "Nous avons remboursé une partie ou la totalité de votre commande {{ name }}.",
      },
      "order-canceled": {
        subject: "Commande {{ name }} annulée",
        preheader: "Votre commande est annulée.",
        headline: "Votre commande est annulée",
        lead: "Votre commande {{ name }} a été annulée.",
      },
    },
  },
  de: {
    hello: "Guten Tag",
    size: "Grösse",
    quantity: "Menge",
    subtotal: "Zwischensumme",
    discount: "Abgezogener Rabatt",
    shipping: "Versand",
    total: "Total",
    payment: "Zahlung",
    shipTo: "Lieferadresse",
    viewOrder: "Bestellung ansehen",
    track: "Paket verfolgen",
    trackingNumber: "Sendungsnummer",
    carrier: "Versanddienst",
    deliveryTitle: "Ihre Lieferung",
    promiseNote: {
      h48: "Express 48 h: Ihr Artikel ist in unserem Lager vorrätig und wird direkt von uns verschickt.",
      express: "Express: Lieferung in 2 bis 5 Werktagen.",
      standardUnknown: "Standard: Sie erhalten das voraussichtliche Lieferdatum per E-Mail, sobald es feststeht.",
      standardDays: (min, max) => `Standard: voraussichtliche Lieferung in ${min} bis ${max} Werktagen.`,
    },
    nextSourced: [
      "Wir reservieren Ihren Artikel bei einem geprüften Verkäufer.",
      "Er durchläuft eine Echtheitsprüfung.",
      "Wir bereiten den Versand vor und übergeben das Paket dem Versanddienst: Sie erhalten die Sendungsnummer per E-Mail.",
    ],
    nextStock: [
      "Wir bereiten Ihre Bestellung vor.",
      "Sobald sie dem Versanddienst übergeben ist, erhalten Sie die Sendungsnummer per E-Mail.",
    ],
    severalParcels: "Enthält Ihre Bestellung mehrere Artikel, können diese in getrennten Paketen ankommen.",
    founderThanks:
      "Vielen Dank für Ihr Vertrauen. Haben Sie eine Frage zu Ihrer Bestellung? Antworten Sie einfach auf diese Nachricht, wir lesen mit.",
    founderRole: "Gründer von",
    help: "Haben Sie eine Frage? Antworten Sie auf diese Nachricht, wir kümmern uns darum.",
    refundAmount: "Erstatteter Betrag",
    refundHint: "Auf das bei der Bestellung verwendete Zahlungsmittel. Je nach Bank bis zu 10 Werktage.",
    refundedItems: "Betroffene Artikel",
    cancelRefunded:
      "Der bezahlte Betrag wird auf das verwendete Zahlungsmittel erstattet. Je nach Bank erscheint er innert höchstens 10 Werktagen.",
    cancelVoided: "Es wurde kein Betrag belastet.",
    canceledItems: "Stornierte Artikel",
    templates: {
      "order-confirmation": {
        subject: "Bestellung {{ name }} bestätigt",
        preheader: "Vielen Dank für Ihre Bestellung. So geht es jetzt weiter.",
        headline: "Vielen Dank, Ihre Bestellung ist bestätigt",
        lead: "Wir haben Ihre Bestellung {{ name }} erhalten. Hier finden Sie die Details und die nächsten Schritte.",
      },
      "shipping-confirmation": {
        subject: "Bestellung {{ name }} — Ihr Paket ist unterwegs",
        preheader: "Ihr Paket ist dem Versanddienst übergeben. Hier ist die Sendungsverfolgung.",
        headline: "Ihr Paket ist unterwegs",
        lead: "Wir haben es dem Versanddienst übergeben. Unten können Sie die Lieferung verfolgen.",
      },
      "shipping-update": {
        subject: "Bestellung {{ name }} — Sendungsverfolgung aktualisiert",
        preheader: "Die Angaben zur Sendungsverfolgung Ihres Pakets haben sich geändert.",
        headline: "Die Sendungsverfolgung hat sich geändert",
        lead: "Hier sind die aktuellen Angaben.",
      },
      "out-for-delivery": {
        subject: "Bestellung {{ name }} — Zustellung läuft",
        preheader: "Ihr Paket ist in der Zustellung.",
        headline: "Ihr Paket ist in der Zustellung",
        lead: "Es ist unterwegs zu Ihnen und sollte heute zugestellt werden.",
      },
      delivered: {
        subject: "Bestellung {{ name }} — Paket zugestellt",
        preheader: "Laut Versanddienst wurde Ihr Paket zugestellt.",
        headline: "Ihr Paket ist zugestellt",
        lead: "Laut Versanddienst wurde Ihr Paket zugestellt. Wir hoffen, dass Ihnen alles gefällt.",
      },
      "order-refund": {
        subject: "Bestellung {{ name }} — Rückerstattung von {{ amount | money_with_currency }}",
        preheader: "Ihre Rückerstattung ist ausgelöst.",
        headline: "Ihre Rückerstattung ist ausgelöst",
        lead: "Wir haben Ihre Bestellung {{ name }} ganz oder teilweise erstattet.",
      },
      "order-canceled": {
        subject: "Bestellung {{ name }} storniert",
        preheader: "Ihre Bestellung ist storniert.",
        headline: "Ihre Bestellung ist storniert",
        lead: "Ihre Bestellung {{ name }} wurde storniert.",
      },
    },
  },
  en: {
    hello: "Hello",
    size: "Size",
    quantity: "Quantity",
    subtotal: "Subtotal",
    discount: "Discount applied",
    shipping: "Shipping",
    total: "Total",
    payment: "Payment",
    shipTo: "Delivery address",
    viewOrder: "View my order",
    track: "Track my parcel",
    trackingNumber: "Tracking number",
    carrier: "Carrier",
    deliveryTitle: "Your delivery",
    promiseNote: {
      h48: "Express 48h: your item is in stock in our warehouse and ships directly from us.",
      express: "Express: delivery in 2 to 5 working days.",
      standardUnknown: "Standard: you receive the estimated delivery date by email as soon as it is known.",
      standardDays: (min, max) => `Standard: estimated delivery in ${min} to ${max} working days.`,
    },
    nextSourced: [
      "We reserve your item with a verified seller.",
      "It goes through an authenticity check.",
      "We prepare the shipment and hand it to the carrier: you receive the tracking number by email.",
    ],
    nextStock: [
      "We prepare your order.",
      "As soon as it is handed to the carrier, you receive the tracking number by email.",
    ],
    severalParcels: "If your order contains several items, they may arrive in separate parcels.",
    founderThanks: "Thank you for your trust. Any question about your order? Just reply to this message, we read it.",
    founderRole: "founder of",
    help: "Any question? Reply to this message and we will take care of it.",
    refundAmount: "Amount refunded",
    refundHint: "To the payment method used for the order. Depending on your bank, up to 10 working days.",
    refundedItems: "Items concerned",
    cancelRefunded:
      "The amount paid is refunded to the payment method used. Depending on your bank, it appears within 10 working days at most.",
    cancelVoided: "No amount was charged.",
    canceledItems: "Cancelled items",
    templates: {
      "order-confirmation": {
        subject: "Order {{ name }} confirmed",
        preheader: "Thank you for your order. Here is what happens next.",
        headline: "Thank you, your order is confirmed",
        lead: "We have received your order {{ name }}. Here are the details and the next steps.",
      },
      "shipping-confirmation": {
        subject: "Order {{ name }} — your parcel is on its way",
        preheader: "Your parcel is with the carrier. Here is the tracking.",
        headline: "Your parcel is on its way",
        lead: "We have handed it to the carrier. You can follow the delivery below.",
      },
      "shipping-update": {
        subject: "Order {{ name }} — tracking updated",
        preheader: "The tracking details of your parcel have changed.",
        headline: "The tracking of your parcel has changed",
        lead: "Here are the current tracking details.",
      },
      "out-for-delivery": {
        subject: "Order {{ name }} — out for delivery",
        preheader: "Your parcel is out for delivery.",
        headline: "Your parcel is out for delivery",
        lead: "It is on its way to you and should be delivered today.",
      },
      delivered: {
        subject: "Order {{ name }} — parcel delivered",
        preheader: "According to the carrier, your parcel has been delivered.",
        headline: "Your parcel is delivered",
        lead: "According to the carrier, your parcel has been delivered. We hope you like everything.",
      },
      "order-refund": {
        subject: "Order {{ name }} — refund of {{ amount | money_with_currency }}",
        preheader: "Your refund has been issued.",
        headline: "Your refund has been issued",
        lead: "We have refunded all or part of your order {{ name }}.",
      },
      "order-canceled": {
        subject: "Order {{ name }} cancelled",
        preheader: "Your order is cancelled.",
        headline: "Your order is cancelled",
        lead: "Your order {{ name }} has been cancelled.",
      },
    },
  },
};

/** First name: the customer's, else the one on the address (guest checkout). */
const FIRST_NAME = `{%- assign first_name = customer.first_name | default: shipping_address.first_name | default: billing_address.first_name -%}`;

/**
 * Same rule as resolveDeliveryPromise (app/lib/shopifyLineItemDelivery.ts), in Liquid. Sets `promise` to
 * 'h48', 'express', 'standard' or '' for the line in `line`. Lines without delivery properties (parcel
 * protection, old orders) get no label.
 */
const PROMISE = `{%- assign p_est = '' -%}{%- assign p_label = '' -%}{%- assign p_mode = '' -%}
{%- for prop in line.properties -%}
  {%- if prop.first == '_estimation_livraison' -%}{%- assign p_est = prop.last | append: '' | strip -%}{%- endif -%}
  {%- if prop.first == '_delivery' -%}{%- assign p_mode = prop.last | append: '' | downcase -%}{%- endif -%}
  {%- if prop.first contains 'Mode d' -%}{%- assign p_label = prop.last | append: '' | strip -%}{%- endif -%}
{%- endfor -%}
{%- assign p_probe = p_est | append: ' ' | append: p_label | downcase | remove: ' ' -%}
{%- assign p_label_l = p_label | downcase -%}
{%- assign promise = '' -%}
{%- if p_probe contains '48h' -%}{%- assign promise = 'h48' -%}
{%- elsif p_mode contains 'express' -%}{%- assign promise = 'express' -%}
{%- elsif p_mode contains 'standard' or p_mode contains 'normal' -%}{%- assign promise = 'standard' -%}
{%- elsif p_label_l contains 'express' -%}{%- assign promise = 'express' -%}
{%- elsif p_label_l contains 'standard' or p_label_l contains 'normal' -%}{%- assign promise = 'standard' -%}
{%- endif -%}
{%- if promise == 'express' and p_est == '' and p_label == '' -%}
  {%- assign p_flag = line.variant.metafields.custom.delivery_48h | append: '' | downcase -%}
  {%- if p_flag == 'true' -%}{%- assign promise = 'h48' -%}{%- endif -%}
{%- endif -%}`;

/** Product photo as an absolute address, JPEG (desktop Outlook shows no WebP). */
const LINE_IMAGE = `{%- assign img = '' -%}
{%- if line.image -%}
  {%- assign img = line.image | img_url: 'medium' -%}
  {%- assign img_start = img | slice: 0, 2 -%}
  {%- if img_start == '//' -%}{%- assign img = img | prepend: 'https:' -%}{%- endif -%}
  {%- if img contains '?' -%}{%- assign img = img | append: '&format=jpg' -%}{%- else -%}{%- assign img = img | append: '?format=jpg' -%}{%- endif -%}
{%- endif -%}`;

type Ctx = { lang: MailLanguage; w: Words; b: MailBrand };

function text(size: number, line: number, color: string, extra = ""): string {
  return `font-family:${MAIL_FONT};font-size:${size}px;line-height:${line}px;color:${color};${extra}`;
}

function header({ b, lang }: Ctx): string {
  const c = chromeCopy(lang);
  const brand = b.logoUrl
    ? `<img src="${esc(b.logoUrl)}" height="34" alt="{{ shop.name | escape }}" style="display:block;height:34px;width:auto;max-width:220px;" />`
    : `<span style="${text(21, 28, b.colors.ink, "font-weight:800;letter-spacing:-.2px;")}">{{ shop.name | escape }}</span>`;
  return `<tr><td class="px" style="padding:0 28px 16px 28px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
      <td align="left" valign="middle"><a href="{{ shop.url }}" style="text-decoration:none;">${brand}</a></td>
      <td align="right" valign="middle" style="${text(13, 18, b.colors.muted)}">${esc(c.order)} <strong style="color:${b.colors.ink};">{{ name }}</strong></td>
    </tr></table>
  </td></tr>`;
}

function intro({ w, b }: Ctx, t: TemplateWords): string {
  return `<tr><td class="px" style="padding:30px 28px 18px 28px;">
    <div style="${text(15, 22, b.colors.ink)}">{%- if first_name != blank -%}${esc(w.hello)} {{ first_name | escape }},{%- else -%}${esc(w.hello)},{%- endif -%}</div>
    <div style="height:12px;line-height:12px;font-size:12px;">&nbsp;</div>
    <div class="h1" style="${text(27, 33, b.colors.ink, "font-weight:800;")}">${esc(t.headline)}</div>
    <div style="height:8px;line-height:8px;font-size:8px;">&nbsp;</div>
    <div style="${text(15, 23, "#374151")}">${esc(t.lead)}</div>
  </td></tr>`;
}

/**
 * One order line. `quantity` is the Liquid expression of the quantity to show (a fulfilment or a refund
 * may cover fewer units than the line).
 */
function lineRow({ w, b, lang }: Ctx, opts: { quantity: string; price: boolean; promise: boolean }): string {
  const c = chromeCopy(lang);
  const label = (p: "h48" | "express" | "standard") => esc(deliveryPromiseLabel(p, lang));
  const meta = text(13, 19, b.colors.muted);
  const promise = opts.promise
    ? `{%- if promise != '' -%}<div style="${meta}">${esc(c.delivery)}${lang === "fr" ? " : " : ": "}<strong style="color:${b.colors.ink};">{%- case promise -%}{%- when 'h48' -%}${label("h48")}{%- when 'express' -%}${label("express")}{%- else -%}${label("standard")}{%- endcase -%}</strong></div>{%- endif -%}`
    : "";
  const price = opts.price
    ? `<td align="right" valign="top" style="${text(14, 20, b.colors.ink, "font-weight:600;white-space:nowrap;padding-left:10px;")}">{{ line.final_line_price | money }}</td>`
    : "";
  const sep = lang === "fr" ? " : " : ": ";
  return `${LINE_IMAGE}
${PROMISE}
{%- assign line_title = line.product.title | default: line.title -%}
<tr><td style="padding:14px 0;border-bottom:1px solid ${b.colors.line};">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
    {%- if img != '' -%}<td width="76" valign="top" style="width:76px;padding-right:14px;"><img src="{{ img }}" width="76" alt="" style="display:block;width:76px;height:auto;border-radius:8px;border:1px solid ${b.colors.line};background:${b.colors.card};" /></td>{%- endif -%}
    <td valign="top">
      <div style="${text(15, 21, b.colors.ink, "font-weight:700;")}">{{ line_title | escape }}</div>
      {%- if line.variant.title != blank and line.variant.title != 'Default Title' -%}<div style="${meta}">${esc(w.size)}${sep}{{ line.variant.title | escape }}</div>{%- endif -%}
      {%- if ${opts.quantity} > 1 -%}<div style="${meta}">${esc(w.quantity)}${sep}{{ ${opts.quantity} }}</div>{%- endif -%}
      ${promise}
    </td>
    ${price}
  </tr></table>
</td></tr>`;
}

function block(inner: string, padding = "0 28px 20px 28px"): string {
  return `<tr><td class="px" style="padding:${padding};">${inner}</td></tr>`;
}

function linesTable(rows: string): string {
  return block(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>`);
}

function title({ b }: Ctx, label: string): string {
  return `<div style="${text(15, 21, b.colors.ink, "font-weight:700;padding:0 0 8px 0;")}">${esc(label)}</div>`;
}

function paragraph({ b }: Ctx, inner: string): string {
  return `<p style="margin:0 0 10px 0;${text(14, 22, b.colors.ink)}">${inner}</p>`;
}

function button({ b }: Ctx, label: string, href: string): string {
  return `<tr><td class="px" align="left" style="padding:0 28px 24px 28px;">
    <table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
      <td align="center" bgcolor="${b.colors.accent}" style="background:${b.colors.accent};border-radius:10px;">
        <a href="${href}" style="display:inline-block;padding:13px 24px;${text(15, 20, b.colors.onAccent, "font-weight:700;text-decoration:none;")}">${esc(label)}</a>
      </td>
    </tr></table>
  </td></tr>`;
}

function numbered({ b }: Ctx, lines: readonly string[]): string {
  return lines
    .map(
      (line, i) => `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
        <td width="22" valign="top" style="width:22px;${text(14, 22, b.colors.muted, "font-weight:700;")}">${i + 1}.</td>
        <td valign="top" style="${text(14, 22, b.colors.ink)}">${esc(line)}</td>
      </tr></table>`
    )
    .join("");
}

function band({ b }: Ctx, label: string, value: string, hint: string): string {
  return block(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border:1px solid ${b.colors.line};border-radius:12px;"><tr><td style="padding:14px 18px;">
    <div style="${text(11, 14, b.colors.muted, "letter-spacing:.5px;text-transform:uppercase;font-weight:700;")}">${esc(label)}</div>
    <div style="${text(18, 25, b.colors.ink, "font-weight:700;padding-top:4px;")}">${value}</div>
    <div style="${text(13, 19, b.colors.muted, "padding-top:2px;")}">${esc(hint)}</div>
  </td></tr></table>`);
}

function reassurance({ b, lang }: Ctx): string {
  const c = chromeCopy(lang);
  return block(
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${b.colors.soft}" style="background:${b.colors.soft};border-radius:12px;"><tr>
      ${c.reassurance
        .map(
          (r) => `<td class="half" valign="top" width="50%" style="width:50%;padding:14px 16px;">
            <div style="${text(13, 18, b.colors.ink, "font-weight:700;")}">${esc(r.title)}</div>
            <div style="${text(13, 19, b.colors.muted, "padding-top:2px;")}">${esc(r.text)}</div>
          </td>`
        )
        .join("")}
    </tr></table>`,
    "0 28px 24px 28px"
  );
}

function totals({ w, b }: Ctx): string {
  const row = (label: string, value: string, strong = false) => `<tr>
    <td style="padding:5px 0;${text(strong ? 15 : 14, 20, strong ? b.colors.ink : b.colors.muted, strong ? "font-weight:700;" : "")}">${esc(label)}</td>
    <td align="right" style="padding:5px 0;${text(strong ? 15 : 14, 20, b.colors.ink, strong ? "font-weight:700;" : "")}">${value}</td>
  </tr>`;
  return block(`{%- assign pay = '' -%}
{%- for transaction in transactions -%}
  {%- if transaction.status == 'success' -%}
    {%- if transaction.kind == 'sale' or transaction.kind == 'authorization' or transaction.kind == 'capture' -%}
      {%- assign pay_name = transaction.gateway_display_name | default: transaction.gateway | append: '' -%}
      {%- if pay_name != '' -%}{%- unless pay contains pay_name -%}
        {%- if pay != '' -%}{%- assign pay = pay | append: ', ' -%}{%- endif -%}
        {%- assign pay = pay | append: pay_name -%}
      {%- endunless -%}{%- endif -%}
    {%- endif -%}
  {%- endif -%}
{%- endfor -%}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
  ${row(w.subtotal, "{{ subtotal_price | money }}")}
  {%- if total_discounts > 0 -%}${row(w.discount, "{{ total_discounts | money }}")}{%- endif -%}
  {%- if requires_shipping -%}${row(w.shipping, "{{ shipping_price | money }}")}{%- endif -%}
  ${row(w.total, "{{ total_price | money_with_currency }}", true)}
  {%- if pay != '' -%}${row(w.payment, "{{ pay | escape }}")}{%- endif -%}
</table>`);
}

function address(ctx: Ctx): string {
  const { w, b } = ctx;
  return `{%- if requires_shipping and shipping_address -%}${block(
    `${title(ctx, w.shipTo)}<div style="${text(14, 21, b.colors.ink)}">{{ shipping_address | format_address }}</div>`
  )}{%- endif -%}`;
}

function tracking(ctx: Ctx): string {
  const { w, b, lang } = ctx;
  const sep = lang === "fr" ? " : " : ": ";
  const meta = text(14, 22, b.colors.ink);
  return `{%- assign tracking_url = fulfillment.tracking_urls | first -%}
{%- if fulfillment.tracking_numbers.size > 0 -%}${block(
    `{%- if fulfillment.tracking_company != blank -%}<div style="${meta}"><span style="color:${b.colors.muted};">${esc(w.carrier)}${sep}</span>{{ fulfillment.tracking_company | escape }}</div>{%- endif -%}
    <div style="${meta}"><span style="color:${b.colors.muted};">${esc(w.trackingNumber)}${sep}</span><strong>{{ fulfillment.tracking_numbers | join: ', ' | escape }}</strong></div>`,
    "0 28px 16px 28px"
  )}{%- endif -%}
{%- if tracking_url != blank -%}${button(ctx, w.track, "{{ tracking_url }}")}{%- else -%}${button(ctx, w.viewOrder, "{{ order_status_url }}")}{%- endif -%}`;
}

function fulfilledLines(ctx: Ctx): string {
  return linesTable(`{%- for fulfillment_line in fulfillment.fulfillment_line_items -%}
{%- assign line = fulfillment_line.line_item -%}
${lineRow(ctx, { quantity: "fulfillment_line.quantity", price: false, promise: false })}
{%- endfor -%}`);
}

function helpLine(ctx: Ctx): string {
  return block(paragraph(ctx, esc(ctx.w.help)), "0 28px 14px 28px");
}

function orderConfirmation(ctx: Ctx): string {
  const { w, b } = ctx;
  const days = b.standardDays;
  const standardNote = days ? w.promiseNote.standardDays(days[0], days[1]) : w.promiseNote.standardUnknown;
  const rows = `{%- assign has_h48 = false -%}{%- assign has_express = false -%}{%- assign has_standard = false -%}{%- assign promised_lines = 0 -%}
{%- for line in subtotal_line_items -%}
${lineRow(ctx, { quantity: "line.quantity", price: true, promise: true })}
{%- if promise == 'h48' -%}{%- assign has_h48 = true -%}{%- endif -%}
{%- if promise == 'express' -%}{%- assign has_express = true -%}{%- endif -%}
{%- if promise == 'standard' -%}{%- assign has_standard = true -%}{%- endif -%}
{%- if promise != '' -%}{%- assign promised_lines = promised_lines | plus: line.quantity -%}{%- endif -%}
{%- endfor -%}`;
  const delivery = `{%- if has_h48 or has_express or has_standard -%}${block(
    `${title(ctx, w.deliveryTitle)}
    {%- if has_h48 -%}${paragraph(ctx, esc(w.promiseNote.h48))}{%- endif -%}
    {%- if has_express -%}${paragraph(ctx, esc(w.promiseNote.express))}{%- endif -%}
    {%- if has_standard -%}${paragraph(ctx, esc(standardNote))}{%- endif -%}
    {%- if promised_lines > 1 -%}${paragraph(ctx, esc(w.severalParcels))}{%- endif -%}`,
    "0 28px 10px 28px"
  )}{%- endif -%}`;
  const next = block(
    `<div style="height:1px;line-height:1px;font-size:1px;background:${b.colors.line};">&nbsp;</div>
    <div style="${text(15, 21, b.colors.ink, "font-weight:700;padding:18px 0 8px 0;")}">${esc(chromeCopy(ctx.lang).nextTitle)}</div>
    {%- if has_express or has_standard -%}${numbered(ctx, w.nextSourced)}{%- else -%}${numbered(ctx, w.nextStock)}{%- endif -%}`,
    "6px 28px 20px 28px"
  );
  const founder = block(
    `${paragraph(ctx, esc(w.founderThanks))}<div style="${text(14, 22, b.colors.ink, "font-weight:700;")}">${esc(b.founderName)}, ${esc(w.founderRole)} {{ shop.name | escape }}</div>`,
    "0 28px 26px 28px"
  );
  return [
    linesTable(rows),
    totals(ctx),
    delivery,
    next,
    button(ctx, w.viewOrder, "{{ order_status_url }}"),
    address(ctx),
    reassurance(ctx),
    founder,
  ].join("\n");
}

function refund(ctx: Ctx): string {
  const { w } = ctx;
  return [
    band(ctx, w.refundAmount, "{{ amount | money_with_currency }}", w.refundHint),
    `{%- if refund_line_items.size > 0 -%}${block(title(ctx, w.refundedItems), "0 28px 0 28px")}${linesTable(`{%- for refund_line in refund_line_items -%}
{%- assign line = refund_line.line_item -%}
${lineRow(ctx, { quantity: "refund_line.quantity", price: false, promise: false })}
{%- endfor -%}`)}{%- endif -%}`,
    button(ctx, w.viewOrder, "{{ order_status_url }}"),
    helpLine(ctx),
  ].join("\n");
}

function canceled(ctx: Ctx): string {
  const { w } = ctx;
  return [
    `{%- if financial_status == 'refunded' or financial_status == 'partially_refunded' -%}${block(paragraph(ctx, esc(w.cancelRefunded)), "0 28px 10px 28px")}{%- elsif financial_status == 'voided' -%}${block(paragraph(ctx, esc(w.cancelVoided)), "0 28px 10px 28px")}{%- endif -%}`,
    block(title(ctx, w.canceledItems), "0 28px 0 28px"),
    linesTable(`{%- for line in subtotal_line_items -%}
${lineRow(ctx, { quantity: "line.quantity", price: true, promise: false })}
{%- endfor -%}`),
    helpLine(ctx),
  ].join("\n");
}

function shippingBody(ctx: Ctx, opts: { help: boolean }): string {
  return [tracking(ctx), fulfilledLines(ctx), opts.help ? helpLine(ctx) : ""].join("\n");
}

export function shopifyNotification(
  id: ShopifyNotificationId,
  lang: MailLanguage,
  brand: MailBrand = mailBrand()
): ShopifyNotification {
  const w = WORDS[lang];
  const ctx: Ctx = { lang, w, b: brand };
  const t = w.templates[id];
  let inner: string;
  if (id === "order-confirmation") inner = orderConfirmation(ctx);
  else if (id === "order-refund") inner = refund(ctx);
  else if (id === "order-canceled") inner = canceled(ctx);
  else inner = shippingBody(ctx, { help: id === "delivered" });

  const card = `<tr><td bgcolor="${brand.colors.card}" style="background:${brand.colors.card};border-radius:16px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
      ${intro(ctx, t)}
      ${inner}
    </table>
  </td></tr>`;
  const html = mailShellHtml(
    { lang, subject: t.subject, preheader: t.preheader },
    brand,
    // The contact address comes from the shop settings in Shopify, not from the app.
    `${header(ctx)}${card}${mailFooterHtml({ lang }, { ...brand, supportEmail: "{{ shop.email }}" })}`
  );
  return { id, adminName: ADMIN_NAME[id], lang, subject: t.subject, body: `${FIRST_NAME}\n${html}\n` };
}

export function allShopifyNotifications(brand: MailBrand = mailBrand()): ShopifyNotification[] {
  const langs: MailLanguage[] = ["fr", "de", "en"];
  return SHOPIFY_NOTIFICATION_IDS.flatMap((id) => langs.map((lang) => shopifyNotification(id, lang, brand)));
}
