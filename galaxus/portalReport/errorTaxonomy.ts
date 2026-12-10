/**
 * Normalised taxonomy for Galaxus Partner Portal "Assortment errors" rows.
 *
 * The portal export is localised (EN/DE/FR depending on the logged-in UI language) and the
 * wording changes over time, so we map free-text titles to a small stable code. Rules are
 * evaluated in order on a lowercased, diacritics-free string; first match wins. Titles that
 * match nothing fall back to the description / feed field, then to OTHER (and stay visible
 * with their raw `errorTitle`).
 */

export const GALAXUS_ERROR_CODES = [
  "SPEC_MISSING",
  "IMAGE_MISSING",
  "IMAGE_PLACEHOLDER",
  "IMAGE_LOWRES",
  "IMAGE_DOWNLOAD",
  "CATEGORY",
  "GTIN_INVALID",
  "GTIN_MISSING",
  "BRAND",
  "PRICE_RANGE",
  "TITLE_LEN",
  "TITLE_MISSING",
  "COMPLIANCE",
  "PARTNER_CANCEL",
  "OUT_OF_STOCK",
  "OTHER",
] as const;

export type GalaxusErrorCode = (typeof GALAXUS_ERROR_CODES)[number];

/** Human label (FR) for the dashboard. */
export const GALAXUS_ERROR_CODE_LABEL: Record<GalaxusErrorCode, string> = {
  SPEC_MISSING: "Specs manquantes",
  IMAGE_MISSING: "Image absente",
  IMAGE_PLACEHOLDER: "Image logo/placeholder",
  IMAGE_LOWRES: "Image trop petite",
  IMAGE_DOWNLOAD: "Image non téléchargeable",
  CATEGORY: "Catégorie/type produit",
  GTIN_INVALID: "GTIN invalide",
  GTIN_MISSING: "GTIN absent",
  BRAND: "Marque",
  PRICE_RANGE: "Prix hors plage",
  TITLE_LEN: "Titre trop long",
  TITLE_MISSING: "Titre absent",
  COMPLIANCE: "Conformité",
  PARTNER_CANCEL: "Annulation partenaire",
  OUT_OF_STOCK: "Hors stock chez nous",
  OTHER: "Autre",
};

export function foldText(value: string | null | undefined): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

type Rule = { code: GalaxusErrorCode; re: RegExp };

// Order matters: specific before generic.
const TITLE_RULES: Rule[] = [
  { code: "PARTNER_CANCEL", re: /partner-side (product )?cancel|stornierung.*partner|annulation.*partenaire|partnerseitig/ },
  { code: "GTIN_MISSING", re: /gtin (is )?missing|gtin fehlt|gtin (est )?manquant|gtin absent|fehlende gtin/ },
  {
    code: "GTIN_INVALID",
    re: /gtin.*(not globally valid|only zeros|is wrong|invalid)|gtin.*(nicht global|nur null|falsch|ungultig)|gtin.*(non valide|invalide|que des zeros|incorrect|erron)|ean.*(invalid|ungultig)/,
  },
  { code: "PRICE_RANGE", re: /(purchase )?price.*(outside|valid range|out of range)|(einkaufs)?preis.*(ausserhalb|gultigen bereich)|prix.*(hors|plage)/ },
  { code: "TITLE_LEN", re: /(maximum )?length.*(product )?name|name.*(too long|exceeded)|produktname.*(lang|lange)|longueur.*nom|nom.*trop long/ },
  { code: "TITLE_MISSING", re: /(product )?name (is )?missing|produktname fehlt|nom du produit (est )?manquant|titre manquant|name is missing/ },
  { code: "IMAGE_LOWRES", re: /resolution.*(too low|cropping)|aufloesung.*(zu niedrig|beschnitt)|auflosung.*(zu niedrig|beschnitt)|resolution.*(trop faible|rognage)/ },
  { code: "IMAGE_PLACEHOLDER", re: /logo or (a )?placeholder|logo.*platzhalter|logo.*espace reserve|placeholder|platzhalter/ },
  { code: "IMAGE_DOWNLOAD", re: /image download|download.*image|bild.*(herunterlad|download)|telechargement.*image|image.*telecharg/ },
  { code: "IMAGE_MISSING", re: /image (is )?missing|missing image|bild fehlt|fehlendes bild|image manquante|image absente|aucune image/ },
  { code: "BRAND", re: /\bbrand\b|\bmarke\b|\bmarque\b/ },
  {
    code: "COMPLIANCE",
    re: /complian|konformitat|konformitaet|conformite|compliance|blocked due to unmet|nicht konform|non conforme/,
  },
  {
    code: "CATEGORY",
    re: /product type|produkttyp|type de produit|categor|kategorie|productcategory/,
  },
  {
    code: "SPEC_MISSING",
    re: /property value|specification|eigenschaft|merkmal|spezifikation|valeur.*propriete|caracteristique|attribut/,
  },
  {
    code: "OUT_OF_STOCK",
    re: /out of stock|not in stock|nicht an lager|nicht auf lager|kein lagerbestand|rupture de stock|hors stock|stock or a future restock/,
  },
];

const FIELD_FALLBACK: Array<{ code: GalaxusErrorCode; re: RegExp }> = [
  { code: "GTIN_INVALID", re: /^gtin$/ },
  { code: "SPEC_MISSING", re: /specificationvalue|specificationkey/ },
  { code: "CATEGORY", re: /providercategorypath|productcategory/ },
  { code: "IMAGE_MISSING", re: /image|bild/ },
  { code: "BRAND", re: /brand/ },
  { code: "PRICE_RANGE", re: /purchaseprice/ },
  { code: "TITLE_LEN", re: /producttitle|marketingtitle/ },
];

export function normalizeErrorCode(input: {
  title?: string | null;
  description?: string | null;
  feedField?: string | null;
}): GalaxusErrorCode {
  const title = foldText(input.title);
  if (title) {
    for (const rule of TITLE_RULES) if (rule.re.test(title)) return rule.code;
  }
  const desc = foldText(input.description);
  if (desc && !title) {
    for (const rule of TITLE_RULES) if (rule.re.test(desc)) return rule.code;
  }
  const field = foldText(input.feedField).replace(/[^a-z_,]/g, "");
  if (field && !title) {
    for (const f of FIELD_FALLBACK) if (f.re.test(field.split(",")[0] ?? "")) return f.code;
  }
  return "OTHER";
}

/** Supplier code = ProviderKey prefix before the first underscore (`NER_0000…` -> `NER`). */
export function supplierKeyFromProviderKey(providerKey: string | null | undefined): string | null {
  const key = String(providerKey ?? "").trim();
  if (!key) return null;
  const i = key.indexOf("_");
  const prefix = (i < 0 ? key : key.slice(0, i)).toUpperCase();
  return /^[A-Z0-9]{2,6}$/.test(prefix) && i > 0 ? prefix : null;
}
