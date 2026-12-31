import type { MailLanguage } from "@/app/lib/mailer/language";
import { euParcelNotes, euWithdrawalInstructions, returnAddressLine } from "./returnAddress";
import { withdrawalReceivedAt } from "./returnFees";

/**
 * The mails of a return, one per case (Théo, 2026-12-23): the customer always knows what he sends back, with which
 * label, who pays the postage, and what he gets once the parcel is checked at the warehouse.
 *
 * - accepted, by case:
 *   card         : Post label without postage (he pays at the counter), full refund on the original payment;
 *   store_credit : prepaid Post label, store credit of the price plus the bonus;
 *   exchange     : prepaid Post label, the new size leaves after the check;
 *   our_fault    : prepaid Post label (defect, wrong article), we come back to him after the check.
 *   Delivered in the EU (`euReturn`): never a Post label, it only works from Switzerland and Liechtenstein. The
 *   mail gives our address (lib/sav/returnAddress.ts), the customs note, and says the postage is his.
 * - refunded: the money went back (card) or the store credit is on the account (with its bonus).
 * - withdrawal received: an order delivered in the EU, sent back of the customer's own will for money back. The
 *   acknowledgement the law asks for (art. 11a of the Consumer Rights Directive, § 356a BGB): that the withdrawal
 *   reached us, the articles it covers, the date and time of receipt, and how to send the articles back (the law
 *   asks for no approval step). It leaves when the customer confirms on the portal, before the SAV accepts anything.
 *
 * Formal address everywhere (vous / Sie, Théo 2026-12-22). "Article", never "pair": the shop also sells clothing.
 * Pure builders; the sender is apart and can be replaced in tests.
 */

export type ReturnMailCase = "card" | "store_credit" | "exchange" | "our_fault";

export type ReturnAcceptedFacts = {
  kind: ReturnMailCase;
  orderName: string;
  firstName: string | null;
  /** Titles of the returned articles, with the size when known. */
  items: string[];
  /** Where the customer opens his label (PDF). Null: no label, he gets our address in the text. */
  labelUrl: string | null;
  /** True: the label is prepaid by us. False: the customer pays the postage at the counter. Default: by case. */
  prepaid?: boolean;
  trackingNumber: string | null;
  /** What he paid for the returned articles. Null: not said. */
  amount: number | null;
  /** Store credit bonus on top (0 when none). */
  bonus: number;
  currency: string;
  /** Exchange opened by the customer: what the new size costs more (due), what we offer, what comes back. */
  exchange?: {
    due: number;
    offered: number;
    credit: number;
    /** What he gets instead, with the size. */
    newItems?: string[];
    /** Another article than the one he sends back, not only another size: the mail then says "new article". */
    anotherModel?: boolean;
  } | null;
  /** Our address, written out when there is no label. */
  address?: string | null;
  /** Delivered in the EU: no label, our return address and what goes with a parcel that crosses the border. */
  euReturn?: boolean;
};

export type ReturnRefundedFacts = {
  kind: "card" | "store_credit";
  orderName: string;
  firstName: string | null;
  /** Card: the amount refunded. Store credit: the total credited, bonus included. */
  amount: number;
  /** Store credit: the bonus inside `amount` (0 when none or not credited). */
  bonus: number;
  currency: string;
};

export type WithdrawalReceivedFacts = {
  orderName: string;
  firstName: string | null;
  /** The articles the withdrawal covers, with the size and the quantity. */
  items: string[];
  /** When the withdrawal reached us: said on the Swiss clock, with the time zone. */
  receivedAt: string | Date;
};

export type ReturnMail = { subject: string; textBody: string; htmlBody: string };

