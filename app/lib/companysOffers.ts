/**
 * From a page of the Companys shop to what we could sell: cost, price, quantity, or the reason why not.
 *
 *  cost   shop price + 5.50 delivery (free above 69 CHF)
 *  price  cost + 30 %, at least 15 CHF: what is sent to Galaxus, VAT excluded
 *  limit  the Galaxus customer never pays more than the brand's own normal price
 *  pieces half of what the shop has, rounded down: a last piece is never offered
 */
import { companysSourcesAgree } from "@/app/lib/companysCatalog";
import type { CompanysProduct, CompanysSize } from "@/app/lib/companysClient";
import { germanText, offerDescription, isValidEan13, offeredPieces, type ScrapedOffer } from "@/app/lib/scrapedShop";
import { companysKind, galaxusSizes } from "@/app/lib/scrapedShopKinds";
import { scraperMarginPercent } from "@/app/lib/scraperCheapFloor";

export const COMPANYS_SUPPLIER_KEY = "cpy";
export const COMPANYS_FREE_SHIPPING_ABOVE_CHF = 69;
export const COMPANYS_SHIPPING_CHF = 5.5;
export const COMPANYS_MIN_MARGIN_CHF = 15;
/** Galaxus shelf price over what we are paid, measured on our own articles on 2026-12-27 (1.10 to 1.18). */
export const GALAXUS_SHELF_OVER_NET = 1.14;

export type CompanysPrice = { buyChf: number; shippingChf: number; landedChf: number; sellChf: number; shelfChf: number };

const round2 = (n: number) => Math.round(n * 100) / 100;

export function companysPrice(buyChf: number): CompanysPrice | null {
  if (!Number.isFinite(buyChf) || buyChf <= 0) return null;
  const shippingChf = buyChf > COMPANYS_FREE_SHIPPING_ABOVE_CHF ? 0 : COMPANYS_SHIPPING_CHF;
  const landedChf = round2(buyChf + shippingChf);
  const percent = scraperMarginPercent(process.env.SCRAPER_CPY_MARGIN_PERCENT);
  const sellChf = round2(landedChf + Math.max(COMPANYS_MIN_MARGIN_CHF, (landedChf * percent) / 100));
  return { buyChf: round2(buyChf), shippingChf, landedChf, sellChf, shelfChf: round2(sellChf * GALAXUS_SHELF_OVER_NET) };
}

export type CompanysRefusal =
  | "bad_barcode"
  | "barcode_twice"
  | "sources_disagree"
  | "sold_out"
  | "last_piece"
  | "no_photo"
  | "above_normal_price"
  /** No Galaxus category (key rings, hair accessories, an unclear title). */
  | "no_category"
  /** A leg length Galaxus has no field for (« 34/LONG »). */
  | "size_unclear";

const GENDER: Record<string, string> = { FEMALE: "women", MALE: "men", UNISEX: "unisex" };

/** "BLUE + RED STRIPES" → "Blue + Red Stripes" */
export function companysColorName(value: string | null): string | null {
  return value ? value.toLowerCase().replace(/(^|[^\p{L}'’])(\p{L})/gu, (_, before: string, letter: string) => before + letter.toUpperCase()) : null;
}

export function refuseCompanysSize(product: CompanysProduct, size: CompanysSize): CompanysRefusal | null {
  if (!isValidEan13(size.gtin)) return "bad_barcode";
  if (!companysSourcesAgree(product, size)) return "sources_disagree";
  if (size.stock <= 0) return "sold_out";
  if (offeredPieces(size.stock) === 0) return "last_piece";
  if (!product.images.length) return "no_photo";
  const price = companysPrice(product.priceChf);
  if (!price || price.shelfChf > product.normalPriceChf) return "above_normal_price";
  return null;
}

function toOffer(product: CompanysProduct, size: CompanysSize, kind: string, sizeLabel: string): ScrapedOffer {
  const price = companysPrice(product.priceChf)!;
  const color = companysColorName(product.colorName);
  return {
    supplierVariantId: `${COMPANYS_SUPPLIER_KEY}_${size.gtin}`,
    providerKey: `${COMPANYS_SUPPLIER_KEY.toUpperCase()}_${size.gtin}`,
    gtin: size.gtin,
    supplierSku: `${product.styleNo}-${product.colorNo}`,
    price: price.sellChf,
    stock: offeredPieces(size.stock),
    sizeRaw: sizeLabel,
    supplierBrand: product.brand,
    supplierProductName: color ? `${product.title} – ${color}` : product.title,
    supplierProductType: `kind:${kind}`,
    supplierGender: GENDER[String(product.gender ?? "").toUpperCase()] ?? null,
    supplierColorway: [color, product.colorGroup].filter(Boolean).join(" / ") || null,
    images: product.images,
    sourceImageUrl: product.images[0]!,
    // "…_landed_cost" + buyChf / landedChf / productUrl: read by lib/profitability.ts and the purchase screens.
    manualNote: JSON.stringify({
      type: "companys_landed_cost",
      productUrl: product.url,
      buyChf: price.buyChf,
      shippingChf: price.shippingChf,
      landedChf: price.landedChf,
      sellPriceChf: price.sellChf,
      normalPriceChf: product.normalPriceChf,
      shopStock: size.stock,
      shopSize: size.size,
      shopShelf: [product.shopGroup?.label, product.modelGroup].filter(Boolean).join(" > ") || null,
      descriptionText: offerDescription(germanText(product.description) ?? `${product.title} von ${product.brand}.`, [
        ["Material", product.composition], ["Futter", product.lining], ["Füllung", product.filling], ["Passform", product.fit],
        ["Länge", product.length], ["Ärmel", product.sleeve], ["Pflege", product.care.map((c) => c.replace(/\.$/, "")).join(", ")],
      ]),
      material: product.composition,
    }),
  };
}

export type CompanysSelection = { offers: ScrapedOffer[]; notOffered: string[]; refused: Record<CompanysRefusal, number> };

export function selectCompanysOffers(products: CompanysProduct[]): CompanysSelection {
  const seen = new Map<string, number>();
  for (const p of products) for (const s of p.sizes) seen.set(s.gtin, (seen.get(s.gtin) ?? 0) + 1);
  const offers: ScrapedOffer[] = [];
  const notOffered = new Set<string>();
  const refused: Record<CompanysRefusal, number> = {
    bad_barcode: 0, barcode_twice: 0, sources_disagree: 0, sold_out: 0, last_piece: 0, no_photo: 0, above_normal_price: 0,
    no_category: 0, size_unclear: 0,
  };
  for (const product of products) {
    const kind = companysKind(product);
    const labels = kind ? galaxusSizes(product.sizes.map((s) => s.size), kind) : null;
    for (const size of product.sizes) {
      // One barcode on two different articles: we cannot know which one would arrive.
      const label = labels?.get(size.size) ?? null;
      const reason =
        refuseCompanysSize(product, size) ??
        (seen.get(size.gtin)! > 1 ? "barcode_twice" : !kind ? "no_category" : !label ? "size_unclear" : null);
      if (reason) {
        refused[reason]++;
        if (reason !== "bad_barcode") notOffered.add(`${COMPANYS_SUPPLIER_KEY}_${size.gtin}`);
      } else offers.push(toOffer(product, size, kind!, label!));
    }
  }
  return { offers, notOffered: [...notOffered], refused };
}
