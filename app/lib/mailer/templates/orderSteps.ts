import { resolveMailLanguage, type MailLanguage } from "@/app/lib/mailer/language";
import { mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import {
  chromeCopy,
  deliveryPromiseLabel,
  greeting,
  money,
  titleWithoutSize,
} from "@/app/lib/mailer/templates/copy";
import { renderMail, type MailDoc, type RenderedMail } from "@/app/lib/mailer/templates/mailLayout";
import type { StockXMilestoneEmailInput } from "@/app/lib/mailer/types";
import type { StockXState } from "@/app/lib/stockxTracking";
import { resolveSwissPostCustomerTracking } from "@/app/lib/swissPostCustomerTracking";

/**
 * The order-step mails: pair ordered, on its way to the check, being checked, on its way to Switzerland,
 * handed to Swiss Post. One mail per step, each saying what just happened. Rendered here, in the repo;
 * the Postmark-hosted templates `normal-ship` / `express-ship` are no longer used.
 */

function normalizePublicBaseUrl(raw: string | null | undefined): string | null {
  const value = String(raw || "").trim();
  if (!value) return null;
  const withProtocol = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(withProtocol);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return null;
    return `${url.origin}${url.pathname}`.replace(/\/$/, "");
  } catch {
    return null;
  }
}

function resolveTrackingBaseUrl(): string | null {
  return (
    normalizePublicBaseUrl(process.env.TRACKING_BASE_URL) ||
    normalizePublicBaseUrl(process.env.BRAND_HOME_URL) ||
    normalizePublicBaseUrl(process.env.NEXT_PUBLIC_BASE_URL) ||
    normalizePublicBaseUrl(process.env.APP_BASE_URL) ||
    normalizePublicBaseUrl(process.env.VERCEL_PROJECT_PRODUCTION_URL) ||
    normalizePublicBaseUrl(process.env.VERCEL_URL)
  );
}

