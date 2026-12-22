import type { MailLanguage } from "@/app/lib/mailer/language";
import { formatMailDate } from "@/lib/stockxDelayRebuy/eta";
import type { DelayNarrativeKind, DelayRebuyCase } from "@/lib/stockxDelayRebuy/types";

export type DelayMailChrome = {
  lang: MailLanguage;
  steps: [string, string, string, string];
  topNote: string;
  orderWord: string;
  etaLabel: string;
  styleId: string;
  size: string;
  orderNumber: string;
  shipping: string;
  price: string;
  nextTitle: string;
  faqIntro: string;
  faqLink: string;
  faqUrl: string;
  rights: string;
  sender: string;
  help: string;
  standard: string;
  express: string;
  dateToConfirm: string;
  etaPrefix: string;
  product: string;
  status: string;
};

const CHROME: Record<MailLanguage, DelayMailChrome> = {
  fr: {
    lang: "fr",
    steps: [
      "Commande confirmée",
      "Authentification en cours",
      "Préparation expédition",
      "Expédiée via La Poste",
    ],
    topNote: "Mise à jour de ta commande.",
    orderWord: "Commande",
    etaLabel: "Livraison",
    styleId: "ID de style",
    size: "Taille",
    orderNumber: "Numéro de commande",
    shipping: "Livraison",
    price: "Prix",
    nextTitle: "Et ensuite",
    faqIntro: "FAQ, délais et retours :",
    faqLink: "Voir la page d'aide",
    faqUrl: "https://www.resell-lausanne.ch/pages/faq",
    rights: "Tous droits réservés.",
    sender: "Expéditeur : Resell Lausanne, Chemin de Bas de Plan 6, 1030 Bussigny, Suisse.",
    help: "Besoin d'aide ?",
    standard: "Standard",
    express: "Prioritaire",
    dateToConfirm: "Date à confirmer",
    etaPrefix: "Arrivée estimée",
    product: "Produit",
    status: "Statut",
  },
  de: {
    lang: "de",
    steps: [
      "Bestellung bestätigt",
      "Authentifizierung läuft",
      "Versand wird vorbereitet",
      "Unterwegs mit der Schweizerischen Post",
    ],
    topNote: "Update zu deiner Bestellung.",
    orderWord: "Bestellung",
    etaLabel: "Lieferung",
    styleId: "Style-ID",
    size: "Grösse",
    orderNumber: "Bestellnummer",
    shipping: "Lieferung",
    price: "Preis",
    nextTitle: "Wie weiter",
    faqIntro: "FAQ, Fristen und Retouren:",
    faqLink: "Hilfe-Seite öffnen",
    faqUrl: "https://www.resell-lausanne.ch/de/pages/faq",
    rights: "Alle Rechte vorbehalten.",
    sender: "Absender: Resell Lausanne, Chemin de Bas de Plan 6, 1030 Bussigny, Schweiz.",
    help: "Brauchst du Hilfe?",
    standard: "Standard",
    express: "Priorität",
    dateToConfirm: "Datum folgt",
    etaPrefix: "Voraussichtliche Ankunft",
    product: "Produkt",
    status: "Status",
  },
  en: {
    lang: "en",
    steps: [
      "Order confirmed",
      "Authentication in progress",
      "Preparing shipment",
      "Shipped via Swiss Post",
    ],
    topNote: "Update on your order.",
    orderWord: "Order",
    etaLabel: "Delivery",
    styleId: "Style ID",
    size: "Size",
    orderNumber: "Order number",
    shipping: "Delivery",
    price: "Price",
    nextTitle: "What happens next",
    faqIntro: "FAQ, delays and returns:",
    faqLink: "Open help page",
    faqUrl: "https://www.resell-lausanne.ch/en/pages/faq",
    rights: "All rights reserved.",
    sender: "Sender: Resell Lausanne, Chemin de Bas de Plan 6, 1030 Bussigny, Switzerland.",
    help: "Need help?",
    standard: "Standard",
    express: "Priority",
    dateToConfirm: "Date to be confirmed",
    etaPrefix: "Estimated arrival",
    product: "Product",
    status: "Status",
  },
};

export function delayMailChrome(language: MailLanguage = "fr"): DelayMailChrome {
  return CHROME[language];
}

