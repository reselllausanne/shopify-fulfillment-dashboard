import { DEFAULT_AFTER_DAYS } from "@/lib/unbuyableRefund/decide";
import { isEuCountry } from "./returnFees";
import { DEFAULT_SAV_POLICY, type Decision, type LineStage, type SavLine, type SavOrder, type SavPolicy } from "./rules";

/**
 * Reply drafts for the customer, in their language. Fixed wording (no generated text): what is said is
 * what the order facts show. Never a supplier name: "notre fournisseur", "approvisionnement" (playbook).
 * A draft is a starting point the person reads before sending.
 */

export type Lang = "fr" | "de" | "en";

export type ReplyKind =
  | "STATUS"
  | "DELAY_OFFER_CANCEL"
  | "CANCEL_CONFIRMED"
  | "REFUND_DONE"
  | "RETURN_HOW"
  | "RETURN_REFUNDED"
  | "RETURN_STORE_CREDIT"
  | "RETURN_TOO_LATE"
  | "SUPPLY_PROBLEM"
  | "ADDRESS_CHANGED"
  | "ADDRESS_TOO_LATE"
  | "CHECKING";

export const REPLY_LABELS: Record<ReplyKind, string> = {
  STATUS: "Où en est la commande",
  DELAY_OFFER_CANCEL: "Retard : excuses et proposition d'annulation",
  CANCEL_CONFIRMED: "Annulation confirmée",
  REFUND_DONE: "Remboursement fait",
  RETURN_HOW: "Comment faire un retour",
  RETURN_REFUNDED: "Retour remboursé sur la carte",
  RETURN_STORE_CREDIT: "Retour remboursé en avoir",
  RETURN_TOO_LATE: "Délai de retour dépassé",
  SUPPLY_PROBLEM: "Problème d'approvisionnement",
  ADDRESS_CHANGED: "Adresse modifiée",
  ADDRESS_TOO_LATE: "Adresse : colis déjà parti",
  CHECKING: "Nous vérifions et revenons vers vous",
};

const WAITING_TOO_LONG_MS = 7 * 86_400_000;
const BANK_DELAY: Record<Lang, string> = { fr: "3 à 5 jours ouvrés", de: "3 bis 5 Werktagen", en: "3 to 5 business days" };

const fmtDate = (iso: string | null | undefined, lang: Lang): string => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(lang === "fr" ? "fr-CH" : lang === "de" ? "de-CH" : "en-GB", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
};
const money = (amount: number, currency: string) => `${amount.toFixed(2)} ${currency}`;
const article = (l: SavLine) => `${l.title}${l.size ? ` (${l.size})` : ""}`;

const HELLO: Record<Lang, (name: string | null) => string> = {
  fr: (n) => `Bonjour${n ? ` ${n}` : ""},`,
  de: (n) => `Guten Tag${n ? ` ${n}` : ""},`,
  en: (n) => `Hello${n ? ` ${n}` : ""},`,
};
const BYE: Record<Lang, string> = {
  fr: "Meilleures salutations,\nL'équipe Resell Lausanne",
  de: "Freundliche Grüsse\nIhr Resell Lausanne Team",
  en: "Kind regards,\nThe Resell Lausanne team",
};