const money = (n: number, currency: string) => `${currency} ${n.toFixed(2)}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type Built = { subject: string; hello: string; body: string[]; label: { text: string; url: string } | null; sign: string };

const T = {
  fr: {
    hello: (n: string | null) => (n ? `Bonjour ${n}` : "Bonjour"),
    sign: "L'équipe Resell Lausanne",
    labelButton: "Ouvrir mon étiquette de retour (PDF)",
    acceptedSubject: (o: string) => `Votre retour est accepté – commande ${o}`,
    exchangeSubject: (o: string) => `Votre échange – commande ${o}`,
    accepted: (o: string, items: string) => `Votre demande de retour pour la commande ${o} est acceptée${items ? ` : ${items}` : ""}.`,
    exchangeIntro: (o: string, items: string) => `Votre demande d'échange pour la commande ${o} est enregistrée${items ? ` : ${items}` : ""}.`,
    pack: "Renvoyez l'article non porté, dans sa boîte ou son emballage d'origine, avec tous ses accessoires. Protégez-le dans un carton d'expédition : ne collez rien sur la boîte d'origine.",
    labelUnpaid: "Imprimez l'étiquette ci-dessous et collez-la sur le colis, puis déposez-le dans un office de poste. Les frais d'envoi sont à votre charge : vous les payez au guichet. Gardez le récépissé jusqu'au remboursement.",
    labelPrepaid: "Imprimez l'étiquette prépayée ci-dessous et collez-la sur le colis, puis déposez-le dans un office de poste : l'envoi est gratuit pour vous. Gardez le récépissé.",
    noLabel: (a: string) => `Envoyez le colis à vos frais à l'adresse suivante : ${a}. Gardez le récépissé jusqu'au remboursement.`,
    noLabelOurFault: (a: string) => `Envoyez le colis à l'adresse suivante : ${a}. Gardez le récépissé de l'envoi.`,
    tracking: (t: string) => `Numéro de suivi du retour : ${t}.`,
    afterCard: (a: string | null) => `Dès que le colis est arrivé et contrôlé chez nous, nous vous remboursons ${a ?? "le prix de l'article"} sur le moyen de paiement utilisé pour la commande. Vous recevez un mail de confirmation.`,
    afterCredit: (total: string | null, price: string | null, bonus: string | null) =>
      total && price && bonus
        ? `Dès que le colis est arrivé et contrôlé chez nous, vous recevez un avoir de ${total} : ${price} pour votre article et ${bonus} offerts. Il est enregistré sur votre compte client (cette adresse e-mail) et se déduit au paiement de votre prochaine commande. Vous recevez un mail de confirmation.`
        : `Dès que le colis est arrivé et contrôlé chez nous, vous recevez un avoir ${price ? `de ${price}` : "du prix de l'article"} sur votre compte client (cette adresse e-mail). Vous recevez un mail de confirmation.`,
    newThing: { size: "la nouvelle taille", model: "le nouvel article" },
    exNew: (items: string) => `En échange, vous recevez : ${items}.`,
    afterExchange: (x: string) => `Dès que le colis est arrivé et contrôlé chez nous, nous vous envoyons ${x} et vous recevez le suivi par mail.`,
    exDue: (a: string, x: string) => `${cap(x)} coûte ${a} de plus : vous recevrez la demande de paiement de cette différence par mail après le contrôle de l'article.`,
    exPart: (a: string, x: string) => `Pour ${x}, il vous reste ${a} à payer : vous recevrez la demande de paiement par mail après le contrôle de l'article.`,
    exOffered: (a: string, x: string) => `${cap(x)} coûte plus cher : nous vous offrons la différence de ${a}.`,
    exCredit: (a: string, x: string) => `${cap(x)} coûte moins cher : ${a} vous seront rendus après le contrôle de l'article.`,
    afterFault: "Nous sommes désolés pour ce désagrément. Dès que le colis est arrivé et contrôlé chez nous, nous vous écrivons pour le remboursement ou le remplacement, sans aucun frais pour vous.",
    questions: "Une question ? Répondez simplement à ce mail.",
    refundedSubject: (o: string) => `Votre retour est remboursé – commande ${o}`,
    creditSubject: (o: string) => `Votre avoir est disponible – commande ${o}`,
    refundedCard: (o: string, a: string) => `Votre retour pour la commande ${o} est bien arrivé et a été contrôlé. Nous avons remboursé ${a} sur le moyen de paiement utilisé pour la commande.`,
    refundedDelay: "Selon votre banque ou votre prestataire de paiement, le montant apparaît sous 3 à 10 jours ouvrables.",
    credited: (o: string, total: string) => `Votre retour pour la commande ${o} est bien arrivé et a été contrôlé. Votre avoir de ${total} est disponible.`,
    creditedSplit: (price: string, bonus: string) => `Il comprend ${price} pour votre article et ${bonus} offerts.`,
    creditUse: "L'avoir est enregistré sur votre compte client : connectez-vous avec cette adresse e-mail sur resell-lausanne.ch, il se déduit au moment du paiement.",
    withdrawalSubject: (o: string) => `Accusé de réception de votre rétractation – commande ${o}`,
    withdrawalReceived: (o: string, at: string) => `Nous avons bien reçu votre rétractation pour la commande ${o} ${at}.`,
    withdrawalItems: (items: string[]) => `Articles concernés par la rétractation : ${items.join(" ; ")}.`,
  },
  de: {
    hello: (n: string | null) => (n ? `Guten Tag ${n}` : "Guten Tag"),
    sign: "Ihr Team von Resell Lausanne",
    labelButton: "Mein Rücksendeetikett öffnen (PDF)",
    acceptedSubject: (o: string) => `Ihre Rücksendung ist genehmigt – Bestellung ${o}`,
    exchangeSubject: (o: string) => `Ihr Umtausch – Bestellung ${o}`,
    accepted: (o: string, items: string) => `Ihre Rücksendeanfrage für die Bestellung ${o} ist genehmigt${items ? `: ${items}` : ""}.`,
    exchangeIntro: (o: string, items: string) => `Ihre Umtauschanfrage für die Bestellung ${o} ist erfasst${items ? `: ${items}` : ""}.`,
    pack: "Bitte senden Sie den Artikel ungetragen, in der Originalschachtel oder Originalverpackung und mit allem Zubehör zurück. Schützen Sie ihn in einem Versandkarton: Bitte nichts auf die Originalschachtel kleben.",
    labelUnpaid: "Drucken Sie das Etikett unten aus, kleben Sie es auf das Paket und geben Sie es bei einer Poststelle auf. Die Versandkosten tragen Sie selbst: Sie bezahlen sie am Schalter. Bewahren Sie die Quittung bis zur Rückerstattung auf.",
    labelPrepaid: "Drucken Sie das vorfrankierte Etikett unten aus, kleben Sie es auf das Paket und geben Sie es bei einer Poststelle auf: Der Versand ist für Sie kostenlos. Bewahren Sie die Quittung auf.",
    noLabel: (a: string) => `Senden Sie das Paket auf eigene Kosten an folgende Adresse: ${a}. Bewahren Sie die Quittung bis zur Rückerstattung auf.`,
    noLabelOurFault: (a: string) => `Senden Sie das Paket an folgende Adresse: ${a}. Bewahren Sie die Quittung für den Versand auf.`,
    tracking: (t: string) => `Sendungsnummer der Rücksendung: ${t}.`,
    afterCard: (a: string | null) => `Sobald das Paket bei uns eingetroffen und geprüft ist, erstatten wir Ihnen ${a ?? "den Preis des Artikels"} auf das Zahlungsmittel der Bestellung zurück. Sie erhalten eine Bestätigung per E-Mail.`,
    afterCredit: (total: string | null, price: string | null, bonus: string | null) =>
      total && price && bonus
        ? `Sobald das Paket bei uns eingetroffen und geprüft ist, erhalten Sie ein Shop-Guthaben von ${total}: ${price} für Ihren Artikel und ${bonus} geschenkt. Es wird Ihrem Kundenkonto (dieser E-Mail-Adresse) gutgeschrieben und bei Ihrer nächsten Bestellung an der Kasse abgezogen. Sie erhalten eine Bestätigung per E-Mail.`
        : `Sobald das Paket bei uns eingetroffen und geprüft ist, erhalten Sie ${price ?? "den Preis des Artikels"} als Shop-Guthaben auf Ihrem Kundenkonto (dieser E-Mail-Adresse). Sie erhalten eine Bestätigung per E-Mail.`,
    newThing: { size: "die neue Grösse", model: "den neuen Artikel" },
    exNew: (items: string) => `Im Umtausch erhalten Sie: ${items}.`,
    afterExchange: (x: string) => `Sobald das Paket bei uns eingetroffen und geprüft ist, senden wir Ihnen ${x} und Sie erhalten die Sendungsverfolgung per E-Mail.`,
    exDue: (a: string, x: string) => `${cap(x).replace(/^Den neuen/, "Der neue")} kostet ${a} mehr: Die Zahlungsaufforderung für diese Differenz erhalten Sie per E-Mail, nachdem der Artikel geprüft wurde.`,
    exPart: (a: string, x: string) => `Für ${x} bleiben ${a} zu bezahlen: Die Zahlungsaufforderung erhalten Sie per E-Mail, nachdem der Artikel geprüft wurde.`,
    exOffered: (a: string, x: string) => `${cap(x).replace(/^Den neuen/, "Der neue")} ist teurer: Die Differenz von ${a} schenken wir Ihnen.`,
    exCredit: (a: string, x: string) => `${cap(x).replace(/^Den neuen/, "Der neue")} ist günstiger: ${a} erhalten Sie nach der Prüfung des Artikels zurück.`,
    afterFault: "Wir entschuldigen uns für die Unannehmlichkeiten. Sobald das Paket bei uns eingetroffen und geprüft ist, melden wir uns bei Ihnen für die Rückerstattung oder den Ersatz, ohne Kosten für Sie.",
    questions: "Haben Sie eine Frage? Antworten Sie einfach auf diese E-Mail.",
    refundedSubject: (o: string) => `Ihre Rücksendung ist erstattet – Bestellung ${o}`,
    creditSubject: (o: string) => `Ihr Guthaben ist verfügbar – Bestellung ${o}`,
    refundedCard: (o: string, a: string) => `Ihre Rücksendung zur Bestellung ${o} ist bei uns eingetroffen und wurde geprüft. Wir haben ${a} auf das Zahlungsmittel der Bestellung zurückerstattet.`,
    refundedDelay: "Je nach Bank oder Zahlungsanbieter erscheint der Betrag innerhalb von 3 bis 10 Werktagen.",
    credited: (o: string, total: string) => `Ihre Rücksendung zur Bestellung ${o} ist bei uns eingetroffen und wurde geprüft. Ihr Shop-Guthaben von ${total} ist verfügbar.`,
    creditedSplit: (price: string, bonus: string) => `Es umfasst ${price} für Ihren Artikel und ${bonus} geschenkt.`,
    creditUse: "Das Guthaben ist Ihrem Kundenkonto gutgeschrieben: Melden Sie sich mit dieser E-Mail-Adresse auf resell-lausanne.ch an, es wird an der Kasse abgezogen.",
    withdrawalSubject: (o: string) => `Eingangsbestätigung Ihres Widerrufs – Bestellung ${o}`,
    withdrawalReceived: (o: string, at: string) => `Wir haben Ihren Widerruf für die Bestellung ${o} ${at} erhalten.`,
    withdrawalItems: (items: string[]) => `Vom Widerruf betroffene Artikel: ${items.join("; ")}.`,
  },
  en: {
    hello: (n: string | null) => (n ? `Hello ${n}` : "Hello"),
    sign: "The Resell Lausanne team",
    labelButton: "Open my return label (PDF)",
    acceptedSubject: (o: string) => `Your return is approved – order ${o}`,
    exchangeSubject: (o: string) => `Your exchange – order ${o}`,
    accepted: (o: string, items: string) => `Your return request for order ${o} is approved${items ? `: ${items}` : ""}.`,
    exchangeIntro: (o: string, items: string) => `Your exchange request for order ${o} is recorded${items ? `: ${items}` : ""}.`,
    pack: "Please send the item back unworn, in its original box or packaging, with all its accessories. Protect it in a shipping carton: do not stick anything on the original box.",
    labelUnpaid: "Print the label below and stick it on the parcel, then hand it in at a post office. The postage is at your expense: you pay it at the counter. Keep the receipt until you are refunded.",
    labelPrepaid: "Print the prepaid label below and stick it on the parcel, then hand it in at a post office: shipping is free for you. Keep the receipt.",
    noLabel: (a: string) => `Send the parcel at your expense to this address: ${a}. Keep the receipt until you are refunded.`,
    noLabelOurFault: (a: string) => `Send the parcel to this address: ${a}. Keep the postage receipt.`,
    tracking: (t: string) => `Return tracking number: ${t}.`,
    afterCard: (a: string | null) => `As soon as the parcel has arrived and been checked, we refund ${a ?? "the price of the item"} to the payment method used for the order. You get a confirmation by email.`,
    afterCredit: (total: string | null, price: string | null, bonus: string | null) =>
      total && price && bonus
        ? `As soon as the parcel has arrived and been checked, you receive store credit of ${total}: ${price} for your item and ${bonus} on us. It is added to your customer account (this email address) and deducted at checkout on your next order. You get a confirmation by email.`
        : `As soon as the parcel has arrived and been checked, you receive ${price ?? "the price of the item"} as store credit on your customer account (this email address). You get a confirmation by email.`,
    newThing: { size: "the new size", model: "the new item" },
    exNew: (items: string) => `In exchange you receive: ${items}.`,
    afterExchange: (x: string) => `As soon as the parcel has arrived and been checked, we send you ${x} and you get the tracking by email.`,
    exDue: (a: string, x: string) => `${cap(x)} costs ${a} more: you will get the payment request for this difference by email once the item has been checked.`,
    exPart: (a: string, x: string) => `For ${x}, you have ${a} left to pay: you will get the payment request by email once the item has been checked.`,
    exOffered: (a: string, x: string) => `${cap(x)} costs more: the difference of ${a} is on us.`,
    exCredit: (a: string, x: string) => `${cap(x)} is cheaper: ${a} will be given back to you once the item is checked.`,
    afterFault: "We are sorry for the inconvenience. As soon as the parcel has arrived and been checked, we write to you about the refund or the replacement, at no cost to you.",
    questions: "Any question? Just reply to this email.",
    refundedSubject: (o: string) => `Your return is refunded – order ${o}`,
    creditSubject: (o: string) => `Your store credit is available – order ${o}`,
    refundedCard: (o: string, a: string) => `Your return for order ${o} has arrived and been checked. We have refunded ${a} to the payment method used for the order.`,
    refundedDelay: "Depending on your bank or payment provider, the amount shows within 3 to 10 working days.",
    credited: (o: string, total: string) => `Your return for order ${o} has arrived and been checked. Your store credit of ${total} is available.`,
    creditedSplit: (price: string, bonus: string) => `It includes ${price} for your item and ${bonus} on us.`,
    creditUse: "The credit is on your customer account: log in with this email address on resell-lausanne.ch, it is deducted at checkout.",
    withdrawalSubject: (o: string) => `Acknowledgement of your withdrawal – order ${o}`,
    withdrawalReceived: (o: string, at: string) => `We received your withdrawal for order ${o} ${at}.`,
    withdrawalItems: (items: string[]) => `Items covered by the withdrawal: ${items.join("; ")}.`,
  },
} as const;

