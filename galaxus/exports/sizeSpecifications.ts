import {
  classifyGalaxusProductKind,
  isFootwearKind,
  isGalaxusLengthCmKind,
  requiresGalaxusSizeSpec,
  resolveGalaxusProductCategoryPath,
  type GalaxusProductKind,
} from "@/galaxus/exports/productClassification";
import { defaultGalaxusProductKind } from "@/galaxus/exports/galaxusCategoryPaths";
import { FALLBACK_SIZE_CHARTS } from "@/galaxus/kickdb/sizeCharts";
import "@/lib/warehouseSizeCharts";
import { chartSizeEu } from "@/lib/warehouse/sizeEu";

export const GALAXUS_CLOTHING_SIZE_KEY = "Clothing size";
export const GALAXUS_SHOE_SIZE_KEY = "Shoe size (EU)";
export const GALAXUS_LENGTH_CM_KEY = "Length (cm)";

type ExportClassificationInput = {
  supplierTitle?: string | null;
  supplierSku?: string | null;
  kickdbTitle?: string | null;
  kickdbDescription?: string | null;
  breadcrumbAliases?: string[] | null;
  productType?: string | null;
  brand?: string | null;
  sizeRaw?: string | null;
  supplierKey?: string | null;
  supplierProductType?: string | null;
};

function sanitizeText(value?: string | null): string {
  if (!value) return "";
  return String(value).replace(/[™®©]/g, "").replace(/\s+/g, " ").trim();
}

function resolveExportKind(input: ExportClassificationInput): GalaxusProductKind {
  // 1. KickDB structured signals (breadcrumbs/product_type/brand) — deterministic.
  // sizeRaw must be here too: the classifier never returns "unknown" (it falls back to the
  // supplier default), so without it an "XL" jersey became sneakers → Shoe size (EU)=XL while
  // the master feed (which passes sizeRaw) put it under Bekleidung.
  const structuredKind = classifyGalaxusProductKind({
    breadcrumbAliases: input.breadcrumbAliases ?? null,
    productType: input.productType ?? null,
    brand: input.brand ?? null,
    supplierKey: input.supplierKey ?? null,
    supplierProductType: input.supplierProductType ?? null,
    title: input.supplierTitle ?? input.kickdbTitle ?? null,
    sizeRaw: input.sizeRaw ?? null,
  });
  if (structuredKind !== "unknown") return structuredKind;
  // NER: the size already had its say. Asking again without it would answer "sneakers" for a water bottle.
  if (String(input.supplierKey ?? "").toLowerCase() === "ner") return "unknown";

  // 2. Supplier title regex.
  const supplierTitle = sanitizeText(input.supplierTitle);
  const supplierSku = sanitizeText(input.supplierSku);
  const supplierKind = classifyGalaxusProductKind({
    title: supplierTitle,
    category: supplierSku || null,
    brand: input.brand ?? null,
    supplierKey: input.supplierKey ?? null,
    supplierProductType: input.supplierProductType ?? null,
  });
  if (supplierKind !== "unknown") return supplierKind;

  // 3. KickDB title/description regex.
  const kickdbKind = classifyGalaxusProductKind({
    title: input.kickdbTitle ?? null,
    description: input.kickdbDescription ?? null,
    brand: input.brand ?? null,
    supplierKey: input.supplierKey ?? null,
  });
  if (kickdbKind !== "unknown") return kickdbKind;

  // 4. sizeRaw heuristic (numeric EU = footwear, alpha = apparel).
  return (
    classifyGalaxusProductKind({
      sizeRaw: input.sizeRaw ?? null,
      brand: input.brand ?? null,
      supplierKey: input.supplierKey ?? null,
    }) ?? defaultGalaxusProductKind(input.supplierKey)
  );
}

