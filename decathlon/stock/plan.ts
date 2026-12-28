import { isAllowedDecathlonBrand } from "@/decathlon/exports/brands";
import { gtinKey } from "@/lib/warehouse/pairChoice";
import { resolveInStockFixedPrice } from "@/shopify/inventory/inStockFixedPrice";
import { decathlonListPrice } from "./pricing";

/**
 * From the warehouse count (WarehouseChannelStock) to the offers Decathlon may show. PURE.
 * One offer per barcode, its own offer code `WHS_<barcode>`: an offer with any other code is not ours to keep online.
 */
export const DECATHLON_SKU_PREFIX = "WHS_";

export type StockRow = {
  gtinKey: string;
  gtin: string;
  name: string;
  brand: string | null;
  sizeLabel: string | null;
  qty: number;
  /** Price in force of the next pair; null = none set (the catalogue would decide: never on Decathlon). */
  priceChf: number | null;
  nextOwner: string | null;
};

/**
 * What we last knew of an offer: from the last accepted push, corrected by the read-back of the live offers.
 * productStatus: KNOWN = its product page sells; HIDDEN = Decathlon has the page but does not show it (not validated
 * yet, or refused); UNKNOWN = no page for this barcode.
 */
export type OfferState = { sku: string; ean: string | null; productStatus: string | null; stock: number | null; price: number | null };

export const EXCLUSIONS = {
  ADIDAS: "adidas : interdit chez Decathlon par contrat",
  BRAND: "marque hors de la liste acceptée par Decathlon",
  ONITSUKA: "Onitsuka : codes-barres pas fiables chez Decathlon",
  REMOVED: "retiré de Decathlon à la main (Admin, « Où c'est en vente »)",
  NO_PRICE: "pas de prix fixé à l'entrepôt",
  OVER_CAP: "prix au-dessus du plafond de 400 CHF",
  NOT_IN_CATALOGUE: "fiche absente du catalogue Decathlon",
  HIDDEN: "fiche pas validée ou refusée par Decathlon : l'offre est prête, elle s'affichera si la fiche est validée",
} as const;
export type Exclusion = keyof typeof EXCLUSIONS;

export type Target = { sku: string; gtinKey: string; ean: string; visible: boolean; name: string; sizeLabel: string | null; owner: string | null; qty: number; priceChf: number; payoutChf: number; warehousePriceChf: number };
export type Excluded = { gtinKey: string; name: string; sizeLabel: string | null; qty: number; reason: Exclusion };

export const decathlonSku = (key: string): string => {
  const k = gtinKey(key);
  return `${DECATHLON_SKU_PREFIX}${k.padStart(k.length > 12 ? 13 : 12, "0")}`;
};

/**
 * The offer codes a barcode may use. Decathlon often has two product pages for one barcode (12 and 13 digits), and
 * Mirakl ties an offer code to one page for ever, even after a deletion: the second page needs its own code.
 */
export function skuForms(key: string): string[] {
  const k = gtinKey(key);
  return [...new Set([decathlonSku(k), `${DECATHLON_SKU_PREFIX}${k.padStart(13, "0")}`])];
}

/** The offer to use for a barcode: the page that sells now, else one that may, else a hidden one waiting for Decathlon. */
export function pageOf(states: Map<string, OfferState>, key: string): OfferState | null {
  const pages = skuForms(key).flatMap((sku) => states.get(sku) ?? []).filter((s) => s.ean && (s.productStatus === "KNOWN" || s.productStatus === "HIDDEN"));
  const sells = pages.filter((s) => s.productStatus === "KNOWN");
  return sells.find((s) => (s.stock ?? 0) > 0) ?? sells[0] ?? pages[0] ?? null;
}

/** New pages found for a barcode, each given a free offer code; a code already tied to a page keeps it. */
export function assignPages(states: Map<string, OfferState>, key: string, eans: string[]): OfferState[] {
  const forms = skuForms(key);
  const known = forms.flatMap((sku) => states.get(sku) ?? []);
  // A page that had disappeared and is back.
  const back = known.filter((s) => s.ean && s.productStatus === "UNKNOWN" && eans.includes(s.ean)).map((s) => ({ ...s, productStatus: "KNOWN" }));
  const taken = new Set(known.flatMap((s) => s.ean ?? []));
  const free = forms.filter((sku) => !states.get(sku)?.ean);
  const added = [...back, ...eans.filter((ean) => !taken.has(ean)).slice(0, free.length).map((ean, i): OfferState => ({ sku: free[i], ean, productStatus: "KNOWN", stock: null, price: null }))];
  for (const s of added) states.set(s.sku, s);
  return added;
}

/** Spellings Decathlon's catalogue may hold for a barcode, the 13-digit EAN first. */
export function eanForms(key: string): string[] {
  const k = gtinKey(key);
  if (!k) return [];
  return [...new Set([k.padStart(13, "0"), ...(k.length <= 12 ? [k.padStart(12, "0")] : [])])];
}