function render(b: Built): ReturnMail {
  const text = [`${b.hello},`, "", ...b.body.flatMap((p) => [p, ""]), ...(b.label ? [`${b.label.text} : ${b.label.url}`, ""] : []), b.sign].join("\n");
  const button = b.label
    ? `<p style="margin:22px 0"><a href="${esc(b.label.url)}" style="background:#111;color:#fff;text-decoration:none;padding:12px 18px;border-radius:6px;display:inline-block;font-weight:600">${esc(b.label.text)}</a></p>`
    : "";
  // The label button sits right after the paragraph that explains the label (the third one).
  const paragraphs = b.body.map((p) => `<p>${esc(p)}</p>`);
  if (button) paragraphs.splice(Math.min(3, paragraphs.length), 0, button);
  const html = `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a;max-width:560px">
<p>${esc(b.hello)},</p>
${paragraphs.join("\n")}
<p>${esc(b.sign)}</p>
</div>`;
  return { subject: b.subject, textBody: text, htmlBody: html };
}

/** The mail sent when a return (or an exchange) is accepted: label, who pays the postage, what comes after the check. */
export function buildReturnAcceptedMail(f: ReturnAcceptedFacts, lang: MailLanguage): ReturnMail {
  const t = T[lang] ?? T.fr;
  const items = f.items.filter(Boolean).join(", ");
  const prepaid = f.prepaid ?? f.kind !== "card";
  const price = f.amount !== null && f.amount > 0 ? money(f.amount, f.currency) : null;
  const body: string[] = [];
  body.push(f.kind === "exchange" ? t.exchangeIntro(f.orderName, items) : t.accepted(f.orderName, items));
  body.push(t.pack);
  const address = f.address ?? (f.euReturn ? returnAddressLine(lang) : null);
  if (f.labelUrl) body.push(prepaid ? t.labelPrepaid : t.labelUnpaid);
  // No label: our address. "At your expense" is never said for a defect or a wrong article.
  else if (address) body.push(f.kind === "our_fault" ? t.noLabelOurFault(address) : t.noLabel(address));
  if (!f.labelUrl && f.euReturn) body.push(euParcelNotes(lang, f.orderName).join(" "));
  if (f.labelUrl && f.trackingNumber) body.push(t.tracking(f.trackingNumber));
  if (f.kind === "card") body.push(t.afterCard(price));
  else if (f.kind === "store_credit") {
    const bonus = f.bonus > 0 ? money(f.bonus, f.currency) : null;
    const total = f.amount !== null && f.amount > 0 && f.bonus > 0 ? money(f.amount + f.bonus, f.currency) : null;
    body.push(t.afterCredit(total, price, bonus));
  } else if (f.kind === "exchange") {
    const ex = f.exchange;
    const x = ex?.anotherModel ? t.newThing.model : t.newThing.size;
    const newItems = (ex?.newItems ?? []).filter(Boolean).join(", ");
    if (newItems) body.push(t.exNew(newItems));
    if (ex && ex.due > 0) body.push((ex.offered > 0 ? t.exPart : t.exDue)(money(ex.due, f.currency), x));
    else if (ex && ex.offered > 0) body.push(t.exOffered(money(ex.offered, f.currency), x));
    else if (ex && ex.credit > 0) body.push(t.exCredit(money(ex.credit, f.currency), x));
    body.push(t.afterExchange(x));
  } else body.push(t.afterFault);
  body.push(t.questions);
  return render({
    subject: f.kind === "exchange" ? t.exchangeSubject(f.orderName) : t.acceptedSubject(f.orderName),
    hello: t.hello(f.firstName),
    body,
    label: f.labelUrl ? { text: t.labelButton, url: f.labelUrl } : null,
    sign: t.sign,
  });
}

