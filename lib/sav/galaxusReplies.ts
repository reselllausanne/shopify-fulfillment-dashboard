import modeles from "@/docs/sav/modeles.json";
import type { GalaxusAssessment, GalaxusFacts } from "./galaxusRules";

/**
 * Replies to Galaxus's customer service, from the templates of docs/sav/modeles.json (the same text as the Gorgias
 * macros), with what the order file knows already filled in. What it cannot know stays in [brackets] for the SAV.
 * Galaxus's support writes in German or English: the templates exist in German and French.
 */

export type GalaxusLang = "de" | "fr";

type Template = { key: string; title: string; text: Record<GalaxusLang, string>; signature?: boolean };
const SRC = modeles as unknown as { signature: Record<GalaxusLang, string>; modeles: Template[] };

/** « SAV G1. Galaxus : … » → « G1 ». */
export const templateKey = (name: string | null | undefined): string | null => name?.match(/^SAV (\S+)\. /)?.[1] ?? null;

export const templateTitle = (key: string): string | null => SRC.modeles.find((m) => m.key === key)?.title ?? null;

const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Zurich" }) : null);

export type CreditNoteDone = { number: string; amount: number; invoices: string[] };

/** The template with the order's facts in place; null when the key is not a template. Pure. */
export function galaxusDraft(input: { key: string; lang: GalaxusLang; facts: GalaxusFacts; assessment: GalaxusAssessment; creditNote?: CreditNoteDone | null }): string | null {
  const t = SRC.modeles.find((m) => m.key === input.key);
  if (!t) return null;
  const { facts: f, assessment: a, lang } = input;
  let text = t.text[lang];
  const put = (placeholder: string, value: string | null | undefined, all = true) => {
    if (!value) return;
    text = all ? text.split(placeholder).join(value) : text.replace(placeholder, value);
  };
  put(lang === "de" ? "[Galaxus-Nr.]" : "[n° Galaxus]", f.galaxusOrderId);

  const parcel = f.shipments.find((s) => s.tracking) ?? null;
  // Templates about a parcel already sent: its number, link and date.
  if (["G1", "G4", "15b"].includes(t.key) && parcel?.tracking) {
    put(lang === "de" ? "[Nr.]" : "[n° de suivi]", parcel.tracking, lang !== "de");
    put(lang === "de" ? "[Link]" : "[lien de suivi]", parcel.trackingUrl);
    put(lang === "de" ? "[Datum]" : "[date]", day(parcel.shippedAt));
  }
  if (t.key === "G2") put(lang === "de" ? "[Datum]" : "[date]", day(a.expectedBy));
  if ((t.key === "G3" || t.key === "G3b") && input.creditNote) {
    const c = input.creditNote;
    put(lang === "de" ? "[GCN-Nr.]" : "[n° GCN]", c.number);
    put(lang === "de" ? "[Betrag]" : "[montant]", c.amount.toFixed(2));
    put(lang === "de" ? "[GINVO-Nr.]" : "[n° GINVO]", c.invoices.join(", "));
  }
  return t.signature === false ? text : `${text}${SRC.signature[lang]}`;
}

/** Placeholders left for the SAV to fill, e.g. « [n° de dossier] ». */
export const placeholdersLeft = (text: string): string[] => Array.from(new Set(text.match(/\[[^\]\n]{1,40}\]/g) ?? []));