export function resolveGalaxusExportClassification(
  input: ExportClassificationInput
): { kind: GalaxusProductKind; categoryPath: string; isFootwear: boolean; requiresSizeSpec: boolean } {
  const supplierTitle = sanitizeText(input.supplierTitle);
  const kind = resolveExportKind(input);
  const categoryPath = resolveGalaxusProductCategoryPath({
    title: supplierTitle || input.kickdbTitle || null,
    description: input.kickdbDescription ?? null,
    breadcrumbAliases: input.breadcrumbAliases ?? null,
    productType: input.productType ?? null,
    brand: input.brand ?? null,
    sizeRaw: input.sizeRaw ?? null,
    supplierKey: input.supplierKey ?? null,
    supplierProductType: input.supplierProductType ?? null,
  });

  return {
    kind,
    categoryPath,
    isFootwear: isFootwearKind(kind),
    requiresSizeSpec: requiresGalaxusSizeSpec(kind),
  };
}

const FRACTIONAL_EU_SIZE_RE = /^\d+\s+\d+\s*\/\s*\d+$/;

/**
 * Adult charts only: the youth adidas and Nike charts do not line up by index, so pairing
 * them turned "37 1/2" into "32" and "30 2/3" into "23.5".
 */
function buildFractionalAdidasToGalaxusEuMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const gender of ["men", "women"] as const) {
    const adidas = FALLBACK_SIZE_CHARTS.find((entry) => entry.brand === "adidas" && entry.gender === gender);
    const standard = FALLBACK_SIZE_CHARTS.find((entry) => entry.brand === "Nike" && entry.gender === gender);
    if (!adidas || !standard) continue;

    const len = Math.min(adidas.sizes.EU.length, standard.sizes.EU.length);
    for (let i = 0; i < len; i += 1) {
      const adidasEu = adidas.sizes.EU[i]?.trim();
      const galaxusEu = standard.sizes.EU[i]?.trim();
      if (!adidasEu || !galaxusEu || !adidasEu.includes("/")) continue;
      map.set(adidasEu.replace(/\s+/g, " "), galaxusEu);
    }
  }
  return map;
}

const FRACTIONAL_ADIDAS_TO_GALAXUS_EU = buildFractionalAdidasToGalaxusEuMap();

function normalizeFootwearEuSizeLabel(value: string): string {
  return value.replace(/^EU\s+/i, "").replace(/\s+/g, " ").trim();
}

export function convertFractionalEuSizeForGalaxus(size: string): string {
  const normalized = size.replace(/\s+/g, " ").trim();
  if (!FRACTIONAL_EU_SIZE_RE.test(normalized)) return normalized;
  const [whole, fraction] = normalized.replace(/\s*\/\s*/, "/").split(" ");
  // A half is exact. Thirds are the adidas scale: use the adult chart, else the nearest half.
  if (fraction === "1/2") return `${whole}.5`;
  const fromChart = FRACTIONAL_ADIDAS_TO_GALAXUS_EU.get(`${whole} ${fraction}`);
  if (fromChart) return fromChart;
  return fraction === "1/3" || fraction === "2/3" ? `${whole}.5` : normalized;
}

/**
 * US -> EU for brands whose StockX/supplier payloads carry US sizes only. Galaxus only
 * accepts EU in the shoe size field. Women's sizes carry a "W" suffix in our data.
 * Sources: anta.com size guide, runrepeat.com size charts for On, Timberland and ANTA (men's and women's).
 */
type UsToEuChart = {
  men: Record<string, string>;
  women: Record<string, string>;
};

