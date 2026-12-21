import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand } from "@/app/lib/mailer/templates/brand";
import { shopifyDistFiles } from "@/shopify/notifications/dist-files";
import { previewShopifyNotification, renderShopifyTemplate, shopifySampleData } from "@/shopify/notifications/preview";
import { SHOPIFY_NOTIFICATION_IDS, allShopifyNotifications, shopifyNotification } from "@/shopify/notifications/source";

const LANGS: MailLanguage[] = ["fr", "de", "en"];
const brand = mailBrand({});

describe("Shopify notification templates", () => {
  it("every template renders in the three languages, with nothing left unrendered", () => {
    for (const id of SHOPIFY_NOTIFICATION_IDS) {
      for (const lang of LANGS) {
        const mail = previewShopifyNotification(id, lang, "mixed", brand);
        expect(mail.subject, `${id} ${lang}`).toContain("#8123");
        expect(mail.html).not.toMatch(/\{\{|\{%|%\}|\}\}/);
        expect(mail.html).not.toMatch(/undefined|null|NaN|\[object/);
        expect(mail.html.toLowerCase()).not.toContain("stockx");
        expect(mail.html).toContain("Chemin de Bas de Plan 6");
      }
    }
  });

  it("order confirmation names the promise of each line: 48 h, Express, standard", () => {
    const html = (kind: "h48" | "express" | "standard" | "mixed", lang: MailLanguage = "fr") =>
      previewShopifyNotification("order-confirmation", lang, kind, brand).html;
    expect(html("h48")).toContain("Express 48 h</strong>");
    expect(html("h48")).toContain("en stock dans notre entrepôt");
    expect(html("h48")).not.toContain("2 à 5 jours");
    expect(html("express")).toContain("Express, 2 à 5 jours ouvrés</strong>");
    expect(html("express")).not.toContain("48 h");
    expect(html("standard")).toContain("Standard</strong>");
    expect(html("standard")).toContain("dès qu'elle est connue");
    expect(html("standard", "de")).toContain("Standard</strong>");
    expect(html("h48", "de")).toContain("Express 48 h</strong>");
    expect(html("h48", "en")).toContain("Express 48h</strong>");
  });

  it("48 h only: warehouse steps; a line bought for the customer: seller and authenticity steps", () => {
    const stock = previewShopifyNotification("order-confirmation", "fr", "h48", brand).html;
    expect(stock).toContain("Nous préparons votre commande.");
    expect(stock).not.toContain("vendeur vérifié");
    const mixed = previewShopifyNotification("order-confirmation", "fr", "mixed", brand).html;
    expect(mixed).toContain("vendeur vérifié");
    expect(mixed).toContain("colis séparés");
    // The parcel-protection line carries no delivery property: listed, without a delivery label.
    expect(mixed).toContain("Protection du colis");
    expect(mixed.match(/Livraison : <strong/g)?.length).toBe(2);
    expect(mixed).not.toContain("Default Title");
  });

  it("the 48 h flag of the variant only decides when the line says express and nothing more", () => {
    const n = shopifyNotification("order-confirmation", "fr", brand);
    const data = shopifySampleData("standard", "fr", brand);
    const line = data.subtotal_line_items[0];
    const render = (properties: Array<[string, string]>, flag: string) => {
      line.properties = properties;
      line.variant.metafields.custom.delivery_48h = flag;
      return renderShopifyTemplate(n.body, data);
    };
    expect(render([["_delivery", "express"]], "true")).toContain("Express 48 h</strong>");
    expect(render([["_delivery", "express"]], "false")).toContain("Express, 2 à 5 jours ouvrés</strong>");
    expect(render([["_delivery", "express"], ["_estimation_livraison", "2 à 5 jours ouvrés"]], "true")).toContain(
      "Express, 2 à 5 jours ouvrés</strong>"
    );
    expect(render([["_delivery", "standard"]], "true")).toContain("Standard</strong>");
    expect(render([["Mode d'expédition", "Express 48h"], ["_delivery", "express"]], "false")).toContain("Express 48 h</strong>");
    expect(render([], "true")).not.toContain("Livraison : <strong");
  });

  it("a standard window is only stated once the shop has given one", () => {
    const withDays = previewShopifyNotification("order-confirmation", "fr", "standard", { ...brand, standardDays: [7, 12] }).html;
    expect(withDays).toContain("livraison estimée en 7 à 12 jours ouvrés");
    expect(mailBrand({ BRAND_STANDARD_DAYS: "7-12" }).standardDays).toEqual([7, 12]);
    expect(mailBrand({ BRAND_STANDARD_DAYS: "bientôt" }).standardDays).toBeNull();
    expect(brand.standardDays).toBeNull();
  });

  it("shipping mails give the tracking number and link; refund and cancellation give the money facts", () => {
    const shipped = previewShopifyNotification("shipping-confirmation", "fr", "standard", brand).html;
    expect(shipped).toContain("99.60.123456.12345678");
    expect(shipped).toContain("https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.60.123456.12345678");
    const refund = previewShopifyNotification("order-refund", "de", "standard", brand);
    expect(refund.subject).toContain("CHF 149.00");
    expect(refund.html).toContain("bis zu 10 Werktage");
    expect(previewShopifyNotification("order-canceled", "en", "standard", brand).html).toContain("within 10 working days");
  });

  it("no promotion and formal address in every template", () => {
    for (const n of allShopifyNotifications(brand)) {
      expect(n.body).not.toMatch(/discount_code|promo|-\s?\d+\s?%/i);
      const words = new Set(n.body.toLowerCase().split(/[^\p{L}]+/u));
      const informal = n.lang === "fr" ? ["tu", "ton", "ta", "tes", "toi"] : n.lang === "de" ? ["du", "dein", "deine", "dir", "dich"] : [];
      for (const word of informal) expect(words.has(word), `${n.id} ${n.lang} "${word}"`).toBe(false);
    }
  });

  it("the files to paste (shopify/notifications/dist) match the source", () => {
    for (const file of shopifyDistFiles()) {
      const onDisk = readFileSync(path.join(process.cwd(), "shopify", "notifications", "dist", file.name), "utf8");
      expect(onDisk, `${file.name}: run npm run mails:shopify`).toBe(file.content);
    }
  });
});
