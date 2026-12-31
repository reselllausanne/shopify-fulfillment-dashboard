import { normalizeSize, normalizeSku, validateGtin } from "@/app/lib/normalize";

/**
 * « Fournisseur test » (Théo, 2026-12-28): pairs that stand at a supplier of ours, offered on Galaxus only, at a
 * price and a quantity typed by hand. They are SupplierVariant rows of our own account (the:<sku>-<size>, key
 * THE_<gtin>): the price goes out as typed (excl. VAT), delivery is the normal one (Galaxus depot and direct, no
 * 48h route), and nothing is ever bought on StockX for them.
 *
 * `SupplierVariant.stock` IS the number of pairs left: typed on the page, taken down by each Galaxus sale.
 */
export const LOT_SUPPLIER_KEY = "the";

export function isSupplierLotRow(input: { supplierVariantId?: string | null; providerKey?: string | null; supplierKey?: string | null }): boolean {
  if (/^the[_:]/i.test(String(input.supplierVariantId ?? "").trim())) return true;
  if (/^THE_/i.test(String(input.providerKey ?? "").trim())) return true;
  return String(input.supplierKey ?? "").trim().toLowerCase() === LOT_SUPPLIER_KEY;
}

/** What a stock movement does to the pairs left at the supplier. A customer return comes to us, not to them. */
export function lotStockDelta(eventType: string, quantity: number): number {
  const q = Math.abs(Math.trunc(quantity));
  if (eventType === "SALE" || eventType === "RESERVATION") return -q;
  if (eventType === "RELEASE") return q;
  return 0;
}

export type LotLine = { size: string; qty: number; gtin: string | null };
export type ParsedLot = { sku: string; lines: LotLine[]; announced: number | null };

const SIZE = String.raw`\d{1,2}(?:[.,]5|\s+[12]\/3)?|[2-5]?X{0,3}[SL]|M`;
const LINE_RE = new RegExp(String.raw`^(${SIZE})\s*(?:[-–—:=x×]|\s)\s*(\d{1,4})(?:\s*[-–—:;,|\s]\s*(\d{8,14}))?$`, "i");
const TOTAL_RE = /^(?:total\D*)?(\d{1,5})\s*(?:pairs?|paires?|pcs)?$/i;
const SKU_RE = /^(?=.*\d)[A-Z0-9][A-Z0-9 \-/.]{4,30}$/i;

/** A supplier's message as it comes: the model code on its own line, then « size-quantity » lines, an optional total. */
export function parseLots(text: string): { lots: ParsedLot[]; unread: string[] } {
  const lots: ParsedLot[] = [];
  const unread: string[] = [];
  let current: ParsedLot | null = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/\u00a0/g, " ").trim();
    if (!line) continue;
    const m = LINE_RE.exec(line);
    if (m && current) {
      current.lines.push({ size: m[1].replace(",", ".").replace(/\s+/g, " ").toUpperCase(), qty: Number(m[2]), gtin: m[3] && validateGtin(m[3]) ? m[3] : null });
      if (m[3] && !validateGtin(m[3])) unread.push(line);
      continue;
    }
    const total = TOTAL_RE.exec(line);
    if (total && current && /total|pair|pcs/i.test(line)) {
      current.announced = Number(total[1]);
      continue;
    }
    const sku = normalizeSku(line);
    if (sku && SKU_RE.test(sku)) {
      current = { sku: sku.toUpperCase(), lines: [], announced: null };
      lots.push(current);
      continue;
    }
    unread.push(line);
  }
  return { lots, unread };
}

const bare = (s: string) => (normalizeSize(String(s ?? "").replace(/^\s*EU\s*/i, "")) ?? "");

/**
 * The size of the model meant by what the supplier typed: the same writing first, else the size in thirds it stands
 * for (Salomon, adidas: « 37 » = 37 1/3, « 38.5 » = 38 2/3). Null when the model has no such size.
 */
export function matchSize(typed: string, known: readonly string[]): string | null {
  const t = bare(typed);
  const same = known.find((k) => bare(k) === t);
  if (same) return same;
  const half = /^(\d{1,2})\.5$/.exec(t);
  const wanted = half ? `${half[1]}2/3` : /^\d{1,2}$/.test(t) ? `${t}1/3` : null;
  return wanted ? (known.find((k) => bare(k) === wanted) ?? null) : null;
}

export type CatalogSize = {
  size: string;
  gtin: string;
  name: string | null;
  brand: string | null;
  gender: string | null;
  colorway: string | null;
  imageUrl: string | null;
};

export type LotDraftRow = {
  sku: string;
  typedSize: string;
  size: string;
  qty: number;
  gtin: string | null;
  name: string | null;
  brand: string | null;
  gender: string | null;
  colorway: string | null;
  imageUrl: string | null;
  /** Why this line cannot go on sale yet, in words. */
  problem: string | null;
};

const digits = (g: string) => g.replace(/^0+/, "");
const cleanSize = (s: string) => s.replace(/^\s*EU\s*/i, "").replace(/\s+/g, " ").trim();
const firstOf = <K extends keyof CatalogSize>(rows: readonly CatalogSize[], key: K): CatalogSize[K] | null =>
  rows.find((r) => r[key])?.[key] ?? null;

/** One model of the message, completed with what the catalogue knows (barcode, name, picture). */
export function draftLot(lot: ParsedLot, catalog: readonly CatalogSize[]): { rows: LotDraftRow[]; pairs: number; warnings: string[] } {
  const known = [...new Set(catalog.map((c) => c.size))];
  const usedGtins = new Set<string>();
  const usedSizes = new Set<string>();
  const rows = lot.lines.map((line): LotDraftRow => {
    const matched = matchSize(line.size, known);
    const here = matched ? catalog.filter((c) => bare(c.size) === bare(matched)) : [];
    const codes = [...new Map(here.map((c) => [digits(c.gtin), c.gtin])).values()];
    const gtin = line.gtin ?? (codes.length === 1 ? codes[0] : null);
    let problem: string | null = null;
    if (!gtin) problem = codes.length > 1 ? `Plusieurs codes-barres connus (${codes.join(", ")}) : ajoute le bon à la fin de la ligne.` : "Code-barres inconnu : ajoute-le à la fin de la ligne.";
    else if (usedGtins.has(digits(gtin))) problem = "Code-barres déjà utilisé par une autre taille.";
    const size = cleanSize(matched ?? line.size);
    if (!problem && usedSizes.has(bare(size))) problem = "Taille écrite deux fois.";
    if (!problem && line.qty <= 0) problem = "Quantité à 0.";
    if (gtin) usedGtins.add(digits(gtin));
    usedSizes.add(bare(size));
    const from = [...here, ...catalog];
    return {
      sku: lot.sku,
      typedSize: line.size,
      size,
      qty: line.qty,
      gtin,
      name: firstOf(from, "name"),
      brand: firstOf(from, "brand"),
      gender: firstOf(from, "gender"),
      colorway: firstOf(from, "colorway"),
      imageUrl: firstOf(from, "imageUrl"),
      problem,
    };
  });
  const pairs = rows.reduce((a, r) => a + r.qty, 0);
  const warnings: string[] = [];
  if (lot.announced != null && lot.announced !== pairs) warnings.push(`Le message annonce ${lot.announced} paires, les tailles en font ${pairs}.`);
  if (!catalog.length) warnings.push("Modèle inconnu du catalogue : nom, marque, photo et codes-barres à remplir.");
  return { rows, pairs, warnings };
}
