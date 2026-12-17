/**
 * Pure helpers for the nightly product sync (see categorySync.ts):
 * - who a product is for (Homme / Femme / Enfant collections), from StockX's own gender;
 * - one spelling per brand (vendor), whatever StockX sent at creation.
 */
import { stockxCategoryPath } from "./stockxCategory";

/** Product metafield custom.audience: drives the Homme / Femme / Enfant collections. */
export const AUDIENCE_NAMESPACE = "custom";
export const AUDIENCE_KEY = "audience";
export const AUDIENCE_VALUES = ["homme", "femme", "enfant", "mixte"] as const;
export type Audience = (typeof AUDIENCE_VALUES)[number];

/** Only things people wear get an audience: a figurine or a card is for nobody in particular. */
const WEARABLE_DEPARTMENTS = new Set(["sneakers", "shoes", "apparel", "accessories"]);

const GENDER_TO_AUDIENCE: Record<string, Audience> = {
  men: "homme",
  women: "femme",
  kids: "enfant",
  unisex: "mixte",
};

/** null = no audience (not wearable, or StockX gives no gender). */
export function audienceFor(categories: unknown, gender: string | null | undefined): Audience | null {
  const department = stockxCategoryPath(categories)[0];
  if (!department || !WEARABLE_DEPARTMENTS.has(department)) return null;
  return GENDER_TO_AUDIENCE[String(gender ?? "").trim().toLowerCase()] ?? null;
}

/**
 * Same brand, several spellings (StockX itself is not consistent). Keys are lower-case with
 * underscores and extra spaces folded; values are the spelling the store keeps (the most used one).
 */
const VENDOR_ALIASES: Record<string, string> = {
  hoka: "Hoka One One",
  "mont blanc": "Montblanc",
  "resell lausanne": "Resell Lausanne",
  ami: "Ami Paris",
  "disney lorcana tcg": "Disney Lorcana",
  "flesh and blood": "Flesh and Blood TCG",
  "topps chrome": "Topps",
  "bandai namco": "Bandai",
  "bandai dragon ball super tcg": "Bandai",
  "broken planet market": "Broken Planet",
  "fear of god essentials": "Fear of God",
  "nike sb": "Nike",
};

const foldVendor = (v: string) => v.replace(/_/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

/** The store's spelling for this vendor, or null when it is already right. */
export function canonicalVendor(vendor: string | null | undefined): string | null {
  const raw = String(vendor ?? "");
  if (!raw.trim()) return null;
  const canonical = VENDOR_ALIASES[foldVendor(raw)];
  if (canonical) return canonical === raw ? null : canonical;
  const trimmed = raw.replace(/\s+/g, " ").trim();
  return trimmed === raw ? null : trimmed;
}
