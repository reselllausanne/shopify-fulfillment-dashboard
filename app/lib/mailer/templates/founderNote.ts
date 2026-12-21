import type { MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import { greeting } from "@/app/lib/mailer/templates/copy";
import { renderMail, type MailDoc, type RenderedMail } from "@/app/lib/mailer/templates/mailLayout";

/**
 * A short written note from the founder, once, after a customer's first order. No offer, no product:
 * a thank-you and an open door. Replies land in the support inbox.
 */
export type FounderNoteInput = {
  lang: MailLanguage;
  firstName: string | null;
  orderName: string;
};

export function buildFounderNoteDoc(input: FounderNoteInput, brand: MailBrand = mailBrand()): MailDoc {
  const { lang, orderName } = input;
  const who = brand.founderName;
  const copy =
    lang === "de"
      ? {
          subject: `Ein Wort von ${who}, Gründer von ${brand.name}`,
          body: [
            `ich bin ${who}, der Gründer von ${brand.name}. Ihre Bestellung ${orderName} ist Ihre erste bei uns: vielen Dank für Ihr Vertrauen.`,
            "Jeder Artikel wird geprüft, bevor er an Sie verschickt wird, und Sie erhalten bei jedem Schritt eine E-Mail, bis zum Versand.",
            "Haben Sie eine Frage zu Ihrer Bestellung oder zu einer Grösse? Antworten Sie direkt auf diese Nachricht, sie kommt bei uns an.",
          ],
          sign: `${who}\nGründer, ${brand.name}`,
          why: "Sie erhalten diese Nachricht, weil Sie bei uns bestellt haben.",
        }
      : lang === "en"
        ? {
            subject: `A word from ${who}, founder of ${brand.name}`,
            body: [
              `I am ${who}, the founder of ${brand.name}. Order ${orderName} is your first with us: thank you for your trust.`,
              "Every item is checked before it is sent to you, and you get an email at each step, up to shipping.",
              "A question about your order or about a size? Reply directly to this message, it reaches us.",
            ],
            sign: `${who}\nFounder, ${brand.name}`,
            why: "You are receiving this message because you placed an order with us.",
          }
        : {
            subject: `Un mot de ${who}, fondateur de ${brand.name}`,
            body: [
              `Je suis ${who}, le fondateur de ${brand.name}. Votre commande ${orderName} est votre première chez nous : merci de votre confiance.`,
              "Chaque article est contrôlé avant de vous être envoyé, et vous recevez un e-mail à chaque étape, jusqu'à l'expédition.",
              "Une question sur votre commande ou sur une taille ? Répondez directement à ce message, il arrive chez nous.",
            ],
            sign: `${who}\nFondateur, ${brand.name}`,
            why: "Vous recevez ce message parce que vous avez commandé chez nous.",
          };
  return {
    lang,
    subject: copy.subject,
    preheader: copy.body[0],
    greeting: greeting(input.firstName, lang),
    headline: copy.subject,
    paragraphs: copy.body,
    signature: copy.sign,
    footnote: copy.why,
    plain: true,
  };
}

export function buildFounderNoteMail(input: FounderNoteInput, brand: MailBrand = mailBrand()): RenderedMail {
  return renderMail(buildFounderNoteDoc(input, brand), brand);
}
