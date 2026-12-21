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
  /**
   * Usual delivery time of a standard order, in working days, e.g. [7, 12]. Null until the shop owner
   * gives it (BRAND_STANDARD_DAYS="7-12"): no mail states a window that nobody decided.
   */
  standardDays: readonly [number, number] | null;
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

type EnvSource = Record<string, string | undefined>;

function read(source: EnvSource, name: string, fallback: string): string {
  const v = String(source[name] || "").trim();
  return v || fallback;
}

function publicUrl(raw: string): string {
  const v = raw.trim().replace(/\/$/, "");
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

function dayRange(raw: string): readonly [number, number] | null {
  const m = raw.match(/^\s*(\d{1,2})\s*[-–]\s*(\d{1,2})\s*$/);
  if (!m) return null;
  const min = Number(m[1]);
  const max = Number(m[2]);
  return min > 0 && max >= min ? [min, max] : null;
}

/** `source` is the environment by default; pass `{}` for the shop's built-in settings only. */
export function mailBrand(source: EnvSource = process.env): MailBrand {
  const env = (name: string, fallback: string) => read(source, name, fallback);
  return {
    name: env("BRAND_NAME", "Resell Lausanne"),
    homeUrl: publicUrl(env("BRAND_SHOP_URL", "https://www.resell-lausanne.ch")),
    logoUrl: env("BRAND_LOGO_URL", ""),
    supportEmail: env("SUPPORT_EMAIL", env("POSTMARK_FROM_EMAIL", "")),
    address: env("BRAND_ADDRESS", "Chemin de Bas de Plan 6, 1030 Bussigny"),
    founderName: env("BRAND_FOUNDER_NAME", "Théo"),
    standardDays: dayRange(env("BRAND_STANDARD_DAYS", "")),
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