/** The warehouse often holds no brand: the name starts with it (« Jordan 4 Retro… », « Air Jordan 1… », « Hoka One One… »). */
const NAME_BRANDS: [RegExp, string][] = [
  [/^(air )?jordan\b/i, "JORDAN"],
  [/^nike\b/i, "NIKE"],
  [/^asics\b/i, "ASICS"],
  [/^saucony\b/i, "SAUCONY"],
  [/^new balance\b/i, "NEW BALANCE"],
  [/^puma\b/i, "PUMA"],
  [/^brooks\b/i, "BROOKS"],
  [/^hoka\b/i, "HOKA"],
  [/^salomon\b/i, "SALOMON"],
  [/^(on running|on cloud\w*)\b/i, "ON"],
  [/^crocs\b/i, "CROCS"],
  [/^converse\b/i, "CONVERSE"],
  [/^vans\b/i, "VANS"],
  [/^(the )?north face\b/i, "THE NORTH FACE"],
  [/^timberland\b/i, "TIMBERLAND"],
  [/^arc'?teryx\b/i, "ARC'TERYX"],
  [/^mizuno\b/i, "MIZUNO"],
  [/^under armou?r\b/i, "UNDER ARMOUR"],
  [/^lululemon\b/i, "LULULEMON"],
  [/^onitsuka\b/i, "ONITSUKA TIGER"],
];
const BRAND_WORDS: Record<string, string> = { "HOKA ONE ONE": "HOKA", "ON RUNNING": "ON", "361 DEGREES": "361°", "AIR JORDAN": "JORDAN" };

export function brandVerdict(row: Pick<StockRow, "name" | "brand">): Exclusion | null {
  const said = String(row.brand ?? "").trim().toUpperCase();
  const all = `${said} ${row.name}`;
  // A contract, not a setting: the name decides as well as the brand field.
  if (/\badidas\b|\byeezy\b/i.test(all)) return "ADIDAS";
  if (/\bonitsuka\b/i.test(all)) return "ONITSUKA";
  const brand = (BRAND_WORDS[said] ?? said) || NAME_BRANDS.find(([re]) => re.test(row.name.trim()))?.[1] || null;
  return isAllowedDecathlonBrand(brand) ? null : "BRAND";
}

/** A price set by hand on the site for this article (Essentials 129, Bape 69…), and what the pair cost, when known. */
export function shopFacts(row: Pick<StockRow, "name" | "gtin">): { sitePriceChf: number | null; costChf: number | null } {
  const fixed = resolveInStockFixedPrice({ title: row.name, gtin: row.gtin });
  return { sitePriceChf: fixed?.sellChf ?? null, costChf: fixed?.costChf ?? null };
}

export function planDecathlonOffers(input: {
  rows: StockRow[];
  states: Map<string, OfferState>;
  /** Units sold on Decathlon that the warehouse count has not held back yet, per barcode key. */
  soldNotCounted?: Map<string, number>;
  /** Barcodes taken off Decathlon by hand (lib/channelSwitch). */
  blocked?: Set<string>;
  commissionRate?: number | null;
}): { targets: Target[]; excluded: Excluded[] } {
  const targets: Target[] = [];
  const excluded: Excluded[] = [];
  for (const row of input.rows) {
    if (row.qty <= 0) continue;
    const out = (reason: Exclusion) => excluded.push({ gtinKey: row.gtinKey, name: row.name, sizeLabel: row.sizeLabel, qty: row.qty, reason });
    const refused = input.blocked?.has(row.gtinKey) ? "REMOVED" : brandVerdict(row);
    if (refused) {
      out(refused);
      continue;
    }
    const facts = shopFacts(row);
    const price = row.priceChf == null ? { priceChf: null, reason: "NO_PRICE" as const } : decathlonListPrice({ warehousePriceChf: row.priceChf, commissionRate: input.commissionRate, ...facts });
    if (price.priceChf === null) {
      out(price.reason);
      continue;
    }
    const page = pageOf(input.states, row.gtinKey);
    if (!page) {
      out("NOT_IN_CATALOGUE");
      continue;
    }
    // Offered all the same: it shows by itself the day Decathlon validates the page.
    if (page.productStatus === "HIDDEN") out("HIDDEN");
    const qty = Math.max(0, row.qty - (input.soldNotCounted?.get(row.gtinKey) ?? 0));
    targets.push({ sku: page.sku, gtinKey: row.gtinKey, ean: page.ean!, visible: page.productStatus === "KNOWN", name: row.name, sizeLabel: row.sizeLabel, owner: row.nextOwner, qty, priceChf: price.priceChf, payoutChf: price.payoutChf, warehousePriceChf: row.priceChf! });
  }
  return { targets, excluded };
}

export type OfferWrite = { sku: string; ean: string; qty: number; priceChf: number };

/**
 * What must be written. An offer we know online that is no longer a target goes to zero (sold, price removed, brand
 * out); it keeps its last price. A new barcode with nothing to sell is not created.
 */
export function diffOffers(targets: Target[], states: Map<string, OfferState>): OfferWrite[] {
  const out: OfferWrite[] = [];
  const seen = new Set<string>();
  for (const t of targets) {
    seen.add(t.sku);
    const s = states.get(t.sku);
    const online = s?.stock != null;
    if (!online && t.qty === 0) continue;
    if (online && s!.stock === t.qty && s!.price != null && Math.abs(s!.price - t.priceChf) < 0.005) continue;
    out.push({ sku: t.sku, ean: t.ean, qty: t.qty, priceChf: t.priceChf });
  }
  for (const s of states.values()) {
    if (seen.has(s.sku) || !s.stock || s.stock <= 0 || !s.ean) continue;
    out.push({ sku: s.sku, ean: s.ean, qty: 0, priceChf: s.price && s.price > 0 ? s.price : 999 });
  }
  // Fewer pairs first: a pair sold elsewhere must leave Decathlon before anything new arrives.
  return out.sort((a, b) => a.qty - b.qty || a.sku.localeCompare(b.sku));
}