const US_TO_EU_CHARTS_BY_BRAND: Record<string, UsToEuChart> = {
  anta: {
    men: {
      "4": "36", "5": "37.5", "5.5": "38", "6.5": "39", "7": "40", "7.5": "40.5",
      "8": "41", "8.5": "42", "9": "42.5", "9.5": "43", "10": "44", "10.5": "44.5",
      "11": "45", "11.5": "45.5", "12": "46", "12.5": "47", "13": "47.5", "13.5": "48",
      "14": "48.5", "15": "49.5", "16": "50.5", "17": "51.5",
    },
    women: {
      "5": "35.5", "5.5": "36", "6": "36.5", "6.5": "37.5", "7": "38", "7.5": "38.5",
      "8": "39", "8.5": "40", "9.5": "41",
    },
  },
  on: {
    men: {
      "7": "40", "7.5": "40.5", "8": "41", "8.5": "42", "9": "42.5", "9.5": "43",
      "10": "44", "10.5": "44.5", "11": "45", "11.5": "46", "12": "47", "12.5": "47.5",
      "13": "48", "14": "49",
    },
    women: {
      "5": "36", "5.5": "36.5", "6": "37", "6.5": "37.5", "7": "38", "7.5": "38.5",
      "8": "39", "8.5": "40", "9": "40.5", "9.5": "41", "10": "42", "10.5": "42.5",
      "11": "43",
    },
  },
  timberland: {
    men: {
      "6": "39", "6.5": "39.5", "7": "40", "7.5": "41", "8": "41.5", "8.5": "42",
      "9": "43", "9.5": "43.5", "10": "44", "10.5": "44.5", "11": "45", "11.5": "45.5",
      "12": "46", "13": "47.5", "14": "49", "15": "50", "16": "51",
    },
    women: {
      "5": "35.5", "5.5": "36", "6": "37", "6.5": "37.5", "7": "38", "7.5": "38.5",
      "8": "39", "8.5": "39.5", "9": "40", "9.5": "41", "10": "41.5", "11": "42",
    },
  },
};

const US_TO_EU_BRAND_ALIASES: Record<string, string> = {
  anta: "anta",
  on: "on",
  "on running": "on",
  "on ag (on running)": "on",
  timberland: "timberland",
};

function usToEuChartForBrand(brand?: string | null): UsToEuChart | null {
  const key = US_TO_EU_BRAND_ALIASES[String(brand ?? "").trim().toLowerCase()];
  return key ? US_TO_EU_CHARTS_BY_BRAND[key] : null;
}

function lookupUsToEu(chart: UsToEuChart, sizeLabel: string): string | null {
  const normalized = sizeLabel.replace(/\s+Wide$/i, "").trim();
  const women = normalized.match(/^(\d+(?:\.\d+)?)W$/i);
  if (women?.[1]) return chart.women[women[1]] ?? null;
  return chart.men[normalized] ?? null;
}

function isEuNumericSize(value: string): boolean {
  if (!/^\d+(\.\d+)?$/.test(value)) return false; // pragma: allowlist secret
  const n = Number.parseFloat(value);
  return n >= 35 && n <= 52;
}

const KIDS_TITLE_RE = /\((?:GS|PS|TD|Kids?|Little Kids?|Big Kids?|Toddler|Infant|Baby|Preschool|Youth)\)|\bGS\b|\bkids?\b/i;
const GARMENT_SIZE_RE = /^(?:XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL|Small|Medium|Large)$/i;
/** A US shoe size as StockX writes it: « 10.5 », « 9.5W », « 5.5Y », « 13C », « 4K », « 10 2E », « 9.5 Wide ». */
const US_SHOE_SIZE_RE = /^(\d{1,2}(?:\.5)?)\s*([WYCK])?$/i;

/**
 * A bare number is an EU size from 19 up (EU kids sizes start there, US sizes stop at 18), a US size up to 15, and
 * between 16 and 18 EU only on a kids' shoe.
 */
function bareNumberIsEu(value: string, title?: string | null): boolean {
  const n = Number.parseFloat(value);
  if (n >= 19) return true;
  if (n <= 15) return false;
  return KIDS_TITLE_RE.test(String(title ?? ""));
}

/**
 * EU size of a US shoe size from the brand charts shared with the site (portable_product_upsert/size_charts.json):
 * « W » = women, « Y »/« C » = kids, « K » = kids (C from 10 up, Y below), else the title decides (« (Women's) », « (GS) »).
 * Null when no chart knows it: a US size is never sent in the EU field.
 */
function usShoeSizeToEu(value: string, brand?: string | null, title?: string | null): string | null {
  const cleaned = value.replace(/\s+(?:Wide|\d?E{1,4}|[24]E|B|D)$/i, "").trim();
  const m = US_SHOE_SIZE_RE.exec(cleaned);
  if (!m?.[1]) return null;
  let letter = (m[2] ?? "").toUpperCase();
  if (letter === "K") letter = Number.parseFloat(m[1]) >= 10 ? "C" : "Y";
  const eu = chartSizeEu({ brand, name: title ?? null, sizeLabel: `US ${m[1]}${letter}` });
  return eu ? convertFractionalEuSizeForGalaxus(eu) : null;
}

