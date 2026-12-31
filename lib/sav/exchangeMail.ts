import type { MailLanguage } from "@/app/lib/mailer/language";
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

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function lines(f: ExchangeMailFacts, lang: MailLanguage): { subject: string; hello: string; body: string[]; sign: string } {
  const { split, currency } = f;
  if (lang === "de") {
    const money = split.due > 0 && split.offered > 0
      ? `Für die neue Grösse bleiben ${amt(split.due, currency)} zu bezahlen. Die Rechnung erhalten Sie per E-Mail, sobald das zurückgesendete Paar bei uns geprüft wurde; wir bestellen die neue Grösse nach der Zahlung.`
      : split.due > 0
      ? `Die neue Grösse kostet ${amt(split.due, currency)} mehr als Ihr Paar. Die Rechnung für diesen Aufpreis erhalten Sie per E-Mail, sobald das zurückgesendete Paar bei uns geprüft wurde; wir bestellen die neue Grösse nach der Zahlung. Möchten Sie den Aufpreis nicht bezahlen, antworten Sie einfach auf diese E-Mail: Wir bieten Ihnen dann einen Shop-Gutschein oder eine Rückerstattung an.`
      : split.offered > 0
        ? `Die neue Grösse ist teurer: Die Differenz von ${amt(split.offered, currency)} schenken wir Ihnen.`
        : split.credit > 0
          ? `Die neue Grösse ist günstiger: ${amt(split.credit, currency)} erhalten Sie nach der Prüfung des Paares zurück.`
          : `Der Umtausch ist kostenlos.`;
    return {
      subject: `Ihr Grössenumtausch – Bestellung ${f.orderName}`,
      hello: f.firstName ? `Guten Tag ${f.firstName}` : "Guten Tag",
      body: [
        `Ihr Umtausch ist erfasst: ${f.product}, Grösse ${f.newSize}${f.oldSize ? ` anstelle von Grösse ${f.oldSize}` : ""}.`,
        money,
        `Bitte senden Sie uns das Paar mit dem Rücksendeetikett zurück${f.newLabelSent ? ", das Sie in einer separaten E-Mail erhalten" : ", das Sie bereits erhalten haben"}. Sobald es bei uns eingetroffen und geprüft ist, bestellen wir die neue Grösse und Sie erhalten die Sendungsverfolgung per E-Mail.`,
      ],
      sign: "Ihr Team von Resell Lausanne",
    };
  }
  if (lang === "en") {
    const money = split.due > 0 && split.offered > 0
      ? `For the new size, you have ${amt(split.due, currency)} left to pay. You will get the invoice by email as soon as the returned pair has been checked; we order the new size once it is paid.`
      : split.due > 0
      ? `The new size costs ${amt(split.due, currency)} more than your pair. You will get the invoice for this difference by email as soon as the returned pair has been checked; we order the new size once it is paid. If you would rather not pay it, just reply to this email and we will offer you store credit or a refund instead.`
      : split.offered > 0
        ? `The new size costs more: the difference of ${amt(split.offered, currency)} is on us.`
        : split.credit > 0
          ? `The new size is cheaper: ${amt(split.credit, currency)} will be given back to you once the pair is checked.`
          : `The exchange is free of charge.`;
    return {
      subject: `Your size exchange – order ${f.orderName}`,
      hello: f.firstName ? `Hello ${f.firstName}` : "Hello",
      body: [
        `Your exchange is recorded: ${f.product}, size ${f.newSize}${f.oldSize ? ` instead of size ${f.oldSize}` : ""}.`,
        money,
        `Please send the pair back with the return label${f.newLabelSent ? " you receive in a separate email" : " you already received"}. As soon as it has arrived and been checked, we order the new size and you get the tracking by email.`,
      ],
      sign: "The Resell Lausanne team",
    };
  }
  const money = split.due > 0 && split.offered > 0
    ? `Pour la nouvelle taille, il vous reste ${amt(split.due, currency)} à payer. Vous recevrez la facture par mail dès que la paire renvoyée aura été contrôlée chez nous ; nous commanderons la nouvelle taille après son paiement.`
    : split.due > 0
    ? `La nouvelle taille coûte ${amt(split.due, currency)} de plus que votre paire. Vous recevrez la facture de ce supplément par mail dès que la paire renvoyée aura été contrôlée chez nous ; nous commanderons la nouvelle taille après son paiement. Si vous préférez ne pas payer ce supplément, répondez simplement à ce mail : nous vous proposerons un crédit boutique ou un remboursement.`
    : split.offered > 0
      ? `La nouvelle taille coûte plus cher : nous vous offrons la différence de ${amt(split.offered, currency)}.`
      : split.credit > 0
        ? `La nouvelle taille est moins chère : ${amt(split.credit, currency)} vous seront rendus après le contrôle de la paire.`
        : `L'échange est sans frais.`;
  return {
    subject: `Votre échange de taille – commande ${f.orderName}`,
    hello: f.firstName ? `Bonjour ${f.firstName}` : "Bonjour",
    body: [
      `Votre échange est enregistré : ${f.product}, taille ${f.newSize}${f.oldSize ? ` à la place de la taille ${f.oldSize}` : ""}.`,
      money,
      `Renvoyez-nous la paire avec l'étiquette de retour${f.newLabelSent ? " que vous recevez par un mail séparé" : " que vous avez déjà reçue"}. Dès qu'elle est arrivée et contrôlée chez nous, nous commandons la nouvelle taille et vous recevez le suivi par mail.`,
    ],
    sign: "L'équipe Resell Lausanne",
  };
}

export function buildExchangeMail(f: ExchangeMailFacts, lang: MailLanguage): ExchangeMail {
  const l = lines(f, lang);
  const textBody = [`${l.hello},`, "", ...l.body.flatMap((p) => [p, ""]), l.sign].join("\n");
  const htmlBody = `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a;max-width:560px">
<p>${esc(l.hello)},</p>
${l.body.map((p) => `<p>${esc(p)}</p>`).join("\n")}
<p>${esc(l.sign)}</p>
</div>`;
  return { subject: l.subject, textBody, htmlBody };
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