function statusLine(l: SavLine, lang: Lang): string {
  const a = article(l);
  const eta = fmtDate(l.etaEnd, lang);
  const track = l.trackingUrl || l.trackingNumber;
  switch (l.stage) {
    case "SHIPPED":
      return {
        // No full stop after the tracking link: mail programs would take it into the link.
        fr: `${a} : expédié le ${fmtDate(l.shippedAt, "fr")}${track ? `, suivi : ${track}` : "."}`,
        de: `${a}: am ${fmtDate(l.shippedAt, "de")} versendet${track ? `, Sendungsverfolgung: ${track}` : "."}`,
        en: `${a}: shipped on ${fmtDate(l.shippedAt, "en")}${track ? `, tracking: ${track}` : "."}`,
      }[lang];
    case "ARRIVED":
      return {
        fr: `${a} : arrivé chez nous, il part après notre contrôle qualité (1 à 2 jours ouvrés).`,
        de: `${a}: bei uns eingetroffen, der Versand erfolgt nach unserer Qualitätskontrolle (1 bis 2 Werktage).`,
        en: `${a}: it has arrived with us and ships after our quality check (1 to 2 business days).`,
      }[lang];
    case "IN_STOCK":
      return {
        fr: `${a} : en stock chez nous, en préparation d'envoi.`,
        de: `${a}: bei uns an Lager, der Versand wird vorbereitet.`,
        en: `${a}: in stock with us, being prepared for shipping.`,
      }[lang];
    case "BOUGHT":
      return {
        fr: `${a} : en cours d'acheminement vers notre entrepôt${eta ? `, arrivée estimée d'ici le ${eta}` : ""}. Il vous est envoyé dès réception et contrôle.`,
        de: `${a}: unterwegs zu unserem Lager${eta ? `, voraussichtliche Ankunft bis ${eta}` : ""}. Der Versand an Sie erfolgt nach Eingang und Kontrolle.`,
        en: `${a}: on its way to our warehouse${eta ? `, expected by ${eta}` : ""}. It ships to you once received and checked.`,
      }[lang];
    case "NOT_BOUGHT":
      return {
        fr: `${a} : pas encore parti. Nous sommes en train de nous le procurer et nous vous donnons la date d'envoi dès que nous l'avons.`,
        de: `${a}: noch nicht versendet. Wir beschaffen den Artikel gerade und nennen Ihnen das Versanddatum, sobald wir es haben.`,
        en: `${a}: not shipped yet. We are getting it for you and will give you the shipping date as soon as we have it.`,
      }[lang];
    case "SUPPLIER_CANCELLED": {
      // Same promise as the automatic mails (lib/unbuyableRefund): a new seller, else a refund on a known day.
      const when = l.autoRefundOn ? fmtDate(l.autoRefundOn, lang) : null;
      if (l.noAutoRefund) {
        return {
          fr: `${a} : le vendeur n'a pas pu l'expédier. Nous cherchons un autre vendeur et vous écrivons dès que nous avons une date. Si vous préférez être remboursé, dites-le-nous.`,
          de: `${a}: Der Verkäufer konnte nicht liefern. Wir suchen einen anderen Verkäufer und melden uns, sobald wir ein Datum haben. Möchten Sie lieber eine Rückerstattung, sagen Sie es uns.`,
          en: `${a}: the seller could not ship it. We are looking for another seller and will write as soon as we have a date. If you would rather have a refund, just tell us.`,
        }[lang];
      }
      return {
        fr: `${a} : le vendeur n'a pas pu l'expédier. Nous cherchons un autre vendeur ; sans vendeur ${when ? `d'ici le ${when}` : `dans les ${DEFAULT_AFTER_DAYS} jours`}, vous êtes remboursé automatiquement et recevez un e-mail de confirmation.`,
        de: `${a}: Der Verkäufer konnte nicht liefern. Wir suchen einen anderen Verkäufer; ohne Verkäufer ${when ? `bis ${when}` : `innert ${DEFAULT_AFTER_DAYS} Tagen`} erhalten Sie automatisch eine Rückerstattung und eine Bestätigung per E-Mail.`,
        en: `${a}: the seller could not ship it. We are looking for another seller; without one ${when ? `by ${when}` : `within ${DEFAULT_AFTER_DAYS} days`}, you are refunded automatically and get a confirmation email.`,
      }[lang];
    }
    case "REMOVED":
      return { fr: `${a} : annulé et remboursé.`, de: `${a}: storniert und erstattet.`, en: `${a}: cancelled and refunded.` }[lang];
  }
}