function isCustomerTrackingEnabled(): boolean {
  const raw = String(process.env.CUSTOMER_TRACKING_LINK_ENABLED || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function addBusinessDays(date: Date | null, days: number): Date | null {
  if (!date || !Number.isFinite(days) || days <= 0) return date;
  const result = new Date(date.getTime());
  let added = 0;
  while (added < days) {
    result.setDate(result.getDate() + 1);
    const day = result.getDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return result;
}

function longDate(d: Date | null, lang: MailLanguage): string | null {
  if (!d) return null;
  try {
    const locale = lang === "de" ? "de-CH" : lang === "en" ? "en-CH" : "fr-CH";
    return d.toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Zurich" });
  } catch {
    return null;
  }
}

export function detectMailLanguage(input: StockXMilestoneEmailInput): MailLanguage {
  let domainMap: Record<string, string> | null = null;
  const mapRaw = (process.env.POSTMARK_LANGUAGE_DOMAIN_MAP || "").trim();
  if (mapRaw) {
    try {
      domainMap = JSON.parse(mapRaw) as Record<string, string>;
    } catch {
      domainMap = null;
    }
  }
  return resolveMailLanguage({
    override: process.env.POSTMARK_LANGUAGE_OVERRIDE,
    explicit: input.language,
    customerLocale: input.customerLocale,
    email: input.to,
    domainMap,
  });
}

type StepCopy = { headline: string; lead: string };

const STEP_COPY: Record<MailLanguage, Record<string, StepCopy>> = {
  fr: {
    PURCHASE_CONFIRMED: {
      headline: "Votre article est commandé",
      lead: "Nous l'avons commandé auprès d'un vendeur vérifié. Prochaine étape : le contrôle d'authenticité.",
    },
    EXPRESS_CONFIRMED: {
      headline: "Votre article est commandé",
      lead: "Votre commande Express suit un parcours accéléré vers la Suisse.",
    },
    SELLER_SHIPPED_TO_STOCKX: {
      headline: "Votre article part au contrôle",
      lead: "Le vendeur l'a expédié vers le centre de contrôle d'authenticité.",
    },
    STOCKX_VERIFIED_AND_SHIPPED: {
      headline: "Contrôle d'authenticité en cours",
      lead: "Votre article est examiné avant de partir vers la Suisse.",
    },
    DELIVERED_TO_SWISS_DISTRIBUTOR: {
      headline: "Authenticité confirmée",
      lead: "Votre article a passé le contrôle. Il est préparé pour son envoi vers la Suisse.",
    },
    EXPRESS_SHIPPED_TO_SWISS: {
      headline: "Votre article est en route vers la Suisse",
      lead: "Il voyage en acheminement accéléré.",
    },
    EXPRESS_DELIVERED_TO_SWISS: {
      headline: "Votre article est arrivé en Suisse",
      lead: "Nous préparons sa remise à La Poste.",
    },
    CUSTOMER_SHIPPED_LA_POSTE: {
      headline: "Votre colis est remis à La Poste",
      lead: "Suivez la livraison avec le bouton ci-dessous.",
    },
  },
  de: {
    PURCHASE_CONFIRMED: {
      headline: "Ihr Artikel ist bestellt",
      lead: "Wir haben ihn bei einem geprüften Verkäufer bestellt. Nächster Schritt: die Echtheitsprüfung.",
    },
    EXPRESS_CONFIRMED: {
      headline: "Ihr Artikel ist bestellt",
      lead: "Ihre Express-Bestellung ist auf dem beschleunigten Weg in die Schweiz.",
    },
    SELLER_SHIPPED_TO_STOCKX: {
      headline: "Ihr Artikel ist unterwegs zur Prüfung",
      lead: "Der Verkäufer hat ihn an das Prüfzentrum verschickt.",
    },
    STOCKX_VERIFIED_AND_SHIPPED: {
      headline: "Echtheitsprüfung läuft",
      lead: "Ihr Artikel wird geprüft, bevor er in die Schweiz verschickt wird.",
    },
    DELIVERED_TO_SWISS_DISTRIBUTOR: {
      headline: "Echtheit bestätigt",
      lead: "Ihr Artikel hat die Prüfung bestanden. Der Versand in die Schweiz wird vorbereitet.",
    },
    EXPRESS_SHIPPED_TO_SWISS: {
      headline: "Ihr Artikel ist unterwegs in die Schweiz",
      lead: "Er reist auf dem beschleunigten Weg.",
    },
    EXPRESS_DELIVERED_TO_SWISS: {
      headline: "Ihr Artikel ist in der Schweiz angekommen",
      lead: "Wir bereiten die Übergabe an die Post vor.",
    },
    CUSTOMER_SHIPPED_LA_POSTE: {
      headline: "Ihr Paket ist bei der Post",
      lead: "Verfolgen Sie die Lieferung über den Button unten.",
    },
  },
  en: {
    PURCHASE_CONFIRMED: {
      headline: "Your item is ordered",
      lead: "We ordered it from a verified seller. Next step: the authenticity check.",
    },
    EXPRESS_CONFIRMED: {
      headline: "Your item is ordered",
      lead: "Your Express order is on the fast route to Switzerland.",
    },
    SELLER_SHIPPED_TO_STOCKX: {
      headline: "Your item is on its way to the check",
      lead: "The seller has shipped it to the authenticity centre.",
    },
    STOCKX_VERIFIED_AND_SHIPPED: {
      headline: "Authenticity check in progress",
      lead: "Your item is being examined before it leaves for Switzerland.",
    },
    DELIVERED_TO_SWISS_DISTRIBUTOR: {
      headline: "Authenticity confirmed",
      lead: "Your item passed the check. It is being prepared for shipment to Switzerland.",
    },
    EXPRESS_SHIPPED_TO_SWISS: {
      headline: "Your item is on its way to Switzerland",
      lead: "It is travelling on the fast route.",
    },
    EXPRESS_DELIVERED_TO_SWISS: {
      headline: "Your item has arrived in Switzerland",
      lead: "We are preparing the handover to Swiss Post.",
    },
    CUSTOMER_SHIPPED_LA_POSTE: {
      headline: "Your parcel is with Swiss Post",
      lead: "Follow the delivery with the button below.",
    },
  },
};

const COMMON: Record<
  MailLanguage,
  {
    subjectOrder: string;
    genericLead: string;
    next: readonly string[];
    nextShipped: readonly string[];
    trackParcel: string;
    openTracking: string;
    trackingNumber: string;
  }
> = {
  fr: {
    subjectOrder: "Commande",
    genericLead: "Votre commande avance. Vous recevez un e-mail à chaque étape.",
    next: [
      "Vous recevez un e-mail automatique à chaque étape.",
      "La date de livraison estimée figure ci-dessus.",
      "Si rien n'est livré 48 h après cette date, écrivez-nous avec votre numéro de commande.",
    ],
    nextShipped: ["Le suivi de La Poste se met à jour après la prise en charge du colis."],
    trackParcel: "Suivre mon colis",
    openTracking: "Voir le suivi de ma commande",
    trackingNumber: "Numéro de suivi",
  },
  de: {
    subjectOrder: "Bestellung",
    genericLead: "Ihre Bestellung kommt voran. Sie erhalten bei jedem Schritt eine E-Mail.",
    next: [
      "Sie erhalten bei jedem Schritt eine automatische E-Mail.",
      "Das voraussichtliche Lieferdatum steht oben.",
      "Kommt 48 Stunden nach diesem Datum nichts an, schreiben Sie uns mit Ihrer Bestellnummer.",
    ],
    nextShipped: ["Die Sendungsverfolgung der Post wird aktualisiert, sobald das Paket übernommen ist."],
    trackParcel: "Sendung verfolgen",
    openTracking: "Bestellstatus ansehen",
    trackingNumber: "Sendungsnummer",
  },
  en: {
    subjectOrder: "Order",
    genericLead: "Your order is moving forward. You get an email at each step.",
    next: [
      "You get an automatic email at each step.",
      "The estimated delivery date is shown above.",
      "If nothing is delivered 48 hours after that date, write to us with your order number.",
    ],
    nextShipped: ["Swiss Post tracking updates once the parcel has been picked up."],
    trackParcel: "Track my parcel",
    openTracking: "View my order status",
    trackingNumber: "Tracking number",
  },
};

function lowerFirst(s: string): string {
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

/** German nouns keep their capital; French and English headlines go lower-case after the dash. */
function subjectFor(lang: MailLanguage, orderName: string, headline: string): string {
  return `${COMMON[lang].subjectOrder} ${orderName} — ${lang === "de" ? headline : lowerFirst(headline)}`;
}

export function buildOrderStepDoc(input: StockXMilestoneEmailInput, brand: MailBrand = mailBrand()): MailDoc {
  const lang = detectMailLanguage(input);
  const chrome = chromeCopy(lang);
  const common = COMMON[lang];
  const states = (input.stockxStates as StockXState[] | null) || null;
  const ov = input.templateOverrides;

  // The La Poste button appears only when the outbound Swiss Post fields are passed explicitly.
  // Never inferred from the supplier's inbound tracking.
  const outbound = resolveSwissPostCustomerTracking({
    trackingNumber: input.match.swissPostTrackingNumber || null,
    trackingUrl: input.match.swissPostTrackingUrl || null,
  });

  const completedCount = (() => {
    if (!states || states.length === 0) return 1;
    const done = states.filter((s) => {
      if (!s) return false;
      if (s.status === "UPCOMING" || s.progress === "UPCOMING") return false;
      return s.progress === "COMPLETED" || s.status === "SUCCESS";
    }).length;
    return Math.max(1, Math.min(3, done));
  })();
  const active = outbound
    ? 4
    : ov?.activeStepIndex
      ? Math.min(4, Math.max(1, ov.activeStepIndex))
      : completedCount;

  const stepKey = outbound ? "CUSTOMER_SHIPPED_LA_POSTE" : input.milestone.key;
  const step: StepCopy = STEP_COPY[lang][stepKey] ?? {
    headline: chrome.steps[active - 1] ?? chrome.steps[0],
    lead: common.genericLead,
  };
  const headline = (ov?.headline || "").trim() || step.headline;
  const lead = (ov?.statusNote || "").trim() || step.lead;

  const estimatedStart =
    ov?.estimatedArrivalStart !== undefined ? ov.estimatedArrivalStart : input.match.stockxEstimatedDelivery;
  const estimatedEnd =
    ov?.estimatedArrivalEnd !== undefined
      ? ov.estimatedArrivalEnd
      : input.match.stockxLatestEstimatedDelivery || input.match.stockxEstimatedDelivery;
  // An explicit window (delay, re-buy) is already final: no extra two-day pad for our own handling.
  const rawEta = Boolean(ov && (ov.estimatedArrivalStart !== undefined || ov.estimatedArrivalEnd !== undefined));
  const from = longDate(rawEta ? estimatedStart : addBusinessDays(estimatedStart, 2), lang);
  const to = longDate(rawEta ? estimatedEnd : addBusinessDays(estimatedEnd, 2), lang);
  const window = from && to && from !== to ? `${from} – ${to}` : to || from;

  const size = input.match.shopifySizeEU || input.match.stockxSizeEU || "";
  const price =
    typeof input.match.shopifyTotalPriceChf === "number" && Number.isFinite(input.match.shopifyTotalPriceChf)
      ? money(input.match.shopifyTotalPriceChf)
      : "";

  const trackingBase = resolveTrackingBaseUrl();
  const token = (input.match.customerTrackingToken || "").trim();
  const ownTracking = isCustomerTrackingEnabled() && token && trackingBase ? `${trackingBase}/track/${token}` : "";
  const cta = outbound?.trackingUrl
    ? { label: common.trackParcel, href: outbound.trackingUrl }
    : ownTracking
      ? { label: common.openTracking, href: ownTracking }
      : null;

  const overrideNext = [ov?.nextStep1, ov?.nextStep2, ov?.nextStep3]
    .map((s) => (s || "").trim())
    .filter(Boolean);
  // Lines two and three point at the date band: without a date they would point at nothing.
  const nextLines = overrideNext.length
    ? overrideNext
    : active === 4
      ? common.nextShipped
      : window
        ? common.next
        : common.next.slice(0, 1);

  return {
    lang,
    subject: (ov?.emailSubject || "").trim() || subjectFor(lang, input.match.shopifyOrderName, headline),
    preheader: (ov?.preheaderText || "").trim() || lead,
    orderName: input.match.shopifyOrderName,
    greeting: greeting(input.match.shopifyCustomerFirstName, lang),
    headline,
    lead,
    band: active < 4 && window ? { label: chrome.estimatedArrival, value: window } : null,
    tracker: { steps: chrome.steps, active },
    product: {
      title: titleWithoutSize(input.match.shopifyProductTitle || "", size),
      imageUrl: input.match.shopifyLineItemImageUrl,
      rows: [
        [chrome.styleId, input.match.shopifySku || input.match.stockxSkuKey || ""],
        [chrome.size, size],
        [chrome.orderNumber, input.match.shopifyOrderName],
        [chrome.delivery, input.deliveryPromise ? deliveryPromiseLabel(input.deliveryPromise, lang) : ""],
        [common.trackingNumber, outbound?.trackingNumber || ""],
        [chrome.price, price],
      ],
    },
    cta,
    next: { title: chrome.nextTitle, lines: nextLines },
    reassurance: true,
  };
}

export function buildOrderStepMail(input: StockXMilestoneEmailInput, brand: MailBrand = mailBrand()): RenderedMail {
  return renderMail(buildOrderStepDoc(input, brand), brand);
}
