import { galaxusAssortmentBlockReason, isWarehouseAllGoodsEnabled, type GalaxusAssortmentBlockReason } from "@/galaxus/exports/assortmentPolicy";
import { isWarehouseSupplier, warehouseProviderKey, warehouseSupplierVariantId, WAREHOUSE_SUPPLIER_KEY } from "@/galaxus/exports/warehouseSupplier";
import { isValidGtin } from "@/galaxus/exports/feedValidation";
import { isWarehouseCarrierSupplierKey } from "@/galaxus/exports/warehouseCarrierKeys";
import { SKIP_REASONS } from "@/lib/warehouseChannelStock/plan";
import { classifyGalaxusProductKind, WAREHOUSE_KIND_PREFIX } from "@/galaxus/exports/productClassification";
import { SNEAKER_DEFAULT_SUPPLIERS, type GalaxusProductKind } from "@/galaxus/exports/galaxusCategoryPaths";

/**
 * Warehouse stock → Galaxus catalogue. PURE: for one barcode on our shelf, given what the catalogue, the Galaxus files
 * and the shelf say, decide
 *   - whether our own catalogue row (SupplierVariant `whs:<gtin>`, ProviderKey `WHS_<gtin>`) must carry the pairs, and
 *     with which data (name, brand, pictures, price, quantity);
 *   - the status a person reads: LIVE, or why not, in plain words. Nothing is left out without a reason.
 *
 * Our row takes the barcode only when no other catalogue row puts it on Galaxus (product + price + stock lines): a
 * barcode already live (StockX, NER…) keeps its key and our pairs ride on it (lib/warehouseChannelStock/feedOverlay).
 */

export type ArticleFacts = {
  gtinKey: string;
  /** The barcode as the article stores it. */
  gtin: string;
  name: string;
  brand: string | null;
  styleCode: string | null;
  colorway: string | null;
  sizeLabel: string | null;
  sizeEu: string | null;
  imageUrl: string | null;
  productFamily: string | null;
  kickdbVariantId: string | null;
  /** Pairs on the shelf (present), sellable or not. */
  pairs: number;
  owners: string[];
  /** Why pairs are not offered, by mirror reason (lib/warehouseChannelStock/plan SKIP_REASONS) plus PARTNER_INACTIVE. */
  skipReasons: Record<string, number>;
};

/** WarehouseChannelStock: what may be sold of this barcode. */
export type MirrorFacts = { qty: number; onHand: number; priceChf: number | null } | null;

/** A catalogue row (SupplierVariant + its mapping) for this barcode, and where it stands in the Galaxus files. */
export type SiblingRow = {
  supplierVariantId: string;
  providerKey: string | null;
  supplierKey: string | null;
  mappingGtin: string | null;
  mappingStatus: string | null;
  price: number | null;
  stock: number;
  brand: string | null;
  name: string | null;
  productType: string | null;
  colorway: string | null;
  gender: string | null;
  sizeRaw: string | null;
  /** Pictures as the feed reads them (hosted copy first, sizes raised). */
  images: string[];
  /** The stored list, as written (our own rows are compared on it). */
  rawImages: string[];
  inMaster: boolean;
  inOffer: boolean;
  stockQty: number | null;
  /** Units Galaxus customers bought under this ProviderKey (GalaxusOrderLine): Galaxus had it in its assortment. */
  galaxusSold?: number;
  /** Galaxus has received this ProviderKey in a price/stock file before (a ChannelListingState row): it has the record. */
  galaxusKnown?: boolean;
};

export type KickdbFacts = {
  kickdbVariantId: string;
  brand: string | null;
  name: string | null;
  images: string[];
  colorway: string | null;
  gender: string | null;
} | null;

export type EnrichmentFacts = {
  status: string;
  brand: string | null;
  name: string | null;
  images: string[];
  /** Shop price incl. VAT, when the shop sells this barcode. */
  shopPriceChf: number | null;
  lastTriedAt: Date | null;
} | null;

