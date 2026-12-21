import type { MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand } from "@/app/lib/mailer/templates/brand";
import { greeting, teamSignature } from "@/app/lib/mailer/templates/copy";
import { renderMail } from "@/app/lib/mailer/templates/mailLayout";
import type { ExchangeSplit } from "@/shopify/returns/exchangeOffer";

/**
 * The one mail the customer gets when the SAV turns a return into a size exchange (rule of 2026-12-21): what was
 * recorded, who pays the difference, and what happens next. The SAV writes nothing: the price difference is said here.
 */

export type ExchangeMailFacts = {
  orderName: string;
  firstName: string | null;
  product: string;
  oldSize: string | null;
  newSize: string;
  split: ExchangeSplit;
  currency: string;
  /** True: a prepaid label was just mailed by Shopify. False: the customer keeps the label already received. */
  newLabelSent: boolean;
};

export type ExchangeMail = { subject: string; textBody: string; htmlBody: string };

const amt = (n: number, currency: string) => `${currency} ${n.toFixed(2)}`;

function lines(f: ExchangeMailFacts, lang: MailLanguage): { subject: string; headline: string; body: string[] } {
  const { split, currency } = f;
  if (lang === "de") {
    const money = split.due > 0
      ? `Die neue Grösse kostet ${amt(split.due, currency)} mehr als Ihr Artikel. Die Rechnung für diesen Aufpreis erhalten Sie per E-Mail, sobald der zurückgesendete Artikel bei uns geprüft wurde; wir bestellen die neue Grösse nach der Zahlung. Möchten Sie den Aufpreis nicht bezahlen, antworten Sie einfach auf diese E-Mail: Wir bieten Ihnen dann einen Shop-Gutschein oder eine Rückerstattung an.`
      : split.offered > 0
        ? `Die neue Grösse ist etwas teurer: Die Differenz von ${amt(split.offered, currency)} schenken wir Ihnen.`
        : split.credit > 0
          ? `Die neue Grösse ist günstiger: ${amt(split.credit, currency)} erhalten Sie nach der Prüfung des Artikels zurück.`
          : `Der Umtausch ist kostenlos.`;
    return {
      subject: `Ihr Grössenumtausch – Bestellung ${f.orderName}`,
      headline: "Ihr Umtausch ist erfasst",
      body: [
        `${f.product}, Grösse ${f.newSize}${f.oldSize ? ` anstelle von Grösse ${f.oldSize}` : ""}.`,
        money,
        `Bitte senden Sie uns den Artikel mit dem Rücksendeetikett zurück${f.newLabelSent ? ", das Sie in einer separaten E-Mail erhalten" : ", das Sie bereits erhalten haben"}. Sobald er bei uns eingetroffen und geprüft ist, bestellen wir die neue Grösse und Sie erhalten die Sendungsverfolgung per E-Mail.`,
      ],
    };
  }
  if (lang === "en") {
    const money = split.due > 0
      ? `The new size costs ${amt(split.due, currency)} more than your item. You will get the invoice for this difference by email as soon as the returned item has been checked; we order the new size once it is paid. If you would rather not pay it, just reply to this email and we will offer you store credit or a refund instead.`
      : split.offered > 0
        ? `The new size costs a little more: the difference of ${amt(split.offered, currency)} is on us.`
        : split.credit > 0
          ? `The new size is cheaper: ${amt(split.credit, currency)} will be given back to you once the item is checked.`
          : `The exchange is free of charge.`;
    return {
      subject: `Your size exchange – order ${f.orderName}`,
      headline: "Your exchange is recorded",
      body: [
        `${f.product}, size ${f.newSize}${f.oldSize ? ` instead of size ${f.oldSize}` : ""}.`,
        money,
        `Please send the item back with the return label${f.newLabelSent ? " you receive in a separate email" : " you already received"}. As soon as it has arrived and been checked, we order the new size and you get the tracking by email.`,
      ],
    };
  }
  const money = split.due > 0
    ? `La nouvelle taille coûte ${amt(split.due, currency)} de plus que votre article. Vous recevrez la facture de ce supplément par mail dès que l'article renvoyé aura été contrôlé chez nous ; nous commanderons la nouvelle taille après son paiement. Si vous préférez ne pas payer ce supplément, répondez simplement à ce mail : nous vous proposerons un crédit boutique ou un remboursement.`
    : split.offered > 0
      ? `La nouvelle taille coûte un peu plus cher : nous vous offrons la différence de ${amt(split.offered, currency)}.`
      : split.credit > 0
        ? `La nouvelle taille est moins chère : ${amt(split.credit, currency)} vous seront rendus après le contrôle de l'article.`
        : `L'échange est sans frais.`;
  return {
    subject: `Votre échange de taille – commande ${f.orderName}`,
    headline: "Votre échange est enregistré",
    body: [
      `${f.product}, taille ${f.newSize}${f.oldSize ? ` à la place de la taille ${f.oldSize}` : ""}.`,
      money,
      `Renvoyez-nous l'article avec l'étiquette de retour${f.newLabelSent ? " que vous recevez par un mail séparé" : " que vous avez déjà reçue"}. Dès qu'il est arrivé et contrôlé chez nous, nous commandons la nouvelle taille et vous recevez le suivi par mail.`,
    ],
  };
}

export function buildExchangeMail(f: ExchangeMailFacts, lang: MailLanguage): ExchangeMail {
  const l = lines(f, lang);
  const [summary, ...rest] = l.body;
  const brand = mailBrand();
  const mail = renderMail(
    {
      lang,
      subject: l.subject,
      preheader: summary,
      orderName: f.orderName,
      greeting: greeting(f.firstName, lang),
      headline: l.headline,
      lead: summary,
      paragraphs: rest,
      signature: teamSignature(brand.name, lang),
    },
    brand
  );
  return { subject: mail.subject, textBody: mail.text, htmlBody: mail.html };
}

export type ExchangeMailSender = (to: string, mail: ExchangeMail) => Promise<{ sent: boolean; reason?: string }>;

/** The shop mailer (Postmark). POSTMARK_OVERRIDE_TO still applies: test setups never reach a real customer. */
export const sendExchangeMailWithShopMailer: ExchangeMailSender = async (to, mail) => {
  try {
    const { getMailer } = await import("@/app/lib/mailer");
    const r = await getMailer().sendRawEmail({ to, subject: mail.subject, textBody: mail.textBody, htmlBody: mail.htmlBody });
    return r.ok ? { sent: true } : { sent: false, reason: r.skipped ? "mailer not configured" : r.error ?? "refused" };
  } catch (err) {
    return { sent: false, reason: (err as Error).message };
  }
};
