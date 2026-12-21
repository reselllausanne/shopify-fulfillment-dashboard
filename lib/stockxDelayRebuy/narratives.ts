import type { MailLanguage } from "@/app/lib/mailer/language";
import { chromeCopy, deliveryPromiseLabel, greeting, money } from "@/app/lib/mailer/templates/copy";
import type { DeliveryPromise } from "@/app/lib/shopifyLineItemDelivery";
import { formatMailDate } from "@/lib/stockxDelayRebuy/eta";
import type { DelayNarrativeKind, DelayRebuyCase } from "@/lib/stockxDelayRebuy/types";

export type CustomerNarrative = {
  kind: DelayNarrativeKind;
  language: MailLanguage;
  subject: string;
  /** Short status title. Sits above the date band, not inside a paragraph. */
  headline: string;
  /** One sentence under the title. Never the full apology. */
  statusLine: string;
  greeting: string;
  /** Short paragraphs under the order summary. */
  bodyParagraphs: string[];
  nextLines: string[];
  activeStepLabel: string;
  etaLabel: string;
  etaLine: string;
  /** What the customer paid for: an order-summary row, not prose. */
  shippingLabel: string;
  /** Apology code of the "refunded" mail, shown in a box of its own. */
  promo: { label: string; code: string; hint: string } | null;
};

/** What the "refunded" mail needs beyond the case: the money back and whether the rest of the order goes on. */
export type RefundMailFacts = { amount: number; currency: string; orderContinues: boolean; promoCode?: string | null };

type Block = {
  subject: (order: string) => string;
  headline: string;
  statusLine: string;
  body: string[];
  next: string[];
};

type Words = {
  canceled: Block & { eta: string };
  delay: Block & { eta: string };
  sellerReplaced: Block & { latest: (date: string) => string };
  rebuy: Block;
  refunded: {
    subject: (order: string) => string;
    headline: string;
    statusLine: string;
    label: string;
    line: (money: string) => string;
    step: string;
    searched: (money: string) => string;
    sorry: string;
    sorryRestGoesOn: string;
    next: string[];
    promoLabel: string;
    promoHint: string;
  };
  fallback: Block;
};