export type PriorStatus = { state: string; masterSeenAt: Date | null; productSentAt: Date | null } | null;

export type WhsRow = {
  supplierVariantId: string;
  providerKey: string;
  gtin: string;
  supplierSku: string;
  name: string;
  brand: string;
  productType: string | null;
  colorway: string | null;
  gender: string | null;
  sizeRaw: string | null;
  images: string[];
  /** Galaxus price ex VAT (the warehouse supplier has no margin on top). */
  price: number;
  stock: number;
  kickdbVariantId: string | null;
};

export type GalaxusState = "LIVE" | "WAITING" | "NOT_SELLABLE" | "BLOCKED" | "MISSING_DATA";

export type Decision = {
  state: GalaxusState;
  reason: string | null;
  detail: string | null;
  liveKey: string | null;
  /** Our catalogue row as it must be; null = none needed (an existing one is set to stock 0). */
  whs: WhsRow | null;
  /** Data missing that a lookup online may bring (pictures, brand, name, price). */
  needsEnrichment: boolean;
};

const VAT = 0.081;

/** Words a person reads for each reason a pair is not offered: the mirror's own (one list for both pages). */
export const NOT_SELLABLE_WORDS: Record<string, string> = SKIP_REASONS;

/** Plain words for the Galaxus assortment reasons, and whether WAREHOUSE_GALAXUS_ALL_GOODS lifts them for our shelf. */
const BLOCK_WORDS: Partial<Record<GalaxusAssortmentBlockReason, string>> = {
  non_fashion: "hors mode : Galaxus nous a demandé « mode uniquement » (13-10)",
  hobby_toy: "jeux, cartes et figurines retirés de Galaxus (09-11)",
  plush: "peluches retirées de Galaxus",
  lego: "LEGO hors assortiment",
  electronics: "électronique hors assortiment",
  bulky_shipping: "colis encombrant",
  product_type_block: "type de produit retiré par Galaxus (liste du 10-11)",
  manual_block: "bloqué à la main",
  category_block: "catégorie bloquée",
  food: "alimentaire",
  gift_card: "carte cadeau",
};

const LIFTABLE: ReadonlySet<string> = new Set(["non_fashion", "hobby_toy", "plush", "lego", "electronics", "bulky_shipping", "product_type_block"]);

const clean = (v: string | null | undefined) => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

const isUrl = (u: string) => /^https?:\/\//i.test(u);

