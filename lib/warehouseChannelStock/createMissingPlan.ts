import { classifyStockxCategory, TAXONOMY_GID_PREFIX } from "@/shopify/classify/stockxCategory";

/**
 * Pure part of the automatic creation of the warehouse barcodes Shopify does not carry (./createMissing.ts):
 * which size, which kind of article, which category, and the whole page (title, description, pictures with their
 * alt text, variants) when StockX does not know the article. No I/O here.
 */

export type MissingArticle = {
  gtinKey: string;
  gtin: string;
  name: string;
  brand: string | null;
  styleCode: string | null;
  colorway: string | null;
  sizeLabel: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  imageUrl: string | null;
  kickdbVariantId: string | null;
  /** Pairs on the shelf for this barcode (stock itself is written by the mirror, never here). */
  qty: number;
  /** The depositor's validated price (NULL for our own pairs). */
  priceChf: number | null;
  owner: string | null;
  enrichName: string | null;
  enrichBrand: string | null;
  enrichImages: string[];
};

export type ArticleKind = "shoes" | "socks" | "apparel" | "cards" | "other";

const SHOE_BRANDS = /^(nike|jordan|adidas|new balance|asics|puma|hoka|salomon|reebok|onitsuka tiger|converse|vans|saucony|mizuno|on running|dr\.? martens|timberland|ugg|birkenstock|crocs|yeezy)\b/i;

const LETTER_SIZE = /^(XXS|XS|S|M|L|XL|XXL|XXXL|2XL|3XL)$/i;

/**
 * Every page carries the « Taille » option. The shop theme shows its buy button only on a page that has an option:
 * a page made with Shopify's lone "Default Title" variant could not be bought (24 pages, found 2026-12-30). An
 * article sold without size gets the one value the rest of the catalogue already uses.
 */
export const SIZE_OPTION_NAME = "Taille";
export const NO_SIZE_VALUE = "One Size";

/** Style code compared without case, spaces, dashes or dots ("1203a899-103" = "1203A899103"). */
export function normStyle(value: string | null | undefined): string {
  return String(value ?? "").toUpperCase().replace(/[\s.\-_/]/g, "");
}

function cleanSize(value: string | null | undefined): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** An EU shoe size: "42", "42.5", "42,5", "36 2/3", optionally prefixed "EU" or "Shoe Size". */
export function parseEuSize(value: string | null | undefined): string | null {
  const s = cleanSize(value).replace(/^(?:EU|shoe size)\s*/i, "");
  const m = /^(\d{2})(?:([.,])(\d))?(?:\s+([12])\/3)?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 15 || n > 52) return null;
  if (m[4]) return `${m[1]} ${m[4]}/3`;
  return m[3] ? `${m[1]}.${m[3]}` : m[1];
}

/** A US shoe size from a label like "US 7", "US W 6.5", "US US W 6.5", "7Y". */
export function parseUsSize(value: string | null | undefined): { us: string; women: boolean } | null {
  const s = cleanSize(value);
  const m = /^(?:US\s+)+(W\s+|M\s+)?(\d{1,2}(?:\.\d)?[CY]?)$/i.exec(s);
  if (!m) return null;
  return { us: m[2].toUpperCase(), women: /^W/i.test(m[1] ?? "") };
}

export function euSizeOf(a: Pick<MissingArticle, "sizeEu" | "sizeLabel">): string | null {
  return parseEuSize(a.sizeEu) ?? parseEuSize(a.sizeLabel);
}

export function usSizeOf(a: Pick<MissingArticle, "sizeUs" | "sizeLabel">): string | null {
  return parseUsSize(a.sizeUs ? `US ${a.sizeUs}` : null)?.us ?? parseUsSize(a.sizeLabel)?.us ?? null;
}