export type CustomerNarrative = {
  kind: DelayNarrativeKind;
  language: MailLanguage;
  chrome: DelayMailChrome;
  subject: string;
  /** Short status title. Sits above the ETA band, not inside a paragraph. */
  headline: string;
  /** One sentence under the title. Never the full apology. */
  statusLine: string;
  greeting: string;
  /** Two short paragraphs under the order summary. */
  bodyParagraphs: string[];
  nextLines: string[];
  activeStepLabel: string;
  etaLabel: string;
  etaLine: string;
  /** Standard or Prioritaire — order-summary row, not prose. */
  shippingLabel: string;
};

function greeting(name: string, language: MailLanguage): string {
  if (language === "de") return name ? `Hallo ${name},` : "Hallo,";
  if (language === "en") return name ? `Hi ${name},` : "Hi,";
  return name ? `Bonjour ${name},` : "Bonjour,";
}

/** Client-facing copy. Never mention StockX. Delay warning does not claim a new purchase. */
/** What the "refunded" mail needs beyond the case: the money back and whether the rest of the order goes on. */
export type RefundMailFacts = { amount: number; currency: string; orderContinues: boolean; promoCode?: string | null };

export function buildCustomerNarrative(
  c: DelayRebuyCase,
  kind: DelayNarrativeKind,
  language: MailLanguage = "fr",
  refund?: RefundMailFacts
): CustomerNarrative {
  const chrome = delayMailChrome(language);
  const name = (c.customerFirstName || "").trim();
  const hello = greeting(name, language);
  const shippingLabel = c.rebuyLane === "EXPRESS" ? chrome.express : chrome.standard;
  const rebuyEtaRange = `${formatMailDate(c.rebuyEtaStart, language)} – ${formatMailDate(c.rebuyEtaEnd, language)}`;

  if (kind === "SUPPLIER_CHANGE_DELAY" || kind === "ORDER_CANCELED") {
    const canceled = kind === "ORDER_CANCELED";
    const copy = canceled
      ? language === "de"
        ? {
            subject: `Bestellung ${c.shopifyOrderName} — Verkäufer hat nicht verschickt`,
            headline: "Verkäufer hat nicht verschickt",
            statusLine: "Wir suchen einen anderen Verkäufer für denselben Artikel.",
            eta: "Neues Datum folgt",
            body: [
              "Der Verkäufer hat nicht rechtzeitig verschickt. Dieser Kauf ist annulliert.",
              "Wir suchen einen anderen Verkäufer, gleiches Modell, gleiche Grösse. Finden wir einen, schicken wir das neue Datum. Sonst erstatten wir auf dein Zahlungsmittel.",
            ],
            next: ["Du musst nichts tun.", "Die nächste E-Mail bringt das neue Datum oder die Rückerstattung."],
          }
        : language === "en"
          ? {
              subject: `Order ${c.shopifyOrderName} — the seller did not ship`,
              headline: "The seller could not ship",
              statusLine: "We're looking for another seller for the same item.",
              eta: "New date to follow",
              body: [
                "The seller did not ship your order in time. That purchase is canceled.",
                "We're looking for another seller, same item, same size. If we find one, we'll email the new date. If we can't, you get a refund to your original payment method.",
              ],
              next: ["You don't need to do anything.", "The next email brings either the new date or the refund."],
            }
          : {
              subject: `Commande ${c.shopifyOrderName} — le vendeur n'a pas expédié`,
              headline: "Le vendeur n'a pas pu expédier",
              statusLine: "On cherche un autre vendeur pour le même article.",
              eta: "Nouvelle date à venir",
              body: [
                "Le vendeur n'a pas expédié ta commande dans le délai. Cet achat est annulé.",
                "On cherche un autre vendeur, même article, même taille. Si on le trouve, on t'écrit avec la nouvelle date. Sinon, tu es remboursé sur ton moyen de paiement.",
              ],
              next: ["Tu n'as rien à faire.", "Le prochain e-mail donne la nouvelle date, ou le remboursement."],
            }
      : language === "de"
        ? {
            subject: `Bestellung ${c.shopifyOrderName} — dauert länger als geplant`,
            headline: "Dauert länger als geplant",
            statusLine: "Der Verkäufer hat deinen Artikel noch nicht verschickt.",
            eta: "Kann sich ändern",
            body: [
              "Deine Bestellung dauert länger als geplant. Wir bleiben dran und schreiben dir, wenn sich das Lieferdatum ändert.",
              "Du musst gerade nichts tun.",
            ],
            next: ["Du musst nichts tun.", "Wir schreiben, wenn sich das Datum ändert."],
          }
        : language === "en"
          ? {
              subject: `Order ${c.shopifyOrderName} — taking longer than expected`,
              headline: "Taking longer than expected",
              statusLine: "The seller has not shipped your item yet.",
              eta: "May change",
              body: [
                "Your order is taking longer than expected. We're on it and we'll email you if the delivery date changes.",
                "You don't need to do anything right now.",
              ],
              next: ["You don't need to do anything.", "We'll email you if the date changes."],
            }
          : {
              subject: `Commande ${c.shopifyOrderName} — ça prend plus de temps que prévu`,
              headline: "Ça prend plus de temps que prévu",
              statusLine: "Le vendeur n'a pas encore expédié ton article.",
              eta: "Peut changer",
              body: [
                "Ta commande prend plus de temps que prévu. On suit le dossier et on t'écrit si la date de livraison change.",
                "Tu n'as rien à faire pour l'instant.",
              ],
              next: ["Tu n'as rien à faire.", "On t'écrit si la date change."],
            };
    return {
      kind,
      language,
      chrome,
      subject: copy.subject,
      headline: copy.headline,
      statusLine: copy.statusLine,
      greeting: hello,
      bodyParagraphs: copy.body,
      nextLines: copy.next,
      activeStepLabel: chrome.steps[0],
      etaLabel: chrome.etaLabel,
      etaLine: copy.eta,
      shippingLabel,
    };
  }

  if (kind === "SELLER_REPLACED") {
    const latest = c.etaEnd ? formatMailDate(c.etaEnd, language) : null;
    const copy =
      language === "de"
        ? {
            subject: `Bestellung ${c.shopifyOrderName} — neuer Verkäufer, neues Datum`,
            headline: "Neuer Verkäufer gefunden",
            statusLine: "Gleicher Artikel, gleiche Grösse. Deine Bestellung bleibt aktiv.",
            eta: latest ? `spätestens am ${latest}` : chrome.dateToConfirm,
            body: [
              "Der erste Verkäufer hat dein Paar nicht rechtzeitig verschickt. Ein anderer geprüfter Verkäufer übernimmt, gleiches Modell, gleiche Grösse.",
              "Das Lieferdatum ändert sich, es steht oben. Du musst nichts tun.",
            ],
            next: ["Du erhältst bei jedem Schritt eine automatische E-Mail.", "Ändert sich das Datum noch einmal, schreiben wir dir."],
          }
        : language === "en"
          ? {
              subject: `Order ${c.shopifyOrderName} — new seller, new date`,
              headline: "New seller found",
              statusLine: "Same item, same size. Your order stays open.",
              eta: latest ? `by ${latest} at the latest` : chrome.dateToConfirm,
              body: [
                "The first seller did not ship your pair in time. Another verified seller takes over, same model, same size.",
                "The delivery date changes; it is shown above. You don't need to do anything.",
              ],
              next: ["You get an automatic email at each step.", "If the date changes again, we'll email you."],
            }
          : {
              subject: `Commande ${c.shopifyOrderName} — nouveau vendeur, nouvelle date`,
              headline: "Nouveau vendeur trouvé",
              statusLine: "Même article, même taille. Ta commande reste active.",
              eta: latest ? `au plus tard le ${latest}` : chrome.dateToConfirm,
              body: [
                "Le premier vendeur n'a pas expédié ta paire à temps. Un autre vendeur vérifié la prend en charge, même modèle, même taille.",
                "La date de livraison change, elle est indiquée ci-dessus. Tu n'as rien à faire.",
              ],
              next: ["Un e-mail automatique part à chaque étape.", "Si la date change encore, on t'écrit."],
            };
    return {
      kind,
      language,
      chrome,
      subject: copy.subject,
      headline: copy.headline,
      statusLine: copy.statusLine,
      greeting: hello,
      bodyParagraphs: copy.body,
      nextLines: copy.next,
      activeStepLabel: chrome.steps[0],
      etaLabel: chrome.etaPrefix,
      etaLine: copy.eta,
      shippingLabel,
    };
  }

  if (kind === "CANCEL_REBUY_LEGIT") {
    const copy =
      language === "de"
        ? {
            subject: `Bestellung ${c.shopifyOrderName} — Artikel ersetzt`,
            headline: "Artikel ersetzt",
            statusLine: "Gleicher Artikel. Neues Datum unten.",
            body: [
              "Der erste Kauf ist nicht zustande gekommen (Verkäufer hat nicht verschickt oder Artikel bei der Prüfung abgelehnt). Wir haben sofort dasselbe Modell, dieselbe Grösse, bei einem anderen geprüften Verkäufer bestellt.",
              "Das tut uns leid. Deine Bestellung bleibt aktiv. Du musst nichts tun.",
            ],
            next: [
              "Du erhältst bei jedem Schritt eine automatische E-Mail.",
              "Das neue Lieferdatum steht oben.",
              "Kommt 48 Stunden danach nichts an, schreib uns mit deiner Bestellnummer.",
            ],
          }
        : language === "en"
          ? {
              subject: `Order ${c.shopifyOrderName} — item replaced`,
              headline: "Item replaced",
              statusLine: "Same item. New date below.",
              body: [
                "The first purchase fell through (the seller did not ship, or the item failed the check). We immediately ordered the same model and size from another verified seller.",
                "Sorry about the delay. Your order stays open. Nothing to do on your side.",
              ],
              next: [
                "You get an automatic email at each step.",
                "The new delivery date is shown above.",
                "If nothing arrives 48 hours after that date, reply with your order number.",
              ],
            }
          : {
              subject: `Commande ${c.shopifyOrderName} — article remplacé`,
              headline: "Article remplacé",
              statusLine: "Même référence recommandée. Nouvelle date ci-dessous.",
              body: [
                "Le premier achat n'a pas abouti (vendeur qui n'a pas expédié ou article refusé au contrôle). Nous avons immédiatement commandé le même modèle, même taille, auprès d'un autre vendeur vérifié.",
                "Nous sommes désolés pour ce contretemps. Ta commande reste active. Aucune action de ton côté.",
              ],
              next: [
                "Un e-mail automatique part à chaque étape.",
                "La nouvelle date de livraison figure ci-dessus.",
                "Si rien n'est livré 48 h après cette date, contacte-nous avec ton numéro de commande.",
              ],
            };
    return {
      kind,
      language,
      chrome,
      subject: copy.subject,
      headline: copy.headline,
      statusLine: copy.statusLine,
      greeting: hello,
      bodyParagraphs: copy.body,
      nextLines: copy.next,
      activeStepLabel: chrome.steps[0],
      etaLabel: chrome.etaPrefix,
      etaLine: rebuyEtaRange,
      shippingLabel,
    };
  }

  if (kind === "CANCEL_REFUNDED") {
    const money = refund ? `${refund.currency} ${refund.amount.toFixed(2)}` : "";
    const goesOn = refund?.orderContinues ?? false;
    const copy =
      language === "de"
        ? {
            subject: `Bestellung ${c.shopifyOrderName} — dein Paar wurde zurückerstattet`,
            headline: "Wir haben dir dieses Paar zurückerstattet",
            statusLine: "Kein Verkäufer konnte es uns liefern.",
            label: "Rückerstattung",
            line: `${money} · 3 bis 5 Werktage`,
            step: "Zurückerstattet",
            body: [
              `Wir haben mehrere Tage nach einem anderen Verkäufer gesucht (gleiches Modell, gleiche Grösse), leider ohne Erfolg. Deshalb haben wir dir ${money} auf dein ursprüngliches Zahlungsmittel zurückerstattet.`,
              goesOn ? "Der Rest deiner Bestellung läuft normal weiter. Das tut uns leid für das Warten." : "Das tut uns leid für das Warten.",
            ],
            next: ["Du musst nichts tun.", "Der Betrag erscheint innerhalb von 3 bis 5 Werktagen auf deinem Zahlungsmittel."],
          }
        : language === "en"
          ? {
              subject: `Order ${c.shopifyOrderName} — your pair has been refunded`,
              headline: "We refunded this pair",
              statusLine: "No seller could supply it.",
              label: "Refund",
              line: `${money} · 3 to 5 working days`,
              step: "Refunded",
              body: [
                `We looked for another seller for several days (same model, same size) and could not find one. So we refunded ${money} to your original payment method.`,
                goesOn ? "The rest of your order carries on as planned. Sorry for the wait." : "Sorry for the wait.",
              ],
              next: ["You don't need to do anything.", "The amount reaches your payment method within 3 to 5 working days."],
            }
          : {
              subject: `Commande ${c.shopifyOrderName} — ta paire est remboursée`,
              headline: "On t'a remboursé cette paire",
              statusLine: "Aucun vendeur n'a pu nous la fournir.",
              label: "Remboursement",
              line: `${money} · 3 à 5 jours ouvrés`,
              step: "Remboursée",
              body: [
                `Nous avons cherché un autre vendeur pendant plusieurs jours (même modèle, même taille), sans en trouver. Nous t'avons donc remboursé ${money} sur ton moyen de paiement d'origine.`,
                goesOn ? "Le reste de ta commande suit son cours. Désolés pour l'attente." : "Désolés pour l'attente.",
              ],
              next: ["Tu n'as rien à faire.", "Le montant arrive sur ton moyen de paiement d'origine sous 3 à 5 jours ouvrés."],
            };
    const code = refund?.promoCode?.trim();
    const promo = code
      ? language === "de"
        ? `Als Entschuldigung: ${code} gibt dir 10 % auf deine nächste Bestellung (einmal einlösbar, 6 Monate gültig).`
        : language === "en"
          ? `To make up for it: ${code} gives you 10 % off your next order (single use, valid 6 months).`
          : `Pour nous excuser : le code ${code} te donne 10 % sur ta prochaine commande (une fois, valable 6 mois).`
      : null;
    return {
      kind,
      language,
      chrome,
      subject: copy.subject,
      headline: copy.headline,
      statusLine: copy.statusLine,
      greeting: hello,
      bodyParagraphs: promo ? [...copy.body, promo] : copy.body,
      nextLines: copy.next,
      activeStepLabel: copy.step,
      etaLabel: copy.label,
      etaLine: copy.line,
      shippingLabel,
    };
  }

  const fallback =
    language === "de"
      ? {
          subject: `Bestellung ${c.shopifyOrderName} — wichtiges Update`,
          headline: "Bestellung nicht abgeschlossen",
          statusLine: "Wir melden uns mit einer Lösung.",
          body: [
            "Der Verkäufer konnte diese Bestellung nicht abschliessen. Wir melden uns bald mit einem neuen Artikel oder einer Rückerstattung.",
            "Das tut uns leid.",
          ],
        }
      : language === "en"
        ? {
            subject: `Order ${c.shopifyOrderName} — important update`,
            headline: "Order not completed",
            statusLine: "We'll write again with a solution.",
            body: [
              "The seller could not complete this order. We'll contact you shortly with a replacement or a refund.",
              "Sorry about this.",
            ],
          }
        : {
            subject: `Commande ${c.shopifyOrderName} — mise à jour importante`,
            headline: "Commande non finalisée",
            statusLine: "Nous te recontactons avec une solution.",
            body: [
              "Le vendeur n'a pas pu finaliser cette commande. Nous te recontactons très vite avec un nouvel article ou un remboursement.",
              "Nous sommes désolés pour ce contretemps.",
            ],
          };
  return {
    kind,
    language,
    chrome,
    subject: fallback.subject,
    headline: fallback.headline,
    statusLine: fallback.statusLine,
    greeting: hello,
    bodyParagraphs: fallback.body,
    nextLines: [],
    activeStepLabel: chrome.steps[0],
    etaLabel: chrome.etaLabel,
    etaLine: chrome.dateToConfirm,
    shippingLabel,
  };
}

export function fmtPct(pct: number | null): string {
  if (pct == null || !Number.isFinite(pct)) return "n/a";
  return `${(pct * 100).toFixed(1)}%`;
}