export function formatGalaxusSizeSpecValue(
  sizeRaw: string | null | undefined,
  kind: GalaxusProductKind,
  brand?: string | null,
  title?: string | null
): string | null {
  const trimmed = String(sizeRaw ?? "").trim();
  if (!trimmed) return null;

  if (isGalaxusLengthCmKind(kind)) {
    const match = trimmed.replace(/,/g, ".").match(/(\d{2,3}(?:\.\d+)?)/);
    if (!match?.[1]) return null;
    const cm = Number.parseFloat(match[1]);
    if (!Number.isFinite(cm) || cm < 80 || cm > 230) return null;
    return String(cm % 1 === 0 ? Math.round(cm) : cm);
  }

  if (isFootwearKind(kind)) {
    const withoutPrefix = normalizeFootwearEuSizeLabel(trimmed);
    if (!withoutPrefix) return null;
    if (/^(OS|ONE\s*SIZE)$/i.test(withoutPrefix)) return null;
    // A garment size on a shoe row is a classification slip: no shoe size rather than « L ».
    if (GARMENT_SIZE_RE.test(withoutPrefix)) return null;
    if (/^EU\s+/i.test(trimmed) || FRACTIONAL_EU_SIZE_RE.test(withoutPrefix)) {
      return convertFractionalEuSizeForGalaxus(withoutPrefix);
    }
    const usToEuChart = usToEuChartForBrand(brand);
    if (usToEuChart) {
      if (isEuNumericSize(withoutPrefix)) return withoutPrefix;
      const fromBrandChart = lookupUsToEu(usToEuChart, withoutPrefix);
      if (fromBrandChart) return fromBrandChart;
      return usShoeSizeToEu(withoutPrefix, brand, title);
    }
    if (/^\d+(\.\d+)?$/.test(withoutPrefix) && bareNumberIsEu(withoutPrefix, title)) return withoutPrefix;
    if (US_SHOE_SIZE_RE.test(withoutPrefix.replace(/\s+(?:Wide|\d?E{1,4}|[24]E|B|D)$/i, "").trim())) {
      return usShoeSizeToEu(withoutPrefix, brand, title);
    }
    return convertFractionalEuSizeForGalaxus(withoutPrefix);
  }

  return trimmed;
}

/**
 * Size keys requested in the Galaxus assortment-error report (15.10.2026 and 28.12.2026):
 * Galaxus product types for these kinds ask for their own size property, not Clothing size.
 */
const SIZE_KEY_BY_KIND: Partial<Record<GalaxusProductKind, string>> = {
  trousers: "Trouser size",
  outdoor_pants: "Trouser size",
  ski_pants: "Trouser size",
  langlauf_pants: "Trouser size",
  shorts: "Trouser size",
  bike_pants: "Trouser size",
  socks: "Shoe size",
  sport_socks: "Shoe size",
  sport_bra: "Bra size",
  swim_trunks: "Swimming trunks size",
  gloves: "Glove size",
  ski_gloves: "Glove size",
  jeans: "Trouser size",
  suit: "Suit size",
  bodysuit: "Body size",
  bikini: "Bikini size",
  bra: "Bra size",
  hosiery: "Stocking size",
};

export function resolveGalaxusSizeSpecKey(
  kind: GalaxusProductKind,
  title?: string | null,
  brand?: string | null
): string {
  if (isGalaxusLengthCmKind(kind)) return GALAXUS_LENGTH_CM_KEY;
  if (isFootwearKind(kind)) return GALAXUS_SHOE_SIZE_KEY;
  const text = String(title ?? "");
  if (kind === "swimsuit" && /\bbikinis?\b/i.test(text)) return "Bikini size";
  if (kind === "apparel" && /\b(?:blazers?|waistcoats?)\b/i.test(text)) return "Suit size";
  const key = SIZE_KEY_BY_KIND[kind];
  // Mascot makes workwear only: its trousers and shorts are "Workwear" at Galaxus.
  if (key === "Trouser size" && /^mascot\b/i.test(String(brand ?? "").trim())) return "Workwear size";
  return key ?? GALAXUS_CLOTHING_SIZE_KEY;
}

