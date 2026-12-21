import type { MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import { chromeCopy, greeting, money } from "@/app/lib/mailer/templates/copy";
import { renderMail, type MailDoc, type RenderedMail } from "@/app/lib/mailer/templates/mailLayout";

/**
 * One mail per refund reason, so the customer reads why the money moves and where it goes.
 * (The "no seller found" refund has its own mail in lib/stockxDelayRebuy/narratives.ts.)
 * Each one states the amount, the payment method and how long the bank can take.
 */
export type RefundMailKind =
  /** Return received and checked, money back on the original payment method. */
  | "RETURN_REFUNDED"
  /** Return received and checked, paid back as store credit. */
  | "RETURN_STORE_CREDIT"
  /** Order cancelled because the customer asked. */
  | "CUSTOMER_CANCEL"
  /** Order delivered later than announced: a partial refund as a gesture, the order stays as it is. */
  | "LATE_GESTURE";

export type RefundMailInput = {
  kind: RefundMailKind;
  lang: MailLanguage;
  firstName: string | null;
  orderName: string;
  amount: number;
  currency?: string;
  /** Product concerned, when the refund is about one line. */
  product?: string | null;
};

type Copy = { subject: string; headline: string; lead: string; label: string; body: string; bank: boolean };

function copyFor(kind: RefundMailKind, lang: MailLanguage, order: string, m: string): Copy {
  if (lang === "de") {
    switch (kind) {
      case "RETURN_REFUNDED":
        return {
          subject: `Bestellung ${order} — Ihre Rücksendung ist zurückerstattet`,
          headline: "Ihre Rücksendung ist zurückerstattet",
          lead: "Wir haben Ihre Rücksendung erhalten und geprüft.",
          label: "Rückerstattung",
          body: `Wir haben Ihnen ${m} auf Ihr ursprüngliches Zahlungsmittel zurückerstattet.`,
          bank: true,
        };
      case "RETURN_STORE_CREDIT":
        return {
          subject: `Bestellung ${order} — Ihr Shop-Guthaben ist verfügbar`,
          headline: "Ihr Shop-Guthaben ist verfügbar",
          lead: "Wir haben Ihre Rücksendung erhalten und geprüft.",
          label: "Shop-Guthaben",
          body: `Ihrem Kundenkonto wurden ${m} gutgeschrieben. Melden Sie sich bei der Bezahlung mit dieser E-Mail-Adresse an, um das Guthaben einzulösen.`,
          bank: false,
        };
      case "CUSTOMER_CANCEL":
        return {
          subject: `Bestellung ${order} — storniert und zurückerstattet`,
          headline: "Ihre Bestellung ist storniert",
          lead: "Wie gewünscht haben wir Ihre Bestellung storniert.",
          label: "Rückerstattung",
          body: `Wir haben Ihnen ${m} auf Ihr ursprüngliches Zahlungsmittel zurückerstattet.`,
          bank: true,
        };
      case "LATE_GESTURE":
        return {
          subject: `Bestellung ${order} — eine Rückerstattung für die Verspätung`,
          headline: "Eine Rückerstattung für die Verspätung",
          lead: "Ihre Bestellung kam später an als angekündigt. Dafür entschuldigen wir uns.",
          label: "Rückerstattung",
          body: `Wir haben Ihnen ${m} auf Ihr ursprüngliches Zahlungsmittel zurückerstattet. Ihre Bestellung bleibt unverändert.`,
          bank: true,
        };
    }
  }
  if (lang === "en") {
    switch (kind) {
      case "RETURN_REFUNDED":
        return {
          subject: `Order ${order} — your return has been refunded`,
          headline: "Your return has been refunded",
          lead: "We received and checked your return.",
          label: "Refund",
          body: `We refunded ${m} to your original payment method.`,
          bank: true,
        };
      case "RETURN_STORE_CREDIT":
        return {
          subject: `Order ${order} — your store credit is available`,
          headline: "Your store credit is available",
          lead: "We received and checked your return.",
          label: "Store credit",
          body: `${m} has been added to your customer account. Sign in with this email address at checkout to use it.`,
          bank: false,
        };
      case "CUSTOMER_CANCEL":
        return {
          subject: `Order ${order} — cancelled and refunded`,
          headline: "Your order is cancelled",
          lead: "As you asked, we cancelled your order.",
          label: "Refund",
          body: `We refunded ${m} to your original payment method.`,
          bank: true,
        };
      case "LATE_GESTURE":
        return {
          subject: `Order ${order} — a refund for the delay`,
          headline: "A refund for the delay",
          lead: "Your order arrived later than announced. We apologise.",
          label: "Refund",
          body: `We refunded ${m} to your original payment method. Your order stays as it is.`,
          bank: true,
        };
    }
  }
  switch (kind) {
    case "RETURN_REFUNDED":
      return {
        subject: `Commande ${order} — votre retour est remboursé`,
        headline: "Votre retour est remboursé",
        lead: "Nous avons bien reçu et contrôlé votre retour.",
        label: "Remboursement",
        body: `Nous vous avons remboursé ${m} sur votre moyen de paiement d'origine.`,
        bank: true,
      };
    case "RETURN_STORE_CREDIT":
      return {
        subject: `Commande ${order} — votre crédit boutique est disponible`,
        headline: "Votre crédit boutique est disponible",
        lead: "Nous avons bien reçu et contrôlé votre retour.",
        label: "Crédit boutique",
        body: `${m} ont été ajoutés à votre compte client. Connectez-vous avec cette adresse e-mail au moment du paiement pour les utiliser.`,
        bank: false,
      };
    case "CUSTOMER_CANCEL":
      return {
        subject: `Commande ${order} — annulée et remboursée`,
        headline: "Votre commande est annulée",
        lead: "Comme vous l'avez demandé, nous avons annulé votre commande.",
        label: "Remboursement",
        body: `Nous vous avons remboursé ${m} sur votre moyen de paiement d'origine.`,
        bank: true,
      };
    case "LATE_GESTURE":
      return {
        subject: `Commande ${order} — un remboursement pour le retard`,
        headline: "Un remboursement pour le retard",
        lead: "Votre commande est arrivée plus tard qu'annoncé. Nous vous présentons nos excuses.",
        label: "Remboursement",
        body: `Nous vous avons remboursé ${m} sur votre moyen de paiement d'origine. Votre commande reste inchangée.`,
        bank: true,
      };
  }
}

const BANK: Record<MailLanguage, { hint: string; next: string[] }> = {
  fr: {
    hint: "jusqu'à 10 jours ouvrés selon votre banque",
    next: [
      "Vous n'avez rien à faire.",
      "Selon votre banque, le montant apparaît sur votre moyen de paiement d'origine sous 10 jours ouvrés au plus.",
    ],
  },
  de: {
    hint: "bis zu 10 Werktage, je nach Bank",
    next: [
      "Sie müssen nichts tun.",
      "Je nach Bank erscheint der Betrag innerhalb von höchstens 10 Werktagen auf Ihrem Zahlungsmittel.",
    ],
  },
  en: {
    hint: "up to 10 working days, depending on your bank",
    next: [
      "You do not need to do anything.",
      "Depending on your bank, the amount reaches your payment method within 10 working days at most.",
    ],
  },
};

export function buildRefundDoc(input: RefundMailInput, _brand: MailBrand = mailBrand()): MailDoc {
  const { lang } = input;
  const amount = money(input.amount, input.currency ?? "CHF");
  const c = copyFor(input.kind, lang, input.orderName, amount);
  const bank = BANK[lang];
  return {
    lang,
    subject: c.subject,
    preheader: `${c.label} : ${amount}`,
    orderName: input.orderName,
    greeting: greeting(input.firstName, lang),
    headline: c.headline,
    lead: c.lead,
    band: { label: c.label, value: amount, hint: c.bank ? bank.hint : null },
    paragraphs: input.product ? [input.product, c.body] : [c.body],
    next: c.bank ? { title: chromeCopy(lang).nextTitle, lines: bank.next } : null,
  };
}

export function buildRefundMail(input: RefundMailInput, brand: MailBrand = mailBrand()): RenderedMail {
  return renderMail(buildRefundDoc(input, brand), brand);
}