export function uniqueImages(lists: Array<Array<string | null | undefined>>, max = 9): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const raw of list) {
      const u = String(raw ?? "").trim();
      if (!u || !isUrl(u)) continue;
      const k = u.split("?")[0].toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(u);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** The supplier this ProviderKey belongs to, for a person: STX → StockX, NER → NER… */
export function supplierWord(providerKey: string | null): string {
  const p = String(providerKey ?? "").split("_")[0].toUpperCase();
  return p === "STX" ? "StockX" : p || "?";
}

export function isLiveRow(r: Pick<SiblingRow, "inMaster" | "inOffer" | "stockQty">): boolean {
  return r.inMaster && r.inOffer && (r.stockQty ?? 0) > 0;
}

/**
 * A row Galaxus already has: it sold under it, or it received it in an earlier price/stock file. Since ~11.09.2026
 * Galaxus no longer activates a record it creates (a new WHS_ key stays an empty record, "not present in the
 * Assortment defining file"), while an older record activates again as soon as it is back in the file. So such a row
 * keeps the barcode even when our own row had taken it: our pairs ride on its key (feedOverlay), as for a live row.
 * A newer record is no worse than a new WHS_ one (neither activates).
 * StockX keys, and the old keys of plain dropship suppliers (REI_, WEL_: an order on them ships from our shelf
 * when our pair was the one published, see galaxus/orders/warehouseCarrierLines). Never NER_ (partner portal and
 * payouts) nor a WEL Pokémon row (never sent to Galaxus).
 */
export function isKnownGalaxusCarrier(
  r: Pick<SiblingRow, "supplierVariantId" | "providerKey" | "mappingGtin" | "price" | "galaxusSold" | "galaxusKnown" | "name" | "brand">
): boolean {
  const stx = /^stx/i.test(r.supplierVariantId) && /^STX_/i.test(String(r.providerKey ?? ""));
  const supplier = isWarehouseCarrierSupplierKey(r.providerKey);
  if (!stx && !supplier) return false;
  // Same test as galaxus/exports/welFeedOmit (kept out of this pure module: that file reads the database).
  if (/^WEL_/i.test(String(r.providerKey ?? "")) && /pok[eé]mon/i.test(`${r.name ?? ""} ${r.brand ?? ""}`)) return false;
  return ((r.galaxusSold ?? 0) > 0 || r.galaxusKnown === true) && (r.price ?? 0) > 0 && isValidGtin(String(r.mappingGtin ?? ""));
}

/** Among the rows Galaxus already has: one it sold under first, then StockX (orders follow the barcode), then the rest. */
export function pickKnownGalaxusCarrier<R extends Parameters<typeof isKnownGalaxusCarrier>[0]>(rows: R[]): R | null {
  const known = rows.filter(isKnownGalaxusCarrier);
  const rank = (r: R) => ((r.galaxusSold ?? 0) > 0 ? 0 : 2) + (/^STX_/i.test(String(r.providerKey ?? "")) ? 0 : 1);
  return known.sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** The first reason (most pairs) why pairs are not offered, in words. */
export function topNotSellableReason(skip: Record<string, number>): string | null {
  const top = Object.entries(skip).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])[0];
  return top ? NOT_SELLABLE_WORDS[top[0]] ?? top[0] : null;
}

const FAMILY_TYPE: Record<string, string> = { FOOTWEAR: "Sneakers", POKEMON: "Trading Cards" };

/** Brand read from the start of the name when nothing else knows it ("Nike Air Max 90 …" → Nike). */
const NAME_BRANDS = [
  "New Balance", "Onitsuka Tiger", "Maison Mihara Yasuhiro", "The North Face", "Fear of God", "Air Jordan", "Jordan", "Nike", "adidas",
  "Asics", "Puma", "Reebok", "Converse", "Vans", "Crocs", "Hoka", "On Running", "Salomon", "Saucony", "Anta", "Li-Ning", "Mizuno",
  "UGG", "Timberland", "Dr. Martens", "Birkenstock", "Veja", "Balenciaga", "Gucci", "Prada", "Pokémon", "Pokemon", "Supreme", "Stüssy",
];
export function brandFromName(name: string | null | undefined): string | null {
  const n = String(name ?? "").trim().replace(/^\(\w+\)\s*/, "");
  for (const b of NAME_BRANDS) if (n.toLowerCase().startsWith(b.toLowerCase() + " ") || n.toLowerCase() === b.toLowerCase()) return b === "Air Jordan" ? "Jordan" : b;
  return null;
}

/** The barcode spelling our row uses: the one the catalogue already elects for this product, else the article's. Same
 * check as the product file (a wrong check digit would be dropped there without a word). */
function rowGtin(article: ArticleFacts, siblings: SiblingRow[]): string | null {
  const known = siblings.map((s) => clean(s.mappingGtin)).filter((g): g is string => Boolean(g && isValidGtin(g)));
  if (known.length) return known[0];
  return isValidGtin(article.gtin) ? article.gtin : null;
}