/** "Trouser size", "Glove size"…: a garment key other than the general "Clothing size". */
export function isOwnGarmentSizeKey(key: string): boolean {
  return key !== GALAXUS_CLOTHING_SIZE_KEY && key !== GALAXUS_SHOE_SIZE_KEY && key !== GALAXUS_LENGTH_CM_KEY;
}

/** Body height in cm by age, the scale printed on European children's clothes (EN 13402). */
const HEIGHT_BY_YEAR = [56, 80, 92, 98, 104, 110, 116, 122, 128, 134, 140, 146, 152, 158, 164, 170, 176];
const HEIGHT_BY_MONTH: Array<[number, number]> = [[0, 50], [2, 56], [3, 62], [6, 68], [9, 74], [12, 80], [18, 86], [24, 92], [36, 98]];
const AGE_RE = /^(\d{1,2})(YEARS?|MONTHS?)?(?:-(\d{1,2})(YEARS?|MONTHS?))?$/i;

function heightAtAge(age: number, months: boolean): number | null {
  if (!months) return age >= 1 ? (HEIGHT_BY_YEAR[age] ?? null) : null;
  return HEIGHT_BY_MONTH.find(([m]) => age <= m)?.[1] ?? null;
}

/**
 * Children's clothes: Galaxus shows them by body height only, the shops send ages. Checked on galaxus.ch 28.12.2026:
 * Name it « 122, 128 » / « 134, 140 » / « 146, 152 », Kappa 116 / 128 / 152 / 164, Joma 140 / 152: the scale below.
 * The error report does not prove that ages are refused: some brands pass with them, more slowly.
 * "8YEARS" → "128CM", "9-10YEARS" → "134-140CM", "12-18MONTHS" → "80-86CM", "XS(122-128)" → "122-128CM".
 * Null when the value is not a child's size; ages over 16 are adult sizes and stay as they are.
 */
export function childSizeToCm(value: string): string | null {
  const text = value.replace(/\s+/g, "");
  const height = /^(?:\d?X{0,4}[SL]|M)\((\d{2,3})-(\d{3})\)$/i.exec(text) ?? /^(\d{2,3})-(\d{3})CM\(\d+YEARS?\)$/i.exec(text);
  if (height) return `${height[1]}-${height[2]}CM`;
  const m = AGE_RE.exec(text);
  if (!m || !(m[2] || m[4])) return null;
  const lastUnit = m[4] ?? m[2]!;
  const from = heightAtAge(Number(m[1]), /^M/i.test(m[2] ?? lastUnit));
  const to = m[3] ? heightAtAge(Number(m[3]), /^M/i.test(lastUnit)) : from;
  if (!from || !to || to < from) return null;
  return from === to ? `${to}CM` : `${from}-${to}CM`;
}

/** Sizes of clothes as Galaxus reads them. "3 4/34" is a shop's broken "34/34"; "M(38/40)" is M; "XXXL" is refused, "3XL" is not. */
function cleanGarmentSize(value: string): string {
  const child = childSizeToCm(value);
  if (child) return child;
  const waist = /^(\d) (\d\/\d{2})$/.exec(value);
  if (waist) return `${waist[1]}${waist[2]}`;
  const letter = /^(\d?X{0,4}[SL]|M)\(\d{2}[-/]\d{2}\)$/i.exec(value)?.[1] ?? value;
  const many = /^(X{3,5})([SL])$/i.exec(letter);
  return many ? `${many[1].length}X${many[2].toUpperCase()}` : xxsFor2xs(letter);
}

/** Report of 30.12.2026: "2XS" is refused (trousers 0 of 707 accepted, bikinis 0 of 151, gloves 4 of 49), "XXS" passes. */
function xxsFor2xs(value: string): string {
  return /^2XS$/i.test(value) ? "XXS" : value;
}