export type ReplyInput = {
  kind: ReplyKind;
  lang: Lang;
  order: SavOrder;
  customerFirstName?: string | null;
  /** Line concerned, when the reply is about one article. */
  lineId?: string | null;
  /** Amount refunded or to refund. */
  amount?: number | null;
  /** Date of the refund (default: today). */
  refundDate?: string | null;
  newAddress?: string | null;
  policy?: SavPolicy;
};

export function draftReply(input: ReplyInput): string {
  const { kind, lang, order } = input;
  const policy = input.policy ?? DEFAULT_SAV_POLICY;
  const line = order.lines.find((l) => l.id === input.lineId) ?? null;
  const lines = line ? [line] : order.lines.filter((l) => l.stage !== "REMOVED");
  const amount = input.amount ?? (line ? line.unitPrice * line.quantity : order.totalPaid - order.totalRefunded);
  const sum = money(amount, order.currency);
  const date = fmtDate(input.refundDate ?? new Date().toISOString(), lang);
  const ref = order.name;
  const eu = isEuCountry(order.shippingCountry);
  const ordered = fmtDate(order.createdAt, lang);
  // Still nothing to send after a week: say sorry and offer the way out, without being asked.
  const waiting = lines.some((l) => l.stage === "NOT_BOUGHT" || l.stage === "SUPPLIER_CANCELLED") && Date.now() - Date.parse(order.createdAt) > WAITING_TOO_LONG_MS;
  const status = lines.length === 1 ? statusLine(lines[0], lang) : lines.map((l) => `- ${statusLine(l, lang)}`).join("\n");
  const body: Record<ReplyKind, Record<Lang, string>> = {
    STATUS: {
      fr: `Merci pour votre message${waiting ? ", et désolé pour l'attente" : ""}. Voici où en est votre commande ${ref} du ${ordered} :\n\n${status}${waiting ? "\n\nSi vous préférez ne pas attendre, répondez simplement à ce message : nous annulons la commande et vous remboursons intégralement." : ""}`,
      de: `Vielen Dank für Ihre Nachricht${waiting ? " und entschuldigen Sie die Wartezeit" : ""}. Hier der Stand Ihrer Bestellung ${ref} vom ${ordered}:\n\n${status}${waiting ? "\n\nWenn Sie nicht länger warten möchten, antworten Sie einfach auf diese Nachricht: Wir stornieren die Bestellung und erstatten den vollen Betrag." : ""}`,
      en: `Thank you for your message${waiting ? ", and sorry for the wait" : ""}. Here is where your order ${ref} of ${ordered} stands:\n\n${status}${waiting ? "\n\nIf you would rather not wait, simply reply to this message: we will cancel the order and refund you in full." : ""}`,
    },
    DELAY_OFFER_CANCEL: {
      fr: `Nous vous présentons nos excuses pour le retard de votre commande ${ref}.\n${lines.map((l) => `- ${statusLine(l, "fr")}`).join("\n")}\n\nSi vous préférez ne pas attendre, nous annulons la commande et vous remboursons intégralement : dites-le-nous simplement en réponse à ce message.`,
      de: `Wir entschuldigen uns für die Verzögerung Ihrer Bestellung ${ref}.\n${lines.map((l) => `- ${statusLine(l, "de")}`).join("\n")}\n\nWenn Sie nicht länger warten möchten, stornieren wir die Bestellung und erstatten den vollen Betrag: Antworten Sie einfach auf diese Nachricht.`,
      en: `We apologise for the delay of your order ${ref}.\n${lines.map((l) => `- ${statusLine(l, "en")}`).join("\n")}\n\nIf you would rather not wait, we will cancel the order and refund you in full: simply reply to this message.`,
    },
    CANCEL_CONFIRMED: {
      fr: `Votre commande ${ref} est annulée. Le remboursement de ${sum} a été lancé le ${date} sur votre moyen de paiement ; il apparaît sous ${BANK_DELAY.fr}.`,
      de: `Ihre Bestellung ${ref} wurde storniert. Die Rückerstattung von ${sum} wurde am ${date} auf Ihr Zahlungsmittel veranlasst und erscheint innert ${BANK_DELAY.de}.`,
      en: `Your order ${ref} has been cancelled. The refund of ${sum} was issued on ${date} to your payment method and appears within ${BANK_DELAY.en}.`,
    },
    REFUND_DONE: {
      fr: `Le remboursement de ${sum} pour votre commande ${ref} a été lancé le ${date}. Il apparaît sur votre moyen de paiement sous ${BANK_DELAY.fr}. Si ce n'est pas le cas passé ce délai, écrivez-nous et nous vous envoyons la preuve du remboursement.`,
      de: `Die Rückerstattung von ${sum} für Ihre Bestellung ${ref} wurde am ${date} veranlasst. Sie erscheint innert ${BANK_DELAY.de} auf Ihrem Zahlungsmittel. Falls nicht, schreiben Sie uns und wir senden Ihnen den Erstattungsbeleg.`,
      en: `The refund of ${sum} for your order ${ref} was issued on ${date}. It appears on your payment method within ${BANK_DELAY.en}. If it does not, write to us and we will send you the proof of refund.`,
    },
    RETURN_HOW: {
      fr: `Vous pouvez retourner ou échanger votre article dans les ${policy.returnWindowDays} jours suivant la livraison, dans son état d'origine et dans sa boîte. Faites votre demande en ligne : https://www.resell-lausanne.ch/pages/demande-retour\nVous y choisissez : ${eu ? "le remboursement intégral sur votre moyen de paiement" : policy.returnCardFeePercent <= 0 ? "le remboursement intégral sur votre moyen de paiement (l'étiquette de retour est alors à votre charge)" : `le remboursement sur votre moyen de paiement, avec ${policy.returnCardFeePercent} % de frais de retour déduits`}, ou un avoir sur votre compte client avec ${policy.returnStoreCreditBonusFlatChf > 0 ? `${policy.returnStoreCreditBonusFlatChf} CHF offerts en plus${eu ? "" : " et l'étiquette de retour offerte"}` : `${policy.returnStoreCreditBonusPercent} % de bonus en plus`}${eu ? ". L'envoi du retour est à votre charge." : ", ou un échange contre une autre taille, avec l'étiquette de retour offerte."}`,
      de: `Sie können Ihren Artikel innert ${policy.returnWindowDays} Tagen nach Lieferung im Originalzustand und in der Originalschachtel zurücksenden oder umtauschen. Stellen Sie Ihre Anfrage online: https://www.resell-lausanne.ch/de/pages/demande-retour\nDort wählen Sie: ${eu ? "die volle Rückerstattung auf Ihr Zahlungsmittel" : policy.returnCardFeePercent <= 0 ? "die volle Rückerstattung auf Ihr Zahlungsmittel (das Rücksendeetikett geht dann zu Ihren Lasten)" : `die Rückerstattung auf Ihr Zahlungsmittel, abzüglich ${policy.returnCardFeePercent} % Rücksendegebühr`}, oder ein Guthaben in Ihrem Kundenkonto mit ${policy.returnStoreCreditBonusFlatChf > 0 ? `CHF ${policy.returnStoreCreditBonusFlatChf} extra${eu ? "" : " und kostenlosem Rücksendeetikett"}` : `${policy.returnStoreCreditBonusPercent} % Bonus`}${eu ? ". Die Rücksendung geht zu Ihren Lasten." : ", oder einen Umtausch in eine andere Grösse mit kostenlosem Rücksendeetikett."}`,
      en: `You can return or exchange your item within ${policy.returnWindowDays} days of delivery, in its original condition and box. Make your request online: https://www.resell-lausanne.ch/en/pages/demande-retour\nThere you choose: ${eu ? "a full refund to your payment method" : policy.returnCardFeePercent <= 0 ? "a full refund to your payment method (the return label is then at your expense)" : `a refund to your payment method, less a ${policy.returnCardFeePercent} % return fee`}, or store credit on your customer account with ${policy.returnStoreCreditBonusFlatChf > 0 ? `CHF ${policy.returnStoreCreditBonusFlatChf} extra${eu ? "" : " and a free return label"}` : `a ${policy.returnStoreCreditBonusPercent} % bonus`}${eu ? ". Return shipping is at your expense." : ", or an exchange for another size with a free return label."}`,
    },
    RETURN_REFUNDED: {
      fr: `Nous avons bien reçu votre retour pour la commande ${ref}. Le remboursement de ${sum} a été lancé le ${date} sur votre moyen de paiement${eu || policy.returnCardFeePercent <= 0 ? "" : ` (frais de retour de ${policy.returnCardFeePercent} % déduits)`} ; il apparaît sous ${BANK_DELAY.fr}.`,
      de: `Wir haben Ihre Rücksendung zur Bestellung ${ref} erhalten. Die Rückerstattung von ${sum} wurde am ${date} auf Ihr Zahlungsmittel veranlasst${eu || policy.returnCardFeePercent <= 0 ? "" : ` (abzüglich ${policy.returnCardFeePercent} % Rücksendegebühr)`} und erscheint innert ${BANK_DELAY.de}.`,
      en: `We have received your return for order ${ref}. The refund of ${sum} was issued on ${date} to your payment method${eu || policy.returnCardFeePercent <= 0 ? "" : ` (less the ${policy.returnCardFeePercent} % return fee)`} and appears within ${BANK_DELAY.en}.`,
    },
    RETURN_STORE_CREDIT: {
      fr: `Nous avons bien reçu votre retour pour la commande ${ref}. Un avoir de ${sum}, bonus compris, a été crédité le ${date} sur votre compte client : il est utilisable tout de suite sur notre boutique, en vous connectant avec l'adresse e-mail de votre commande.`,
      de: `Wir haben Ihre Rücksendung zur Bestellung ${ref} erhalten. Ein Guthaben von ${sum}, inklusive Bonus, wurde am ${date} Ihrem Kundenkonto gutgeschrieben: Sie können es sofort in unserem Shop einlösen, wenn Sie sich mit der E-Mail-Adresse Ihrer Bestellung anmelden.`,
      en: `We have received your return for order ${ref}. Store credit of ${sum}, including the bonus, was added to your customer account on ${date}: you can use it right away in our shop by logging in with the email address of your order.`,
    },
    RETURN_TOO_LATE: {
      fr: `Nous sommes désolés : le délai de retour de ${policy.returnWindowDays} jours après la livraison est dépassé pour votre commande ${ref}, nous ne pouvons donc plus accepter ce retour.`,
      de: `Es tut uns leid: Die Rückgabefrist von ${policy.returnWindowDays} Tagen nach Lieferung ist für Ihre Bestellung ${ref} abgelaufen, wir können diese Rücksendung daher nicht mehr annehmen.`,
      en: `We are sorry: the ${policy.returnWindowDays}-day return period after delivery has passed for your order ${ref}, so we can no longer accept this return.`,
    },
    SUPPLY_PROBLEM: {
      fr: `Nous sommes désolés : le vendeur n'a pas pu expédier un article de votre commande ${ref}.\n${lines.map((l) => `- ${statusLine(l, "fr")}`).join("\n")}\n\nVous n'avez rien à faire. Si vous préférez être remboursé tout de suite, dites-le-nous en réponse à ce message.`,
      de: `Es tut uns leid: Der Verkäufer konnte einen Artikel Ihrer Bestellung ${ref} nicht liefern.\n${lines.map((l) => `- ${statusLine(l, "de")}`).join("\n")}\n\nSie müssen nichts tun. Wenn Sie lieber sofort eine Rückerstattung möchten, antworten Sie einfach auf diese Nachricht.`,
      en: `We are sorry: the seller could not ship an item of your order ${ref}.\n${lines.map((l) => `- ${statusLine(l, "en")}`).join("\n")}\n\nYou don't need to do anything. If you would rather be refunded right away, just reply to this message.`,
    },
    ADDRESS_CHANGED: {
      fr: `L'adresse de livraison de votre commande ${ref} a été modifiée :\n${input.newAddress ?? "[nouvelle adresse]"}`,
      de: `Die Lieferadresse Ihrer Bestellung ${ref} wurde geändert:\n${input.newAddress ?? "[neue Adresse]"}`,
      en: `The delivery address of your order ${ref} has been changed:\n${input.newAddress ?? "[new address]"}`,
    },
    ADDRESS_TOO_LATE: {
      fr: `Votre commande ${ref} est déjà partie, nous ne pouvons plus modifier l'adresse de notre côté.${lines[0]?.trackingNumber ? ` Avec le numéro de suivi ${lines[0].trackingNumber}, vous pouvez demander une réexpédition directement auprès de la Poste.` : ""} Si le colis nous revient, nous vous le renvoyons à la bonne adresse.`,
      de: `Ihre Bestellung ${ref} ist bereits unterwegs, wir können die Adresse nicht mehr ändern.${lines[0]?.trackingNumber ? ` Mit der Sendungsnummer ${lines[0].trackingNumber} können Sie direkt bei der Post eine Umleitung beantragen.` : ""} Falls das Paket zu uns zurückkommt, senden wir es an die richtige Adresse.`,
      en: `Your order ${ref} has already shipped, so we can no longer change the address on our side.${lines[0]?.trackingNumber ? ` With tracking number ${lines[0].trackingNumber} you can ask Swiss Post directly for a redirection.` : ""} If the parcel comes back to us, we will send it to the right address.`,
    },
    CHECKING: {
      fr: `Nous avons bien reçu votre message concernant la commande ${ref}. Nous vérifions et revenons vers vous aujourd'hui.`,
      de: `Wir haben Ihre Nachricht zur Bestellung ${ref} erhalten. Wir prüfen dies und melden uns heute bei Ihnen.`,
      en: `We have received your message about order ${ref}. We are checking and will get back to you today.`,
    },
  };
  return `${HELLO[lang](input.customerFirstName?.trim() || null)}\n\n${body[kind][lang]}\n\n${BYE[lang]}`;
}

