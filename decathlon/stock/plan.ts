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

/** What we last knew of an offer: from the last accepted push, corrected by the read-back of the live offers. */
export type OfferState = { sku: string; ean: string | null; productStatus: string | null; stock: number | null; price: number | null };

export const EXCLUSIONS = {
  ADIDAS: "adidas : interdit chez Decathlon par contrat",
  BRAND: "marque hors de la liste acceptée par Decathlon",
  ONITSUKA: "Onitsuka : codes-barres pas fiables chez Decathlon",
  NO_PRICE: "pas de prix fixé à l'entrepôt",
  OVER_CAP: "prix au-dessus du plafond de 400 CHF",
  NOT_IN_CATALOGUE: "fiche absente du catalogue Decathlon",
} as const;
export type Exclusion = keyof typeof EXCLUSIONS;

export type Target = { sku: string; gtinKey: string; ean: string; name: string; sizeLabel: string | null; owner: string | null; qty: number; priceChf: number; payoutChf: number; warehousePriceChf: number };
export type Excluded = { gtinKey: string; name: string; sizeLabel: string | null; qty: number; reason: Exclusion };

export const decathlonSku = (key: string): string => {
  const k = gtinKey(key);
  return `${DECATHLON_SKU_PREFIX}${k.padStart(k.length > 12 ? 13 : 12, "0")}`;
};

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
  commissionRate?: number | null;
}): { targets: Target[]; excluded: Excluded[] } {
  const targets: Target[] = [];
  const excluded: Excluded[] = [];
  for (const row of input.rows) {
    if (row.qty <= 0) continue;
    const out = (reason: Exclusion) => excluded.push({ gtinKey: row.gtinKey, name: row.name, sizeLabel: row.sizeLabel, qty: row.qty, reason });
    const brand = brandVerdict(row);
    if (brand) {
      out(brand);
      continue;
    }
    const facts = shopFacts(row);
    const price = row.priceChf == null ? { priceChf: null, reason: "NO_PRICE" as const } : decathlonListPrice({ warehousePriceChf: row.priceChf, commissionRate: input.commissionRate, ...facts });
    if (price.priceChf === null) {
      out(price.reason);
      continue;
    }
    const sku = decathlonSku(row.gtinKey);
    const state = input.states.get(sku);
    if (state?.productStatus !== "KNOWN" || !state.ean) {
      out("NOT_IN_CATALOGUE");
      continue;
    }
    const qty = Math.max(0, row.qty - (input.soldNotCounted?.get(row.gtinKey) ?? 0));
    targets.push({ sku, gtinKey: row.gtinKey, ean: state.ean, name: row.name, sizeLabel: row.sizeLabel, owner: row.nextOwner, qty, priceChf: price.priceChf, payoutChf: price.payoutChf, warehousePriceChf: row.priceChf! });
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