/** Kinds a warehouse title names when no generic rule does (stock the dropship catalogues never list). */
const WAREHOUSE_TITLE_KINDS: Array<[RegExp, GalaxusProductKind]> = [
  [/\b(fidget|squishy|needoh)\b/i, "fidget_toy"],
  [/\b(vr headset|meta quest|vr[- ]brille)\b/i, "vr_headset"],
  [/\b(displayport|hdmi)\b/i, "video_cable"],
  [/\busb[- ]?c?\b.*\b(ports?|adapter|adaptateur|fiche|stecker|hub)\b/i, "usb_cable"],
  [/\b(lampe|leuchtmittel|ampoule|bulb)\b.*\b(led|g9|e27|e14|gu10)\b|\b(led|g9|e27|e14|gu10)\b.*\b(lampe|leuchtmittel|ampoule|bulb)\b/i, "light_bulb"],
  [/\b(funkmodul|rauchmelder|rauchwarnmelder)\b/i, "alarm_system"],
  [/\b(puzzles?|\d{3,4}\s*(bitar|teile|pieces|pièces))\b/i, "puzzle"],
  [/\b(kartenspiele?|card games?|jeu de cartes)\b/i, "cardgame"],
  [/\b(gesellschaftsspiele?|brettspiele?|board games?|jeu de société)\b/i, "boardgame"],
  [/\b(socks?|socken|chaussettes|skarpety)\b/i, "socks"],
];

/** Barcodes whose article name says nothing of the product (kind given by hand; keep short). */
const WAREHOUSE_KIND_BY_GTIN: Record<string, GalaxusProductKind> = {
  "198729006998": "socks", // Nike Everyday Elevated (crew socks)
};

/**
 * The kind of our row. `own` = what the classifier reads from the row as it stands; `named` = the kind our row must
 * carry itself because `own` is unknown: by barcode, else from a catalogue row of another supplier (never a
 * sneaker-default supplier: its « unknown » already means sneakers), else by warehouse title rule.
 */
export function resolveWarehouseKind(
  row: Pick<WhsRow, "name" | "brand" | "sizeRaw" | "productType">,
  others: SiblingRow[],
  gtinKey: string
): { own: GalaxusProductKind; named: GalaxusProductKind | null } {
  const own = classifyGalaxusProductKind({ title: row.name, brand: row.brand, sizeRaw: row.sizeRaw, supplierKey: WAREHOUSE_SUPPLIER_KEY, supplierProductType: row.productType });
  if (own !== "unknown") return { own, named: null };
  const byGtin = WAREHOUSE_KIND_BY_GTIN[gtinKey];
  if (byGtin) return { own, named: byGtin };
  for (const s of others) {
    const key = String(s.supplierKey ?? String(s.providerKey ?? "").split("_")[0]).trim().toLowerCase();
    if (!key || SNEAKER_DEFAULT_SUPPLIERS.has(key)) continue;
    const k = classifyGalaxusProductKind({ title: s.name ?? row.name, brand: s.brand ?? row.brand, sizeRaw: s.sizeRaw, supplierKey: key, supplierProductType: s.productType });
    if (k !== "unknown") return { own, named: k };
  }
  // Then the warehouse rules: on the title, then on the product types the other rows give (« Puzzles », « Board Games »).
  const texts = [row.name, ...others.map((s) => String(s.productType ?? ""))].filter(Boolean);
  for (const text of texts) for (const [re, k] of WAREHOUSE_TITLE_KINDS) if (re.test(text)) return { own, named: k };
  return { own, named: null };
}

