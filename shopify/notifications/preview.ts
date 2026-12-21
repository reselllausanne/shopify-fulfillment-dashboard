import { Liquid } from "liquidjs";
import type { MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import { shopifyNotification, type ShopifyNotificationId } from "@/shopify/notifications/source";

/**
 * Renders a Shopify notification template with a made-up order, for the preview page and the tests.
 * Shopify's own engine is not available outside Shopify: this uses liquidjs with the few Shopify filters
 * the templates call. A filter that is not declared here makes the render fail, on purpose.
 */
export type ShopifySampleCase = "h48" | "express" | "standard" | "mixed";

const IMAGE = "//cdn.shopify.com/s/files/1/0675/8324/6625/files/img01_d279e7d9-01d0-401c-9304-02cc14d25b17.webp?v=1782307913";
const FIRST_NAME: Record<MailLanguage, string> = { fr: "Camille", de: "Lena", en: "Alex" };

type SampleLine = {
  title: string;
  quantity: number;
  final_line_price: number;
  image: string | null;
  product: { title: string };
  variant: { title: string; metafields: { custom: { delivery_48h: string | null } } };
  properties: Array<[string, string]>;
};

function pairLine(promise: "h48" | "express" | "standard", cents: number): SampleLine {
  const properties: Record<typeof promise, Array<[string, string]>> = {
    h48: [
      ["Mode d'expédition", "Livraison express 48H"],
      ["_estimation_livraison", "48H"],
      ["_delivery", "express"],
      ["_express_price", String(cents)],
    ],
    express: [
      ["Mode d'expédition", "Livraison express 2 à 5 jours ouvrés"],
      ["_estimation_livraison", "2 à 5 jours ouvrés"],
      ["_delivery", "express"],
      ["_express_price", String(cents)],
    ],
    standard: [
      ["Mode d'expédition", "Standard"],
      ["_delivery", "standard"],
      ["_express_price", ""],
    ],
  };
  return {
    title: "Nike Dunk Low Reverse Panda - 42",
    quantity: 1,
    final_line_price: cents,
    image: IMAGE,
    product: { title: "Nike Dunk Low Reverse Panda" },
    variant: { title: "42", metafields: { custom: { delivery_48h: promise === "h48" ? "true" : "false" } } },
    properties: properties[promise],
  };
}

const HOODIE: SampleLine = {
  title: "Fear of God Essentials Fleece Hoodie - M",
  quantity: 1,
  final_line_price: 20900,
  image: IMAGE,
  product: { title: "Fear of God Essentials Fleece Hoodie" },
  variant: { title: "M", metafields: { custom: { delivery_48h: "true" } } },
  properties: [
    ["Mode d'expédition", "Livraison express 48H"],
    ["_estimation_livraison", "48H"],
    ["_delivery", "express"],
  ],
};

/** The shop's add-on line: no delivery property, no size. Shopify translates line titles itself. */
const PROTECTION_TITLE: Record<MailLanguage, string> = { fr: "Protection du colis", de: "Paketschutz", en: "Parcel protection" };

function protectionLine(lang: MailLanguage): SampleLine {
  return {
    title: PROTECTION_TITLE[lang],
    quantity: 1,
    final_line_price: 490,
    image: null,
    product: { title: PROTECTION_TITLE[lang] },
    variant: { title: "Default Title", metafields: { custom: { delivery_48h: null } } },
    properties: [],
  };
}

function sampleLines(kind: ShopifySampleCase, lang: MailLanguage): SampleLine[] {
  if (kind === "mixed") return [HOODIE, pairLine("standard", 14900), protectionLine(lang)];
  return [pairLine(kind, kind === "standard" ? 14900 : 16900)];
}

export function shopifySampleData(kind: ShopifySampleCase, lang: MailLanguage, brand: MailBrand = mailBrand()) {
  const lines = sampleLines(kind, lang);
  const subtotal = lines.reduce((sum, l) => sum + l.final_line_price * l.quantity, 0);
  const address = {
    first_name: FIRST_NAME[lang],
    last_name: "Exemple",
    address1: "Rue de l'Exemple 12",
    zip: "1003",
    city: "Lausanne",
    country: lang === "de" ? "Schweiz" : lang === "en" ? "Switzerland" : "Suisse",
  };
  return {
    shop: { name: brand.name, url: brand.homeUrl, email: brand.supportEmail || "contact@example.com" },
    name: "#8123",
    customer: { first_name: FIRST_NAME[lang] },
    shipping_address: address,
    billing_address: address,
    requires_shipping: true,
    order_status_url: `${brand.homeUrl}/orders/apercu`,
    subtotal_line_items: lines,
    line_items: lines,
    subtotal_price: subtotal,
    shipping_price: 0,
    total_discounts: 0,
    total_price: subtotal,
    financial_status: "refunded",
    transactions: [{ status: "success", kind: "sale", gateway: "shopify_payments", gateway_display_name: "Visa" }],
    fulfillment: {
      tracking_company: lang === "fr" ? "La Poste Suisse" : lang === "de" ? "Die Schweizerische Post" : "Swiss Post",
      tracking_numbers: ["99.60.123456.12345678"],
      tracking_urls: ["https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.60.123456.12345678"],
      fulfillment_line_items: lines.filter((l) => l.image).map((l) => ({ line_item: l, quantity: l.quantity })),
    },
    amount: lines[0].final_line_price,
    refund_line_items: [{ line_item: lines[0], quantity: 1 }],
  };
}

let engine: Liquid | null = null;

function liquid(): Liquid {
  if (engine) return engine;
  const e = new Liquid({ strictFilters: true, strictVariables: false });
  const chf = (cents: unknown) => `CHF ${(Number(cents) / 100).toFixed(2)}`;
  e.registerFilter("money", chf);
  e.registerFilter("money_with_currency", chf);
  // Shopify inserts the size before the extension; the preview keeps the address as it is.
  e.registerFilter("img_url", (image: unknown) => String(image || ""));
  e.registerFilter("format_address", (a: Record<string, string> | null) =>
    a ? [`${a.first_name} ${a.last_name}`, a.address1, `${a.zip} ${a.city}`, a.country].join("<br/>") : ""
  );
  engine = e;
  return e;
}

export function renderShopifyTemplate(source: string, data: Record<string, unknown>): string {
  return liquid().parseAndRenderSync(source, data);
}

function htmlToText(html: string): string {
  return html
    .replace(/<(style|title)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<div style="display:none[\s\S]*?<\/div>/i, " ")
    .replace(/<\/(div|p|tr|table)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&middot;/g, "·")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l, i, all) => l || (i > 0 && all[i - 1].trim()))
    .join("\n")
    .trim();
}

/** A notification as the customer would see it, with the sample order. */
export function previewShopifyNotification(
  id: ShopifyNotificationId,
  lang: MailLanguage,
  kind: ShopifySampleCase = "standard",
  brand: MailBrand = mailBrand()
): { subject: string; html: string; text: string } {
  const n = shopifyNotification(id, lang, brand);
  const data = shopifySampleData(kind, lang, brand);
  const html = renderShopifyTemplate(n.body, data);
  return { subject: renderShopifyTemplate(n.subject, data), html, text: htmlToText(html) };
}