const GARMENT_SIZE_KEYS = new Set([GALAXUS_CLOTHING_SIZE_KEY, "Trouser size", "Swimming trunks size", "Bikini size", "Suit size", "Workwear size"]);

/**
 * Shoe sizes the NER shops write their own way, some 2,200 of them on sale on 30.12.2026: "WIDE41" and "W43WIDE" are 41 and 43,
 * "462/3(12)" is 46 2/3 (US 12), "3 3/34" is the double size 33-34.
 */
export function cleanNerShoeSize(raw?: string | null): string {
  const size = String(raw ?? "").replace(/\s+/g, " ").trim();
  const wide = /^(?:WIDE ?(\d{2}(?:[.,]5)?)|W(\d{2})WIDE)$/i.exec(size);
  if (wide) return (wide[1] ?? wide[2])!;
  const youth = /^((?:1[6-9]|[2-4]\d)(?:[.,]5)?)Y$/i.exec(size); // Hoka children "38Y"
  if (youth) return youth[1]!;
  const third = /^(\d{2}) ?([12])\/3(?:\([\d.,]+\))?Y?$/i.exec(size);
  if (third) return `${third[1]} ${third[2]}/3`;
  const double = /^([1-5]) (\d)\/(\d{2})$/.exec(size);
  if (double) {
    const from = Number(`${double[1]}${double[2]}`);
    if (Number(double[3]) - from === 1) return `${from}-${double[3]}`;
  }
  return size;
}

/** NER sizes carry a French-sizing suffix ("34FR", "38FR"). */
function normalizeNerSizeValue(value: string): string {
  return value.replace(/^(\d{1,3}(?:[.,]\d)?)\s*FR$/i, "$1");
}

export function buildGalaxusSizeSpecRow(input: {
  providerKey: string;
  sizeRaw?: string | null;
  sizeNormalized?: string | null;
  supplierTitle?: string | null;
  supplierSku?: string | null;
  kickdbTitle?: string | null;
  kickdbDescription?: string | null;
  breadcrumbAliases?: string[] | null;
  productType?: string | null;
  brand?: string | null;
  supplierKey?: string | null;
  supplierProductType?: string | null;
}): { ProviderKey: string; SpecificationKey: string; SpecificationValue: string } | null {
  const providerKey = String(input.providerKey ?? "").trim();
  if (!providerKey) return null;

  const { kind, requiresSizeSpec } = resolveGalaxusExportClassification({
    supplierTitle: input.supplierTitle,
    supplierSku: input.supplierSku,
    kickdbTitle: input.kickdbTitle,
    kickdbDescription: input.kickdbDescription,
    breadcrumbAliases: input.breadcrumbAliases,
    productType: input.productType,
    brand: input.brand,
    sizeRaw: input.sizeRaw ?? input.sizeNormalized ?? null,
    supplierKey: input.supplierKey,
    supplierProductType: input.supplierProductType,
  });
  if (!requiresSizeSpec) return null;

  const nerShoe = String(input.supplierKey ?? "").toLowerCase() === "ner" && isFootwearKind(kind);
  const sizeValue =
    formatGalaxusSizeSpecValue(nerShoe ? cleanNerShoeSize(input.sizeRaw) : input.sizeRaw, kind, input.brand, input.supplierTitle ?? input.kickdbTitle) ??
    formatGalaxusSizeSpecValue(input.sizeNormalized, kind, input.brand, input.supplierTitle ?? input.kickdbTitle);
  if (!sizeValue) return null;
  const isNer = String(input.supplierKey ?? "").toLowerCase() === "ner";
  const key = resolveGalaxusSizeSpecKey(kind, input.supplierTitle ?? input.kickdbTitle, input.brand);
  const value = isNer ? normalizeNerSizeValue(sizeValue) : sizeValue;

  return {
    ProviderKey: providerKey,
    SpecificationKey: key,
    SpecificationValue: GARMENT_SIZE_KEYS.has(key) ? cleanGarmentSize(value) : key === "Glove size" ? xxsFor2xs(value) : value,
  };
}