/** What the article is, read from its name and size label (the warehouse has no department field). */
export function kindOf(a: Pick<MissingArticle, "name" | "sizeLabel" | "brand">): ArticleKind {
  const text = `${a.name} ${a.brand ?? ""}`.toLowerCase();
  const size = cleanSize(a.sizeLabel);
  if (/\bsocks?\b|chaussette|\bsocken\b/.test(text)) return "socks";
  // A size range (« 38-42 », « EU 43-46 ») is a sock size.
  if (/^(EU\s*)?\d{2}(?:[.,]\d)?\s*-\s*\d{2}(?:[.,]\d)?$/i.test(size)) return "socks";
  // « display » as a word of its own: a booster display is a box of cards, a DisplayPort cable is not.
  if (/pok[eé]mon|trading card|booster|\btcg\b|\bdisplays?\b|elite trainer|collection box|coffret/.test(text)) return "cards";
  // Toys, games and electronics: a shelf label like « 19.1 » must not turn a LEGO set into a sneaker page.
  if (/\b(lego|puzzle|board ?games?|jeu de soci[eé]t[eé]|brettspiel|dice|sleeves|plush|peluche|toys?|jouets?|spielzeug|c[aâ]bles?|kabel|lampe?|adapter|chargeur|charger|headphones?|earbuds?|[eé]couteurs|funkmodul)\b/.test(text)) return "other";
  if (/\b(veste|jacket|jacke|hoodie|hooded|sweat|pullover|t-?shirt|tee|pants?|pantalon|shorts?|parka|doudoune|puffer|vest|gilet|fleece|polaire|beanies?|bonnets?|m[uü]tzen?|caps?|casquettes?|hats?)\b/.test(text)) return "apparel";
  // « US M » is a letter size too: without this a Nike T-shirt fell through to the footwear-brand rule below.
  if (LETTER_SIZE.test(size.replace(/^(?:EU|US)\s*/i, ""))) return "apparel";
  if (euSizeOf(a as MissingArticle) || parseUsSize(size)) return "shoes";
  if (/\b(sneakers?|shoes?|chaussures?|schuhe|baskets?|buty|trainers?|boots?|runners?)\b/.test(text)) return "shoes";
  // A footwear brand with nothing saying otherwise is a shoe, even when the shelf label lost the size (« Unique »):
  // then the page waits for the pointure instead of becoming a sizeless « collectible ».
  if (SHOE_BRANDS.test(`${a.brand ?? ""} ${a.name}`)) return "shoes";
  return "other";
}

const KIND_PATH: Record<ArticleKind, string[]> = {
  shoes: ["sneakers"],
  socks: ["apparel", "undergarments", "socks"],
  apparel: ["apparel"],
  cards: ["trading-cards"],
  other: ["collectibles"],
};

function apparelPath(name: string): string[] {
  const t = name.toLowerCase();
  // Headwear is an accessory in the shop's categories: that is what puts it in the caps and beanies collection.
  if (/\b(beanies?|bonnets?|m[uü]tzen?)\b/.test(t)) return ["accessories", "headwear", "beanies"];
  if (/\b(caps?|casquettes?)\b/.test(t)) return ["accessories", "headwear", "caps"];
  if (/\bhats?\b/.test(t)) return ["accessories", "headwear"];
  if (/veste|jacket|jacke|parka|doudoune|puffer|coat|manteau/.test(t)) return ["apparel", "outerwear", "jackets-and-coats"];
  if (/\bvest\b|gilet/.test(t)) return ["apparel", "outerwear", "vest"];
  if (/hoodie|hooded|sweat|pullover|crewneck/.test(t)) return ["apparel", "tops", "hoodies-and-sweatshirts"];
  if (/t-?shirt|\btee\b/.test(t)) return ["apparel", "tops", "t-shirts"];
  if (/shorts?\b/.test(t)) return ["apparel", "bottoms", "shorts"];
  if (/pants?\b|pantalon|jogger/.test(t)) return ["apparel", "bottoms", "pants"];
  return ["apparel"];
}

const PRODUCT_TYPE: Record<ArticleKind, string> = {
  shoes: "Sneakers",
  socks: "Streetwear",
  apparel: "Streetwear",
  cards: "Collectibles",
  other: "Collectibles",
};

/** The legacy categories.product_category metafield the StockX pipeline writes (sneakers / streetwear / collectibles). */
const PRODUCT_CATEGORY: Record<ArticleKind, string> = {
  shoes: "sneakers",
  socks: "streetwear",
  apparel: "streetwear",
  cards: "collectibles",
  other: "collectibles",
};