/** The mail sent once the parcel is checked and the money is back: on the payment method, or as store credit. */
export function buildReturnRefundedMail(f: ReturnRefundedFacts, lang: MailLanguage): ReturnMail {
  const t = T[lang] ?? T.fr;
  const body: string[] = [];
  if (f.kind === "card") {
    body.push(t.refundedCard(f.orderName, money(f.amount, f.currency)));
    body.push(t.refundedDelay);
  } else {
    body.push(t.credited(f.orderName, money(f.amount, f.currency)));
    if (f.bonus > 0 && f.amount > f.bonus) body.push(t.creditedSplit(money(f.amount - f.bonus, f.currency), money(f.bonus, f.currency)));
    body.push(t.creditUse);
  }
  body.push(t.questions);
  return render({ subject: f.kind === "card" ? t.refundedSubject(f.orderName) : t.creditSubject(f.orderName), hello: t.hello(f.firstName), body, label: null, sign: t.sign });
}

/**
 * The acknowledgement of an EU withdrawal: that it reached us, the articles it covers, the date and time of receipt,
 * then how to send the articles back (lib/sav/returnAddress.ts).
 */
export function buildWithdrawalReceivedMail(f: WithdrawalReceivedFacts, lang: MailLanguage): ReturnMail {
  const t = T[lang] ?? T.fr;
  const items = f.items.filter(Boolean);
  const body: string[] = [t.withdrawalReceived(f.orderName, withdrawalReceivedAt(f.receivedAt, lang))];
  if (items.length) body.push(t.withdrawalItems(items));
  body.push(...euWithdrawalInstructions(lang, f.orderName), t.questions);
  return render({ subject: t.withdrawalSubject(f.orderName), hello: t.hello(f.firstName), body, label: null, sign: t.sign });
}