/** Client-facing copy, formal address. The supplier is never named. The delay warning does not claim a new purchase. */
const WORDS: Record<MailLanguage, Words> = {
  fr: {
    canceled: {
      subject: (o) => `Commande ${o} — le vendeur n'a pas expédié`,
      headline: "Le vendeur n'a pas pu expédier",
      statusLine: "Nous cherchons un autre vendeur pour le même article.",
      eta: "Nouvelle date à venir",
      body: [
        "Le vendeur n'a pas expédié votre commande dans le délai. Cet achat est annulé.",
        "Nous cherchons un autre vendeur, même article, même taille. Si nous le trouvons, nous vous écrivons avec la nouvelle date. Sinon, vous êtes remboursé sur votre moyen de paiement.",
      ],
      next: ["Vous n'avez rien à faire.", "Le prochain e-mail donne la nouvelle date, ou le remboursement."],
    },
    delay: {
      subject: (o) => `Commande ${o} — plus de temps que prévu`,
      headline: "Plus de temps que prévu",
      statusLine: "Le vendeur n'a pas encore expédié votre article.",
      eta: "Peut changer",
      body: [
        "Votre commande prend plus de temps que prévu. Nous suivons le dossier et nous vous écrivons si la date de livraison change.",
      ],
      next: ["Vous n'avez rien à faire.", "Nous vous écrivons si la date change."],
    },
    sellerReplaced: {
      subject: (o) => `Commande ${o} — nouveau vendeur, nouvelle date`,
      headline: "Nouveau vendeur trouvé",
      statusLine: "Même article, même taille. Votre commande reste active.",
      latest: (d) => `au plus tard le ${d}`,
      body: [
        "Le premier vendeur n'a pas expédié votre article à temps. Un autre vendeur vérifié le prend en charge, même modèle, même taille.",
        "La date de livraison change, elle est indiquée ci-dessus.",
      ],
      next: ["Vous recevez un e-mail automatique à chaque étape.", "Si la date change encore, nous vous écrivons."],
    },
    rebuy: {
      subject: (o) => `Commande ${o} — article remplacé`,
      headline: "Article remplacé",
      statusLine: "Même référence recommandée. Nouvelle date ci-dessous.",
      body: [
        "Le premier achat n'a pas abouti (vendeur qui n'a pas expédié ou article refusé au contrôle). Nous avons immédiatement commandé le même modèle, même taille, auprès d'un autre vendeur vérifié.",
        "Nous sommes désolés pour ce contretemps. Votre commande reste active, vous n'avez rien à faire.",
      ],
      next: [
        "Vous recevez un e-mail automatique à chaque étape.",
        "La nouvelle date de livraison figure ci-dessus.",
        "Si rien n'est livré 48 h après cette date, écrivez-nous avec votre numéro de commande.",
      ],
    },
    refunded: {
      subject: (o) => `Commande ${o} — votre article est remboursé`,
      headline: "Nous vous avons remboursé cet article",
      statusLine: "Aucun vendeur n'a pu nous le fournir.",
      label: "Remboursement",
      line: (m) => `${m} · jusqu'à 10 jours ouvrés`,
      step: "Remboursée",
      searched: (m) =>
        `Nous avons cherché un autre vendeur pendant plusieurs jours (même modèle, même taille), sans en trouver. Nous vous avons donc remboursé ${m} sur votre moyen de paiement d'origine.`,
      sorry: "Nous sommes désolés pour l'attente.",
      sorryRestGoesOn: "Le reste de votre commande suit son cours. Nous sommes désolés pour l'attente.",
      next: [
        "Vous n'avez rien à faire.",
        "Selon votre banque, le montant apparaît sur votre moyen de paiement d'origine sous 10 jours ouvrés au plus.",
      ],
      promoLabel: "Pour nous excuser : 10 % sur votre prochaine commande",
      promoHint: "Utilisable une fois, valable 6 mois",
    },
    fallback: {
      subject: (o) => `Commande ${o} — mise à jour importante`,
      headline: "Commande non finalisée",
      statusLine: "Nous vous recontactons avec une solution.",
      body: [
        "Le vendeur n'a pas pu finaliser cette commande. Nous vous recontactons très vite avec un nouvel article ou un remboursement.",
        "Nous sommes désolés pour ce contretemps.",
      ],
      next: [],
    },
  },
  de: {
    canceled: {
      subject: (o) => `Bestellung ${o} — Verkäufer hat nicht verschickt`,
      headline: "Verkäufer hat nicht verschickt",
      statusLine: "Wir suchen einen anderen Verkäufer für denselben Artikel.",
      eta: "Neues Datum folgt",
      body: [
        "Der Verkäufer hat nicht rechtzeitig verschickt. Dieser Kauf ist annulliert.",
        "Wir suchen einen anderen Verkäufer, gleiches Modell, gleiche Grösse. Finden wir einen, senden wir Ihnen das neue Datum. Sonst erstatten wir den Betrag auf Ihr Zahlungsmittel zurück.",
      ],
      next: ["Sie müssen nichts tun.", "Die nächste E-Mail bringt das neue Datum oder die Rückerstattung."],
    },
    delay: {
      subject: (o) => `Bestellung ${o} — dauert länger als geplant`,
      headline: "Dauert länger als geplant",
      statusLine: "Der Verkäufer hat Ihren Artikel noch nicht verschickt.",
      eta: "Kann sich ändern",
      body: [
        "Ihre Bestellung dauert länger als geplant. Wir bleiben dran und schreiben Ihnen, wenn sich das Lieferdatum ändert.",
      ],
      next: ["Sie müssen nichts tun.", "Wir schreiben Ihnen, wenn sich das Datum ändert."],
    },
    sellerReplaced: {
      subject: (o) => `Bestellung ${o} — neuer Verkäufer, neues Datum`,
      headline: "Neuer Verkäufer gefunden",
      statusLine: "Gleicher Artikel, gleiche Grösse. Ihre Bestellung bleibt aktiv.",
      latest: (d) => `spätestens am ${d}`,
      body: [
        "Der erste Verkäufer hat Ihren Artikel nicht rechtzeitig verschickt. Ein anderer geprüfter Verkäufer übernimmt, gleiches Modell, gleiche Grösse.",
        "Das Lieferdatum ändert sich, es steht oben.",
      ],
      next: ["Sie erhalten bei jedem Schritt eine automatische E-Mail.", "Ändert sich das Datum noch einmal, schreiben wir Ihnen."],
    },
    rebuy: {
      subject: (o) => `Bestellung ${o} — Artikel ersetzt`,
      headline: "Artikel ersetzt",
      statusLine: "Gleicher Artikel. Neues Datum unten.",
      body: [
        "Der erste Kauf ist nicht zustande gekommen (Verkäufer hat nicht verschickt oder Artikel bei der Prüfung abgelehnt). Wir haben sofort dasselbe Modell, dieselbe Grösse, bei einem anderen geprüften Verkäufer bestellt.",
        "Das tut uns leid. Ihre Bestellung bleibt aktiv, Sie müssen nichts tun.",
      ],
      next: [
        "Sie erhalten bei jedem Schritt eine automatische E-Mail.",
        "Das neue Lieferdatum steht oben.",
        "Kommt 48 Stunden danach nichts an, schreiben Sie uns mit Ihrer Bestellnummer.",
      ],
    },
    refunded: {
      subject: (o) => `Bestellung ${o} — Ihr Artikel wurde zurückerstattet`,
      headline: "Wir haben Ihnen diesen Artikel zurückerstattet",
      statusLine: "Kein Verkäufer konnte ihn uns liefern.",
      label: "Rückerstattung",
      line: (m) => `${m} · bis zu 10 Werktage`,
      step: "Zurückerstattet",
      searched: (m) =>
        `Wir haben mehrere Tage nach einem anderen Verkäufer gesucht (gleiches Modell, gleiche Grösse), leider ohne Erfolg. Deshalb haben wir Ihnen ${m} auf Ihr ursprüngliches Zahlungsmittel zurückerstattet.`,
      sorry: "Wir entschuldigen uns für das Warten.",
      sorryRestGoesOn: "Der Rest Ihrer Bestellung läuft normal weiter. Wir entschuldigen uns für das Warten.",
      next: [
        "Sie müssen nichts tun.",
        "Je nach Bank erscheint der Betrag innerhalb von höchstens 10 Werktagen auf Ihrem Zahlungsmittel.",
      ],
      promoLabel: "Als Entschuldigung: 10 % auf Ihre nächste Bestellung",
      promoHint: "Einmal einlösbar, 6 Monate gültig",
    },
    fallback: {
      subject: (o) => `Bestellung ${o} — wichtiges Update`,
      headline: "Bestellung nicht abgeschlossen",
      statusLine: "Wir melden uns mit einer Lösung.",
      body: [
        "Der Verkäufer konnte diese Bestellung nicht abschliessen. Wir melden uns bald mit einem neuen Artikel oder einer Rückerstattung.",
        "Das tut uns leid.",
      ],
      next: [],
    },
  },
  en: {
    canceled: {
      subject: (o) => `Order ${o} — the seller did not ship`,
      headline: "The seller could not ship",
      statusLine: "We are looking for another seller for the same item.",
      eta: "New date to follow",
      body: [
        "The seller did not ship your order in time. That purchase is cancelled.",
        "We are looking for another seller, same item, same size. If we find one, we will email you the new date. If we cannot, you get a refund to your original payment method.",
      ],
      next: ["You do not need to do anything.", "The next email brings either the new date or the refund."],
    },
    delay: {
      subject: (o) => `Order ${o} — taking longer than expected`,
      headline: "Taking longer than expected",
      statusLine: "The seller has not shipped your item yet.",
      eta: "May change",
      body: [
        "Your order is taking longer than expected. We are following it and will email you if the delivery date changes.",
      ],
      next: ["You do not need to do anything.", "We will email you if the date changes."],
    },
    sellerReplaced: {
      subject: (o) => `Order ${o} — new seller, new date`,
      headline: "New seller found",
      statusLine: "Same item, same size. Your order stays open.",
      latest: (d) => `by ${d} at the latest`,
      body: [
        "The first seller did not ship your item in time. Another verified seller takes over, same model, same size.",
        "The delivery date changes; it is shown above.",
      ],
      next: ["You get an automatic email at each step.", "If the date changes again, we will email you."],
    },
    rebuy: {
      subject: (o) => `Order ${o} — item replaced`,
      headline: "Item replaced",
      statusLine: "Same item. New date below.",
      body: [
        "The first purchase fell through (the seller did not ship, or the item failed the check). We immediately ordered the same model and size from another verified seller.",
        "We are sorry about the delay. Your order stays open and you do not need to do anything.",
      ],
      next: [
        "You get an automatic email at each step.",
        "The new delivery date is shown above.",
        "If nothing arrives 48 hours after that date, write to us with your order number.",
      ],
    },
    refunded: {
      subject: (o) => `Order ${o} — your item has been refunded`,
      headline: "We refunded this item",
      statusLine: "No seller could supply it.",
      label: "Refund",
      line: (m) => `${m} · up to 10 working days`,
      step: "Refunded",
      searched: (m) =>
        `We looked for another seller for several days (same model, same size) and could not find one. So we refunded ${m} to your original payment method.`,
      sorry: "We are sorry for the wait.",
      sorryRestGoesOn: "The rest of your order carries on as planned. We are sorry for the wait.",
      next: [
        "You do not need to do anything.",
        "Depending on your bank, the amount reaches your payment method within 10 working days at most.",
      ],
      promoLabel: "To make up for it: 10% off your next order",
      promoHint: "Single use, valid 6 months",
    },
    fallback: {
      subject: (o) => `Order ${o} — important update`,
      headline: "Order not completed",
      statusLine: "We will write again with a solution.",
      body: [
        "The seller could not complete this order. We will contact you shortly with a replacement or a refund.",
        "We are sorry about this.",
      ],
      next: [],
    },
  },
};