/** Shopify taxonomy category + product type, with the same rules as the StockX classifier (shopify/classify). */
export function categoryOf(kind: ArticleKind, name: string): { categoryId: string | null; productType: string; productCategory: string } {
  const path = kind === "apparel" ? apparelPath(name) : KIND_PATH[kind];
  const c = classifyStockxCategory({ categories: path, title: name });
  return {
    categoryId: c ? `${TAXONOMY_GID_PREFIX}${c.target}` : null,
    productType: PRODUCT_TYPE[kind],
    productCategory: PRODUCT_CATEGORY[kind],
  };
}

/** Same model = same page: the style code, else the name without its size. */
export function groupKeyOf(a: Pick<MissingArticle, "styleCode" | "name" | "brand">): string {
  const style = normStyle(a.styleCode);
  if (style.length >= 5) return `style:${style}`;
  return `name:${String(a.name).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;
}

/** The value shown in the « Taille » option, or null for an article sold without size (one variant). */
export function optionValueOf(a: MissingArticle, kind: ArticleKind): string | null {
  if (kind === "shoes") return euSizeOf(a);
  // Shelf labels carry a system in front of a letter size (« US M »): the letter is the size.
  const size = cleanSize(a.sizeLabel).replace(/^(?:EU|US)\s*/i, "");
  if (!size || /^(unique|one size|os|default title)$/i.test(size)) return null;
  if (kind === "socks" && /^\d{2}(?:[.,]\d)?\s*-\s*\d{2}(?:[.,]\d)?$/.test(size)) return size.replace(/\s+/g, "");
  // Socks labelled with a letter and their range (« M(38-42) », « L (43-46) »): the range is what the customer reads.
  const sockRange = kind === "socks" ? size.match(/\((\d{2}(?:[.,]\d)?)\s*-\s*(\d{2}(?:[.,]\d)?)\)\s*$/) : null;
  if (sockRange) return `${sockRange[1]}-${sockRange[2]}`;
  if (kind === "apparel" && LETTER_SIZE.test(size)) return size.toUpperCase();
  if (kind === "socks" && LETTER_SIZE.test(size)) return size.toUpperCase();
  // Anything else (« Sprache: Französisch, Variation: Day ») is not a size: one variant, the name says the rest.
  return null;
}

/**
 * The selling price for a page made from data: the depositor's validated price. Supplier rows are not used: their
 * price is a purchase price (Pokémon 370 to 481 CHF depending on the supplier), not what the shop sells at. Our own
 * pairs StockX does not know wait for a price.
 */
export function sellPriceOf(a: MissingArticle): number | null {
  const p = a.priceChf;
  return p != null && Number.isFinite(p) && p > 0 ? Math.round(p * 100) / 100 : null;
}

export function slugify(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "Hoka One One" → "Hoka"; names keep the brand once. */
function displayBrand(brand: string | null): string {
  const b = String(brand ?? "").trim();
  if (/^hoka one one$/i.test(b)) return "Hoka";
  if (/^the pok[eé]mon company$/i.test(b)) return "Pokémon";
  return b;
}

/** A clean title: brand once at the front, marketplace noise removed. */
export function titleOf(a: Pick<MissingArticle, "name" | "brand" | "colorway">): string {
  let name = String(a.name ?? "")
    .replace(/\s+/g, " ")
    .replace(/\b(item details|produktdetails|détails du produit)\b.*$/i, "")
    .replace(/\s*[—–-]?\s*Sprache:\s*Französisch,?\s*Variation:\s*([^,]+)$/i, " – $1 (FR)")
    .replace(/\s*[—–-]?\s*Sprache:\s*Französisch$/i, " (FR)")
    .replace(/\s*[-–|]\s*$/, "")
    .trim();
  const brand = displayBrand(a.brand);
  if (brand && !name.toLowerCase().startsWith(brand.toLowerCase()) && !name.toLowerCase().startsWith(String(a.brand ?? "").toLowerCase())) {
    name = `${brand} ${name}`;
  }
  const color = String(a.colorway ?? "").trim();
  if (color && !name.toLowerCase().includes(color.toLowerCase())) name = `${name} ${color}`;
  return name.slice(0, 250);
}

const KIND_LABEL: Record<ArticleKind, string> = {
  shoes: "Sneakers",
  socks: "Chaussettes",
  apparel: "Vêtement",
  cards: "Cartes à collectionner",
  other: "Article",
};

const KIND_WORD: Record<ArticleKind, string> = {
  shoes: "paire",
  socks: "paire de chaussettes",
  apparel: "pièce",
  cards: "produit scellé",
  other: "article",
};

export type DataListing = {
  title: string;
  handle: string;
  vendor: string;
  productType: string;
  categoryId: string | null;
  descriptionHtml: string;
  seoTitle: string;
  seoDescription: string;
  tags: string[];
  metafields: Array<{ namespace: string; key: string; type: string; value: string }>;
  /** null = one variant without option. */
  optionName: string | null;
  variants: Array<{ gtinKey: string; gtin: string; option: string | null; price: number; sku: string }>;
  images: Array<{ url: string; alt: string }>;
};

/**
 * The whole Shopify page for articles StockX does not know (same model, several sizes → one page). Returns the
 * articles left out and why (no size, no price), so they are retried when the data comes. Null when nothing can be
 * created (no picture, no name).
 */
export function buildDataListing(group: MissingArticle[], images: string[]): { listing: DataListing | null; left: Array<{ a: MissingArticle; why: string }> } {
  const left: Array<{ a: MissingArticle; why: string }> = [];
  const head = group[0];
  if (!head) return { listing: null, left };
  const name = head.name?.trim() || head.enrichName?.trim() || "";
  const brand = head.brand?.trim() || head.enrichBrand?.trim() || "";
  if (!name) return { listing: null, left: group.map((a) => ({ a, why: "nom inconnu" })) };
  const pictures = [...new Set(images.filter((u) => /^https?:\/\//i.test(u)))].slice(0, 6);
  if (!pictures.length) return { listing: null, left: group.map((a) => ({ a, why: "aucune photo trouvée" })) };

  const kind = kindOf({ name, brand, sizeLabel: head.sizeLabel });
  // Same model, another size: same price when this barcode has none of its own.
  const siblingPrice = group.map(sellPriceOf).find((p) => p != null) ?? null;
  const sized = group.map((a) => ({ a, option: optionValueOf(a, kind), price: sellPriceOf(a) ?? siblingPrice }));
  const variants: DataListing["variants"] = [];
  const seenOption = new Set<string>();
  const style = String(head.styleCode ?? "").trim().toUpperCase();
  for (const s of sized) {
    if (kind === "shoes" && !s.option) {
      left.push({ a: s.a, why: `pointure inconnue (« ${s.a.sizeLabel ?? "?"} »)` });
      continue;
    }
    if (s.price == null) {
      left.push({ a: s.a, why: "aucun prix de vente (pair à nous, inconnue de StockX) : prix à fixer" });
      continue;
    }
    const key = s.option ?? "";
    if (seenOption.has(key)) {
      left.push({ a: s.a, why: `deux codes-barres pour la même taille « ${key || "unique"} »` });
      continue;
    }
    // One variant without option: only one article can go on such a page.
    if (!s.option && variants.length) {
      left.push({ a: s.a, why: "article sans taille déjà créé sur cette page" });
      continue;
    }
    seenOption.add(key);
    variants.push({
      gtinKey: s.a.gtinKey,
      gtin: s.a.gtin,
      option: s.option,
      price: s.price,
      sku: style ? (s.option ? `${style}-${s.option.replace(/\s+/g, "")}` : style) : s.a.gtin,
    });
  }
  if (!variants.length) return { listing: null, left };
  const optionName = variants.some((v) => v.option) ? "Taille" : null;
  if (optionName && variants.some((v) => !v.option)) {
    // Mixed sized / unsized: keep the sized ones on this page.
    for (const v of variants.filter((x) => !x.option)) left.push({ a: group.find((g) => g.gtinKey === v.gtinKey)!, why: "taille manquante" });
    variants.splice(0, variants.length, ...variants.filter((v) => v.option));
  }

  const title = titleOf({ name, brand, colorway: head.colorway });
  const { categoryId, productType, productCategory } = categoryOf(kind, title);
  const kids = /\((GS|PS|TD)\)/i.test(title) || /\bGS\b/.test(title);
  const label = KIND_LABEL[kind];
  const facts = [
    brand ? `<strong>Marque :</strong> ${esc(displayBrand(brand))}` : null,
    `<strong>Modèle :</strong> ${esc(title)}`,
    head.colorway ? `<strong>Coloris :</strong> ${esc(head.colorway)}` : null,
    style ? `<strong>Code style :</strong> ${esc(style)}` : null,
    `<strong>Catégorie :</strong> ${esc(kids && kind === "shoes" ? "Chaussures enfant > Sneakers" : label)}`,
    optionName ? `<strong>Tailles disponibles :</strong> ${esc(variants.map((v) => v.option).join(", "))}` : null,
  ].filter(Boolean);
  const intro =
    kind === "cards"
      ? `${esc(title)} : produit officiel, scellé d'origine, prêt à ouvrir ou à collectionner.`
      : `${esc(title)}${brand ? ` de ${esc(displayBrand(brand))}` : ""} : une ${KIND_WORD[kind]} neuve, contrôlée à la main dans notre entrepôt de Lausanne avant chaque envoi.`;
  const descriptionHtml =
    `<p>${intro}</p>\n<p>${facts.join("<br>")}</p>\n` +
    `<p>En stock en Suisse : expédition rapide depuis Lausanne. Article 100% authentique, neuf, dans son emballage d'origine.</p>`;
  const seoTitle = `${title} | Resell Lausanne Suisse`.slice(0, 70);
  const seoDescription = `${title} authentique, en stock en Suisse. ${label} ${displayBrand(brand)} neuf, expédié rapidement depuis Lausanne.`
    .replace(/\s+/g, " ")
    .slice(0, 320);
  const view = (i: number, n: number) => (n > 1 ? `, photo ${i + 1} sur ${n}` : "");
  const altBase = [title, style ? `(${style})` : null, `– ${label.toLowerCase()}${brand ? ` ${displayBrand(brand)}` : ""}`].filter(Boolean).join(" ");

  return {
    listing: {
      title,
      handle: slugify(title),
      vendor: displayBrand(brand) || "Resell Lausanne",
      productType,
      categoryId,
      descriptionHtml,
      seoTitle,
      seoDescription,
      tags: ["New"],
      metafields: [
        { namespace: "custom", key: "model", type: "single_line_text_field", value: title },
        ...(head.colorway ? [{ namespace: "custom", key: "colorway", type: "single_line_text_field", value: head.colorway }] : []),
        ...(style ? [{ namespace: "custom", key: "style_code", type: "single_line_text_field", value: style }] : []),
        { namespace: "categories", key: "product_category", type: "single_line_text_field", value: productCategory },
        { namespace: "global", key: "title_tag", type: "string", value: seoTitle },
        { namespace: "global", key: "description_tag", type: "string", value: seoDescription },
      ],
      optionName,
      variants,
      images: pictures.map((url, i) => ({ url, alt: `${altBase}${view(i, pictures.length)}`.slice(0, 512) })),
    },
    left,
  };
}

/** When an article may be tried again: never twice the same hour, a day when data was missing, then less and less. */
export function creationDue(
  state: { status: string; attempts: number; lastTriedAt: string | null } | null | undefined,
  now: number
): boolean {
  if (!state) return true;
  if (state.status === "DONE") return false;
  // Kept off the site by the gate, which is asked again on every pass: due as soon as it lets the barcode through.
  if (state.status === "OFF_SITE") return true;
  if (state.attempts >= 6) return false;
  if (!state.lastTriedAt) return true;
  const at = Date.parse(state.lastTriedAt.replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(state.lastTriedAt) ? "" : "Z"));
  if (!Number.isFinite(at)) return true;
  const wait = state.status === "NEEDS_DATA" ? 24 * 3_600_000 : 6 * 3_600_000 * Math.max(1, state.attempts);
  return now - at >= wait;
}