/** Which mail a return gets, from what the customer chose and why he sends the article back. */
export function returnMailCase(input: { refundChoice: string | null | undefined; voluntary: boolean; exchange?: boolean }): ReturnMailCase {
  if (input.exchange) return "exchange";
  if (input.refundChoice === "store_credit") return "store_credit";
  return input.voluntary ? "card" : "our_fault";
}

export type ReturnMailSender = (to: string, mail: ReturnMail) => Promise<{ sent: boolean; reason?: string }>;

/** True when the shop mailer can send: only then is Shopify's own notification switched off for ours. */
export function returnMailReady(): boolean {
  return Boolean(String(process.env.POSTMARK_SERVER_TOKEN || "").trim() && String(process.env.POSTMARK_FROM_EMAIL || "").trim()) && process.env.RETURN_MAILS !== "off";
}

/** The shop mailer (Postmark). POSTMARK_OVERRIDE_TO still applies: test setups never reach a real customer. */
export const sendReturnMail: ReturnMailSender = async (to, mail) => {
  if (!returnMailReady()) return { sent: false, reason: "mailer not configured" };
  if (!String(to || "").includes("@")) return { sent: false, reason: "no recipient" };
  try {
    const { getMailer } = await import("@/app/lib/mailer");
    const r = await getMailer().sendRawEmail({ to, subject: mail.subject, textBody: mail.textBody, htmlBody: mail.htmlBody });
    return r.ok ? { sent: true } : { sent: false, reason: r.skipped ? "mailer not configured" : r.error ?? "refused" };
  } catch (err) {
    return { sent: false, reason: (err as Error).message };
  }
};
