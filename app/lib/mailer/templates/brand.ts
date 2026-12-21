import type { MailLanguage } from "@/app/lib/mailer/language";

/**
 * Everything a customer mail says about the shop itself. One place, so a change of shop name, logo or
 * address is one edit (or one env change) and no mail keeps the old one.
 */
export type MailBrand = {
  name: string;
  homeUrl: string;
  /** Empty: the header shows the shop name as text. Set BRAND_LOGO_URL to show a picture instead. */
  logoUrl: string;
  supportEmail: string;
  /** Postal address of the sender, one line, without the country. */
  address: string;
  founderName: string;
  colors: {
    canvas: string;
    card: string;
    ink: string;
    muted: string;
    line: string;
    soft: string;
    accent: string;
    onAccent: string;
  };
};

function env(name: string, fallback: string): string {
  const v = String(process.env[name] || "").trim();
  return v || fallback;
}

function publicUrl(raw: string): string {
  const v = raw.trim().replace(/\/$/, "");
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

export function mailBrand(): MailBrand {
  return {
    name: env("BRAND_NAME", "Resell Lausanne"),
    homeUrl: publicUrl(env("BRAND_SHOP_URL", "https://www.resell-lausanne.ch")),
    logoUrl: env("BRAND_LOGO_URL", ""),
    supportEmail: env("SUPPORT_EMAIL", env("POSTMARK_FROM_EMAIL", "")),
    address: env("BRAND_ADDRESS", "Chemin de Bas de Plan 6, 1030 Bussigny"),
    founderName: env("BRAND_FOUNDER_NAME", "Théo"),
    colors: {
      canvas: "#f3f2ef",
      card: "#ffffff",
      ink: "#111111",
      muted: "#6b7280",
      line: "#e7e5e0",
      soft: "#f7f6f3",
      accent: env("BRAND_ACCENT_COLOR", "#111111"),
      onAccent: "#ffffff",
    },
  };
}

const COUNTRY: Record<MailLanguage, string> = { fr: "Suisse", de: "Schweiz", en: "Switzerland" };

export function brandAddressLine(brand: MailBrand, lang: MailLanguage): string {
  return `${brand.name}, ${brand.address}, ${COUNTRY[lang]}`;
}

/** Storefront page in the customer's language: French has no prefix, German and English have one. */
export function shopPageUrl(brand: MailBrand, lang: MailLanguage, path: string): string {
  const prefix = lang === "fr" ? "" : `/${lang}`;
  return `${brand.homeUrl}${prefix}${path.startsWith("/") ? path : `/${path}`}`;
}

export function faqUrl(brand: MailBrand, lang: MailLanguage): string {
  return shopPageUrl(brand, lang, "/pages/faq");
}
