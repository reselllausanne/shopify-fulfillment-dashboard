import type { MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import { greeting, money, teamSignature } from "@/app/lib/mailer/templates/copy";
import { renderMail, type MailDoc, type RenderedMail } from "@/app/lib/mailer/templates/mailLayout";

/**
 * "Item could not be sourced": the customer chooses between a refund and store credit with a bonus.
 * Sent by hand (scripts/send-unavailable-mail.ts). Cancels and refunds nothing by itself: the answer decides.
 */
export type UnavailableMailInput = {
  lang: MailLanguage;
  name: string;
  orderName: string;
  product: string;
  size: string;
  saleChf: number;
  creditPct: number;
};

export function buildUnavailableDoc(input: UnavailableMailInput, brand: MailBrand = mailBrand()): MailDoc {
  const { lang, orderName, product, size, saleChf, creditPct } = input;
  const refund = money(saleChf);
  const credit = money(Math.round(saleChf * (1 + creditPct / 100) * 100) / 100);
  const copy =
    lang === "de"
      ? {
          subject: `Bestellung ${orderName} — Artikel nicht lieferbar`,
          headline: "Wir konnten Ihren Artikel nicht beschaffen",
          lead: `Trotz intensiver Suche konnten wir ${product} (Grösse ${size}) nicht beschaffen.`,
          body: [
            "Wir müssen diese Bestellung daher stornieren und bitten Sie um Entschuldigung.",
            `Sie haben die Wahl: Rückerstattung auf Ihr ursprüngliches Zahlungsmittel (${refund}) oder ein Shop-Guthaben mit ${creditPct} % Bonus (${credit}).`,
            "Antworten Sie einfach auf diese E-Mail mit Ihrer Wahl, wir kümmern uns sofort darum.",
          ],
        }
      : lang === "en"
        ? {
            subject: `Order ${orderName} — item unavailable`,
            headline: "We could not source your item",
            lead: `Despite our best efforts we could not source ${product} (size ${size}).`,
            body: [
              "We therefore have to cancel this order, and we apologise.",
              `You can choose a refund to your original payment method (${refund}) or store credit with a ${creditPct}% bonus (${credit}).`,
              "Just reply to this email with your choice and we will take care of it right away.",
            ],
          }
        : {
            subject: `Commande ${orderName} — article introuvable`,
            headline: "Nous n'avons pas trouvé votre article",
            lead: `Malgré nos recherches, nous n'avons pas pu obtenir ${product} (taille ${size}).`,
            body: [
              "Nous devons donc annuler cette commande et nous vous présentons nos excuses.",
              `Vous avez le choix : un remboursement sur votre moyen de paiement d'origine (${refund}) ou un crédit boutique majoré de ${creditPct} % (${credit}).`,
              "Répondez simplement à cet e-mail avec votre choix, nous nous en occupons tout de suite.",
            ],
          };
  return {
    lang,
    subject: copy.subject,
    preheader: copy.lead,
    orderName,
    greeting: greeting(input.name, lang),
    headline: copy.headline,
    lead: copy.lead,
    paragraphs: copy.body,
    signature: teamSignature(brand.name, lang),
  };
}

export function buildUnavailableMail(input: UnavailableMailInput, brand: MailBrand = mailBrand()): RenderedMail {
  return renderMail(buildUnavailableDoc(input, brand), brand);
}