/** Replies whose text carries an amount the person may have to adjust. */
export const REPLY_USES_AMOUNT: ReadonlySet<ReplyKind> = new Set<ReplyKind>(["CANCEL_CONFIRMED", "REFUND_DONE", "RETURN_REFUNDED", "RETURN_STORE_CREDIT"]);

/** The reply that goes with a decision: a starting point, the person may pick another. */
export function suggestedReply(decision: Pick<Decision, "action" | "verdict">, stage: LineStage | null = null): ReplyKind {
  const { action, verdict } = decision;
  switch (action) {
    case "CANCEL":
      if (verdict === "OK") return "CANCEL_CONFIRMED";
      if (verdict === "ASK") return "CHECKING";
      return stage === "REMOVED" ? "REFUND_DONE" : stage === "SHIPPED" ? "RETURN_HOW" : "STATUS";
    case "RETURN":
      if (verdict === "OK") return "RETURN_HOW";
      if (verdict === "ASK") return "CHECKING";
      return stage === "REMOVED" ? "REFUND_DONE" : "STATUS";
    case "ADDRESS_CHANGE":
      return verdict === "OK" ? "ADDRESS_CHANGED" : "ADDRESS_TOO_LATE";
    case "REBUY":
      return "SUPPLY_PROBLEM";
    case "GESTURE":
    case "REFUND_SHIPPING":
      return verdict === "OK" ? "REFUND_DONE" : "CHECKING";
    case "LOST_PARCEL":
    case "WRONG_ITEM":
      return "CHECKING";
  }
}
