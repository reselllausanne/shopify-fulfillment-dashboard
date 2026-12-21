import type { MailLanguage } from "@/app/lib/mailer/language";
import type { DeliveryPromise } from "@/app/lib/shopifyLineItemDelivery";

/**
 * Words shared by every customer mail. Formal address everywhere ("vous" / "Sie"), decided on 2026-12-22.
 * The supplier is never named.
 */
export type ChromeCopy = {
  order: string;
  status: string;
  helpLink: string;
  styleId: string;
  size: string;
  orderNumber: string;
  delivery: string;
  price: string;
  estimatedArrival: string;
  dateToConfirm: string;
  nextTitle: string;
  /** Order-step tracker, always four steps. */
  steps: readonly [string, string, string, string];
  reassurance: ReadonlyArray<{ title: string; text: string }>;
  team: string;
};

const CHROME: Record<MailLanguage, ChromeCopy> = {
  fr: {
    order: "Commande",
    status: "Statut",
    helpLink: "Aide, délais et retours",
    styleId: "Référence",
    size: "Taille",
    orderNumber: "Numéro de commande",
    delivery: "Livraison",
    price: "Prix",
    estimatedArrival: "Livraison estimée",
    dateToConfirm: "Date à confirmer",
    nextTitle: "La suite",
    steps: ["Commande confirmée", "Contrôle d'authenticité", "Préparation de l'envoi", "Remise à La Poste"],
    reassurance: [
      { title: "Authenticité contrôlée", text: "Chaque article est vérifié avant de vous être envoyé." },
      { title: "Retours et échanges", text: "Les conditions figurent sur notre page d'aide." },
    ],
    team: "L'équipe",
  },
  de: {
    order: "Bestellung",
    status: "Status",
    helpLink: "Hilfe, Lieferfristen und Rückgabe",
    styleId: "Artikelnummer",
    size: "Grösse",
    orderNumber: "Bestellnummer",
    delivery: "Lieferung",
    price: "Preis",
    estimatedArrival: "Voraussichtliche Lieferung",
    dateToConfirm: "Datum folgt",
    nextTitle: "So geht es weiter",
    steps: ["Bestellung bestätigt", "Echtheitsprüfung", "Versandvorbereitung", "Übergabe an die Post"],
    reassurance: [
      { title: "Echtheit geprüft", text: "Jeder Artikel wird geprüft, bevor er an Sie verschickt wird." },
      { title: "Rückgabe und Umtausch", text: "Die Bedingungen finden Sie auf unserer Hilfe-Seite." },
    ],
    team: "Ihr Team von",
  },
  en: {
    order: "Order",
    status: "Status",
    helpLink: "Help, delivery times and returns",
    styleId: "Style ID",
    size: "Size",
    orderNumber: "Order number",
    delivery: "Delivery",
    price: "Price",
    estimatedArrival: "Estimated delivery",
    dateToConfirm: "Date to be confirmed",
    nextTitle: "What happens next",
    steps: ["Order confirmed", "Authenticity check", "Preparing shipment", "Handed to Swiss Post"],
    reassurance: [
      { title: "Authenticity checked", text: "Every item is verified before it is sent to you." },
      { title: "Returns and exchanges", text: "The conditions are on our help page." },
    ],
    team: "The team at",
  },
};

export function chromeCopy(lang: MailLanguage): ChromeCopy {
  return CHROME[lang];
}

export function greeting(firstName: string | null | undefined, lang: MailLanguage): string {
  const name = String(firstName || "").trim();
  if (lang === "de") return name ? `Guten Tag ${name},` : "Guten Tag,";
  if (lang === "en") return name ? `Hello ${name},` : "Hello,";
  return name ? `Bonjour ${name},` : "Bonjour,";
}

/** "L'équipe Resell Lausanne" / "Ihr Team von Resell Lausanne" / "The team at Resell Lausanne". */
export function teamSignature(brandName: string, lang: MailLanguage): string {
  return `${CHROME[lang].team} ${brandName}`;
}

const PROMISE: Record<MailLanguage, Record<DeliveryPromise, string>> = {
  fr: { h48: "Express 48 h", express: "Express, 2 à 5 jours ouvrés", standard: "Standard" },
  de: { h48: "Express 48 h", express: "Express, 2 bis 5 Werktage", standard: "Standard" },
  en: { h48: "Express 48h", express: "Express, 2 to 5 working days", standard: "Standard" },
};

/** What the customer paid for, in words. Three cases, never two. */
export function deliveryPromiseLabel(promise: DeliveryPromise, lang: MailLanguage): string {
  return PROMISE[lang][promise];
}

export function money(amount: number, currency = "CHF"): string {
  return `${currency} ${amount.toFixed(2)}`;
}

/** Product title without the trailing size ("… - 42", "… – EU 42.5"): the size has its own row. */
export function titleWithoutSize(title: string, size?: string | null): string {
  let result = String(title || "");
  const s = String(size || "").replace(/umat/gi, "").trim();
  if (s) {
    const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`\\s*[-–]\\s*${escaped}$`, "i"), "").trim();
  }
  return result.replace(/\s*[-–]\s*(EU\s*)?\d+(?:[.,]\d+)?$/i, "").trim();
}
