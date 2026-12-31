/**
 * Where a customer sends a return by himself, without a label from us: an order delivered in the EU (the Post labels
 * only work from Switzerland and Liechtenstein). The address is the one of the shop's return policy: change it
 * here, the mails (lib/sav/returnMail.ts) and the returns portal (app/returns) follow.
 *
 * Pure, and safe to read from the browser. Formal address (vous / Sie).
 */

export type ReturnLang = "fr" | "de" | "en";

export const RETURN_ADDRESS = {
  name: "Resell Lausanne – Solutions Manzinali",
  street: "Chemin de Bas-de-Plan 6",
  city: "1030 Bussigny",
  country: { fr: "Suisse", de: "Schweiz", en: "Switzerland" },
} as const;

/** The address on one line, the country in the reader's language. */
export function returnAddressLine(lang: ReturnLang): string {
  const country = RETURN_ADDRESS.country[lang] ?? RETURN_ADDRESS.country.fr;
  return [RETURN_ADDRESS.name, RETURN_ADDRESS.street, RETURN_ADDRESS.city, country].join(", ");
}

const TEXT: Record<ReturnLang, { sendTo: (address: string) => string; orderInside: (order: string) => string; customs: string; cost: string; proof: string; refund: string }> = {
  fr: {
    sendTo: (address) => `Renvoyez les articles dans les 14 jours suivant cette rétractation à : ${address}.`,
    orderInside: (order) => `Glissez le numéro de commande${order ? ` ${order}` : ""} dans le colis.`,
    customs: "Sur la déclaration en douane, indiquez « retour de marchandise ».",
    cost: "Les frais de renvoi sont à votre charge.",
    proof: "Conservez la preuve de dépôt du colis.",
    refund:
      "Le remboursement (les articles, plus les frais de livraison standard si vous vous rétractez de toute la commande) est effectué dans les 14 jours suivant la rétractation ; nous pouvons le différer jusqu'à la réception des articles ou jusqu'à ce que vous nous ayez fourni une preuve d'expédition.",
  },
  de: {
    sendTo: (address) => `Senden Sie die Artikel innerhalb von 14 Tagen nach diesem Widerruf zurück an: ${address}.`,
    orderInside: (order) => `Legen Sie die Bestellnummer${order ? ` ${order}` : ""} in das Paket.`,
    customs: "Geben Sie auf der Zollerklärung «Rücksendung – Retourware» an.",
    cost: "Die Kosten der Rücksendung tragen Sie.",
    proof: "Bewahren Sie den Versandbeleg auf.",
    refund:
      "Die Rückerstattung (die Artikel sowie die Standardlieferkosten, wenn Sie die gesamte Bestellung widerrufen) erfolgt innerhalb von 14 Tagen nach dem Widerruf; wir können sie zurückhalten, bis die Artikel bei uns eingetroffen sind oder Sie den Nachweis der Rücksendung erbracht haben.",
  },
  en: {
    sendTo: (address) => `Send the items back within 14 days of this withdrawal to: ${address}.`,
    orderInside: (order) => `Put the order number${order ? ` ${order}` : ""} inside the parcel.`,
    customs: 'On the customs declaration, mark the parcel as "returned goods".',
    cost: "The cost of sending the items back is yours.",
    proof: "Keep the proof of dispatch.",
    refund:
      "The refund (the items, plus the standard delivery cost when you withdraw from the whole order) is made within 14 days of the withdrawal; we may hold it until the items have arrived or until you have provided proof of dispatch.",
  },
};

/** What goes with a parcel sent from the EU: the order number inside, and the customs declaration as returned goods. */
export function euParcelNotes(lang: ReturnLang, orderName: string | null | undefined): string[] {
  const t = TEXT[lang] ?? TEXT.fr;
  return [t.orderInside(String(orderName ?? "").trim()), t.customs];
}

/**
 * How to send the articles back after an EU withdrawal, in order: where and by when, what goes with the parcel, who
 * pays the postage, the proof to keep, and when the money comes back. The law asks for no approval step: the
 * acknowledgement mail and the portal give these lines at once, the same ones.
 */
export function euWithdrawalInstructions(lang: ReturnLang, orderName: string | null | undefined): string[] {
  const t = TEXT[lang] ?? TEXT.fr;
  return [t.sendTo(returnAddressLine(lang)), ...euParcelNotes(lang, orderName), t.cost, t.proof, t.refund];
}