export function buildCustomerNarrative(
  c: DelayRebuyCase,
  kind: DelayNarrativeKind,
  language: MailLanguage = "fr",
  refund?: RefundMailFacts,
  /** What the customer paid for, read on the Shopify line. Without it the supplier lane is the best guess. */
  promise?: DeliveryPromise | null
): CustomerNarrative {
  const chrome = chromeCopy(language);
  const w = WORDS[language];
  const shippingLabel = deliveryPromiseLabel(promise ?? (c.rebuyLane === "EXPRESS" ? "express" : "standard"), language);
  const base = {
    kind,
    language,
    greeting: greeting(c.customerFirstName, language),
    shippingLabel,
    activeStepLabel: chrome.steps[0] as string,
    promo: null,
  };
  const from = (b: Block, etaLabel: string, etaLine: string): CustomerNarrative => ({
    ...base,
    subject: b.subject(c.shopifyOrderName),
    headline: b.headline,
    statusLine: b.statusLine,
    bodyParagraphs: b.body,
    nextLines: b.next,
    etaLabel,
    etaLine,
  });

  if (kind === "ORDER_CANCELED") return from(w.canceled, chrome.delivery, w.canceled.eta);
  if (kind === "SUPPLIER_CHANGE_DELAY") return from(w.delay, chrome.delivery, w.delay.eta);

  if (kind === "SELLER_REPLACED") {
    const latest = c.etaEnd ? w.sellerReplaced.latest(formatMailDate(c.etaEnd, language)) : chrome.dateToConfirm;
    return from(w.sellerReplaced, chrome.estimatedArrival, latest);
  }

  if (kind === "CANCEL_REBUY_LEGIT") {
    const range = `${formatMailDate(c.rebuyEtaStart, language)} – ${formatMailDate(c.rebuyEtaEnd, language)}`;
    return from(w.rebuy, chrome.estimatedArrival, range);
  }

  if (kind === "CANCEL_REFUNDED") {
    const r = w.refunded;
    const amount = refund ? money(refund.amount, refund.currency) : "";
    const code = refund?.promoCode?.trim();
    return {
      ...base,
      subject: r.subject(c.shopifyOrderName),
      headline: r.headline,
      statusLine: r.statusLine,
      bodyParagraphs: [r.searched(amount), refund?.orderContinues ? r.sorryRestGoesOn : r.sorry],
      nextLines: r.next,
      activeStepLabel: r.step,
      etaLabel: r.label,
      etaLine: r.line(amount),
      promo: code ? { label: r.promoLabel, code, hint: r.promoHint } : null,
    };
  }

  return from(w.fallback, chrome.delivery, chrome.dateToConfirm);
}

export function fmtPct(pct: number | null): string {
  if (pct == null || !Number.isFinite(pct)) return "n/a";
  return `${(pct * 100).toFixed(1)}%`;
}