export function decideWarehouseCatalog(input: {
  article: ArticleFacts;
  mirror: MirrorFacts;
  siblings: SiblingRow[];
  kickdb: KickdbFacts;
  enrichment: EnrichmentFacts;
  prior: PriorStatus;
  /** Price the price file would publish for the barcode without our pairs (ex VAT), when a catalogue row has one. */
  catalogPriceChf: number | null;
  env?: Record<string, string | undefined>;
}): Decision {
  const { article, mirror, kickdb, enrichment, prior } = input;
  const env = input.env ?? process.env;
  const others = input.siblings.filter((s) => !isWarehouseSupplier({ supplierVariantId: s.supplierVariantId, providerKey: s.providerKey }));
  const ours = input.siblings.find((s) => isWarehouseSupplier({ supplierVariantId: s.supplierVariantId, providerKey: s.providerKey })) ?? null;
  const liveOther = others.find(isLiveRow) ?? null;
  const qty = Math.max(0, Math.floor(mirror?.qty ?? 0));

  const base = { liveKey: null as string | null, whs: null as WhsRow | null, needsEnrichment: false };

  if (!/^\d+$/.test(article.gtinKey)) return { ...base, state: "NOT_SELLABLE", reason: "sans code-barres", detail: "Scanner ou saisir le code-barres de l'article." };

  if (qty <= 0) {
    const why = topNotSellableReason(article.skipReasons) ?? (mirror && mirror.onHand > 0 ? "toutes les paires sont réservées pour des commandes" : "aucune paire vendable");
    return {
      ...base,
      state: "NOT_SELLABLE",
      reason: why,
      detail: liveOther ? `L'article est en vente sur Galaxus via ${supplierWord(liveOther.providerKey)}, sans nos paires.` : null,
      liveKey: liveOther?.providerKey ?? null,
    };
  }

  if (liveOther) {
    return { ...base, state: "LIVE", reason: null, detail: `Vendu sous ${liveOther.providerKey} (nos paires passent dessus).`, liveKey: liveOther.providerKey };
  }

  const knownCarrier = pickKnownGalaxusCarrier(others);
  if (knownCarrier) {
    return {
      ...base,
      state: "LIVE",
      reason: null,
      detail: `Vendu sous ${knownCarrier.providerKey}, fiche ${(knownCarrier.galaxusSold ?? 0) > 0 ? "déjà vendue" : "déjà connue"} sur Galaxus (nos paires passent dessus ; une nouvelle fiche ne serait pas activée).`,
      liveKey: knownCarrier.providerKey,
    };
  }

  // No other row puts the barcode on Galaxus: our own row must.
  const gtin = rowGtin(article, others);
  if (!gtin) return { ...base, state: "MISSING_DATA", reason: "code-barres invalide (chiffre de contrôle)", detail: article.gtin };

  const byPref = [...others].sort((a, b) => Number(/^stx/i.test(b.supplierVariantId)) - Number(/^stx/i.test(a.supplierVariantId)));
  const images = uniqueImages([...byPref.map((s) => s.images), kickdb?.images ?? [], enrichment?.images ?? [], [article.imageUrl]]);
  const brand =
    clean(byPref.find((s) => clean(s.brand))?.brand) ??
    clean(kickdb?.brand) ??
    clean(article.brand) ??
    clean(enrichment?.brand) ??
    brandFromName(kickdb?.name ?? article.name);
  // The article's own name goes before the one a web search returned (search titles carry shop noise).
  const name = clean(kickdb?.name) ?? clean(byPref.find((s) => clean(s.name))?.name) ?? clean(article.name) ?? clean(enrichment?.name);
  const shopExVat = enrichment?.shopPriceChf && enrichment.shopPriceChf > 0 ? Math.round((enrichment.shopPriceChf / (1 + VAT)) * 100) / 100 : null;
  const price = (mirror?.priceChf && mirror.priceChf > 0 ? mirror.priceChf : null) ?? (input.catalogPriceChf && input.catalogPriceChf > 0 ? input.catalogPriceChf : null) ?? shopExVat;

  const missing: string[] = [];
  if (!images.length) missing.push("photo");
  if (!brand) missing.push("marque");
  if (!name) missing.push("nom");
  if (!price) missing.push("prix");
  const enrichmentTried = Boolean(enrichment?.lastTriedAt);
  if (missing.length) {
    const lookedUp = enrichmentTried ? "cherché en ligne (boutique, KickDB, Google) sans résultat" : "recherche en ligne en cours";
    return {
      ...base,
      state: "MISSING_DATA",
      reason: `manque : ${missing.join(", ")}`,
      detail: missing.includes("prix") && missing.length === 1 ? "Aucun prix : ni prix de la paire, ni prix catalogue, ni prix boutique." : lookedUp,
      needsEnrichment: missing.some((m) => m !== "prix") || !enrichmentTried,
    };
  }

  const sibling = byPref[0] ?? null;
  const family = String(article.productFamily ?? "").toUpperCase();
  const sizeRaw = clean(sibling?.sizeRaw) ?? (article.sizeEu ? `EU ${article.sizeEu}` : clean(article.sizeLabel));
  const row: WhsRow = {
    supplierVariantId: warehouseSupplierVariantId(gtin),
    providerKey: warehouseProviderKey(gtin),
    gtin,
    supplierSku: clean(article.styleCode) ?? `WHS-${gtin}`,
    name: name!,
    brand: brand!,
    productType: clean(sibling?.productType) ?? FAMILY_TYPE[family] ?? null,
    colorway: clean(article.colorway) ?? clean(kickdb?.colorway) ?? clean(sibling?.colorway),
    gender: clean(kickdb?.gender) ?? clean(sibling?.gender),
    sizeRaw,
    images,
    price: price!,
    stock: qty,
    kickdbVariantId: kickdb?.kickdbVariantId ?? article.kickdbVariantId ?? null,
  };

  // What the product is. The title often says it; otherwise the catalogue row of another supplier for the same barcode
  // (a games shop, an electronics shop…) or a warehouse rule does, and our row then carries the kind itself
  // (« kind:<kind> », read back by classifyGalaxusProductKind). A product nothing can name would go out under the
  // fallback category « Sneakers » (a lamp, a board game…): held. A known shoe keeps the fallback.
  const kind = resolveWarehouseKind(row, byPref, article.gtinKey);
  if (kind.named) row.productType = `${WAREHOUSE_KIND_PREFIX}${kind.named}`;
  else if (kind.own === "unknown" && family !== "FOOTWEAR") {
    return {
      ...base,
      state: "MISSING_DATA",
      reason: "catégorie inconnue",
      detail: "Ni chaussure ni type de produit reconnu : la fiche partirait dans « Sneakers ». Corriger le nom ou le type de l'article.",
    };
  }

  const block = galaxusAssortmentBlockReason({
    providerKey: row.providerKey,
    supplierVariantId: row.supplierVariantId,
    supplierKey: WAREHOUSE_SUPPLIER_KEY,
    gtin: row.gtin,
    title: row.name,
    brand: row.brand,
    sizeRaw: row.sizeRaw,
    supplierProductType: row.productType,
    purchasePriceExVatChf: row.price,
  });
  // Price caps never hide a pair of ours (lib/warehouseChannelStock/feedRules): only the others matter here.
  if (block && !["price_outlier", "shoe_over_cap", "size_price_outlier"].includes(block)) {
    const words = BLOCK_WORDS[block] ?? block;
    const hint = LIFTABLE.has(block) && !isWarehouseAllGoodsEnabled(env) ? " Levé pour notre stock si WAREHOUSE_GALAXUS_ALL_GOODS=1." : "";
    return { ...base, state: "BLOCKED", reason: words, detail: `Règle d'assortiment Galaxus « ${block} ».${hint}` };
  }

  const ourLive = ours && isLiveRow(ours);
  if (ourLive) return { ...base, state: "LIVE", reason: null, detail: `Vendu sous ${row.providerKey} (notre fiche entrepôt).`, liveKey: row.providerKey, whs: row };
  const detail = prior?.productSentAt
    ? "Galaxus a reçu la fiche : prix et stock partent au prochain envoi (toutes les quelques minutes)."
    : prior?.masterSeenAt
      ? "Fiche prête : elle part avec le prochain fichier produit (chaque nuit), puis prix et stock suivent."
      : "Fiche créée par l'entrepôt : ajoutée au fichier produit au prochain passage.";
  return { ...base, state: "WAITING", reason: "fiche produit en route vers Galaxus", detail, whs: row };
}
