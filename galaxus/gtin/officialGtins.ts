/**
 * Official Nike barcode per EU size, read on nike.com (Swiss product feed) on 2026-12-26.
 *
 * StockX / KickDB attach several of these to the wrong size and copy them onto other editions
 * (AF1 '07 White 194500874961 = EU 44 at Nike and on Galaxus, EU 40 at StockX; the Travis Scott
 * Utopia pages carried the classic codes). Every import runs its barcode through officialGtin so a
 * refetch cannot bring the error back. Galaxus product records agree with Nike.
 */
import provenSizeGtins from "@/galaxus/gtin/provenSizeGtins.json";

/** StockX urlKey → EU size → barcode. Owner 2026-12-26: only the classic white pair sells on these codes. */
export const OFFICIAL_GTIN_BY_URLKEY: Record<string, Record<string, string>> = {
  // CW2288-111
  "nike-air-force-1-low-white-07": {
    "35.5": "194500874831",
    "36": "194500874848",
    "36.5": "194500874855",
    "37.5": "194500874862",
    "38": "194500874879",
    "38.5": "194500874886",
    "39": "194500874893",
    "40": "194500874909",
    "40.5": "194500874916",
    "41": "194500874923",
    "42": "194500874930",
    "42.5": "194500874947",
    "43": "194500874954",
    "44": "194500874961",
    "44.5": "194500874978",
    "45": "194500874985",
    "45.5": "194500874992",
    "46": "194500875005",
    "47": "194500875012",
    "47.5": "194500875029",
    "48.5": "194500875036",
    "49.5": "194500875043",
    "50.5": "194500875050",
    "51.5": "194500875067",
    "52.5": "194500875074",
    "53.5": "194500875081",
    "54.5": "197601663403",
    "55.5": "197601663489",
    "56.5": "197601663427",
  },
  // DD8959-100
  "nike-air-force-1-low-white-2018-w": {
    "35.5": "194954083346",
    "36": "194954083353",
    "36.5": "194954083360",
    "37.5": "194954083377",
    "38": "194954083384",
    "38.5": "194954083391",
    "39": "194954083407",
    "40": "194954083414",
    "40.5": "194954083421",
    "41": "194954083438",
    "42": "194954083445",
    "42.5": "194954083452",
    "43": "194954083469",
    "44": "194954083476",
    "44.5": "194954083483",
  },
};


/** Editions that must never carry a barcode: StockX gives them the classic pair's codes. */
export const NO_GTIN_URLKEYS: ReadonlySet<string> = new Set([
  "nike-air-force-1-low-07-white-travis-scott-cactus-jack-utopia-edition",
  "nike-air-force-1-low-07-white-travis-scott-cactus-jack-utopia-edition-womens",
]);

/**
 * "…-4x-lot": several boxes put together by the resellers. No maker prints a barcode on it: the code StockX gives it is
 * the one of a single box (2026-12-28: our single 30th Celebration Booster Bundle went on sale as the "2x Lot").
 */
const LOT_SLUG = /(?:^|-)\d+x-(?:lot|bundle)(?:-|$)/i;

/** StockX products that must never carry a barcode: the listed editions and every lot. */
export function carriesNoGtin(urlKey: string | null | undefined): boolean {
  const slug = String(urlKey ?? "").trim().toLowerCase();
  return NO_GTIN_URLKEYS.has(slug) || LOT_SLUG.test(slug);
}

const bare = (gtin: string) => gtin.replace(/\D/g, "").replace(/^0+/, "");
const euKey = (raw: string | null | undefined) => {
  const t = String(raw ?? "").replace(/^EU\s*/i, "").trim().replace(",", ".");
  const n = Number(t);
  return Number.isFinite(n) && t !== "" ? String(n) : t;
};

const OWNED: ReadonlyMap<string, string> = new Map(
  Object.entries(OFFICIAL_GTIN_BY_URLKEY).flatMap(([urlKey, sizes]) => Object.values(sizes).map((g) => [bare(g), urlKey] as const))
);

/**
 * Pure. The barcode an imported size must carry. Unchanged unless a rule applies:
 * - a listed edition (NO_GTIN_URLKEYS) or a lot carries none;
 * - a product of the table carries Nike's code for its EU size (none when Nike has no such size
 *   and the incoming code belongs to another size);
 * - any other product loses a code the table gives to a listed product.
 */
export function officialGtin(input: { urlKey: string | null | undefined; sizeEu: string | null | undefined; gtin: string | null }): string | null {
  const urlKey = String(input.urlKey ?? "").trim().toLowerCase();
  const gtin = input.gtin ? String(input.gtin).trim() : null;
  if (carriesNoGtin(urlKey)) return null;
  const owner = gtin ? OWNED.get(bare(gtin)) : undefined;
  const table = OFFICIAL_GTIN_BY_URLKEY[urlKey];
  if (table) {
    const official = table[euKey(input.sizeEu)];
    if (official) return gtin && bare(gtin) === bare(official) ? gtin : official;
    return owner ? null : gtin;
  }
  return owner ? null : gtin;
}

type PayloadVariant = Record<string, unknown> & { identifiers?: unknown };

const OWNED_ID = (value: unknown) => typeof value === "string" && OWNED.has(bare(value));

/**
 * The same rule on a whole StockX payload, before anything reads a barcode in it. StockX lists several codes per
 * size, wrong ones first, and the live price ticks re-read that list all day: correcting rows only, as on
 * 2026-12-26, was undone four hours later.
 * - a size of a listed product keeps one identifier, Nike's code;
 * - NO_GTIN editions and lots keep none;
 * - on any other product only the codes that belong to a listed product are dropped.
 * Same object back when there is nothing to change.
 */
export function withOfficialGtins<T>(input: T): T {
  if (!input || typeof input !== "object") return input;
  const payload = withProvenSizeGtins(input);
  const p = payload as Record<string, unknown>;
  if (!Array.isArray(p.variants)) return payload;
  const urlKey = String(p.slug ?? p.url_key ?? p.urlKey ?? "").trim().toLowerCase();
  const none = carriesNoGtin(urlKey);
  const table = OFFICIAL_GTIN_BY_URLKEY[urlKey];
  let changed = false;
  const variants = (p.variants as PayloadVariant[]).map((v) => {
    if (!v || typeof v !== "object") return v;
    const official = table?.[euKey(payloadSizeEu(v))];
    if (none || official) {
      changed = true;
      return { ...v, gtin: official ?? null, ean: null, identifiers: official ? [{ identifier: official, identifier_type: "UPC" }] : [] };
    }
    const out = withoutCodes(v, OWNED_ID);
    if (out !== v) changed = true;
    return out;
  });
  return changed ? ({ ...p, variants } as T) : payload;
}

/** The size without the codes that belong elsewhere. Same object back when it holds none. */
function withoutCodes(v: PayloadVariant, foreign: (value: unknown) => boolean): PayloadVariant {
  const ids = v.identifiers;
  const dirtyIds = Array.isArray(ids)
    ? ids.some((i) => foreign((i as { identifier?: unknown } | null)?.identifier))
    : Boolean(ids) && typeof ids === "object" && Object.values(ids as object).flat().some(foreign);
  if (!dirtyIds && !foreign(v.gtin) && !foreign(v.ean)) return v;
  const out: PayloadVariant = { ...v };
  if (foreign(v.gtin)) out.gtin = null;
  if (foreign(v.ean)) out.ean = null;
  if (Array.isArray(ids)) out.identifiers = ids.filter((i) => !foreign((i as { identifier?: unknown } | null)?.identifier));
  else if (dirtyIds) {
    out.identifiers = Object.fromEntries(
      Object.entries(ids as Record<string, unknown>).map(([k, x]) => [k, (Array.isArray(x) ? x : [x]).filter((i) => !foreign(i))])
    );
  }
  return out;
}

/**
 * Barcode → StockX size id, for codes StockX puts on a neighbour size (ASICS, Puma, adidas, Reebok, Hoka…; owner
 * 2026-12-27). Each size was settled by two sources that do not copy StockX: Amazon (Keepa) and a supplier, or one of
 * them plus the same shift as the proven sizes of the model. Keyed by StockX's size id because the written size moves.
 */
export const PROVEN_SIZE_BY_GTIN: ReadonlyMap<string, string> = new Map(
  Object.entries(provenSizeGtins as Record<string, string>).map(([gtin, id]) => [bare(gtin), id] as const)
);
/** StockX size id → its proven barcode, as written in the catalogue. */
export const PROVEN_GTIN_BY_SIZE: ReadonlyMap<string, string> = new Map(
  Object.entries(provenSizeGtins as Record<string, string>).map(([gtin, id]) => [id, gtin] as const)
);
const isProvenCode = (value: unknown) => typeof value === "string" && PROVEN_SIZE_BY_GTIN.has(bare(value));

/**
 * A proven size carries its proven code only; any other size loses the proven codes StockX put on it. On a model with
 * proven sizes, a size that loses its code gets none: its next StockX code is most likely a neighbour's too.
 */
export function withProvenSizeGtins<T>(payload: T): T {
  const p = payload as Record<string, unknown> | null | undefined;
  if (!p || typeof p !== "object" || !Array.isArray(p.variants)) return payload;
  let changed = false;
  const shifted = (p.variants as PayloadVariant[]).some((v) => PROVEN_GTIN_BY_SIZE.has(String(v?.id ?? "")));
  const variants = (p.variants as PayloadVariant[]).map((v) => {
    if (!v || typeof v !== "object") return v;
    const own = PROVEN_GTIN_BY_SIZE.get(String(v.id ?? ""));
    const cleaned = own ? null : withoutCodes(v, isProvenCode);
    if (cleaned === v) return v;
    changed = true;
    if (own) return { ...v, gtin: own, ean: null, identifiers: [{ identifier: own, identifier_type: "UPC" }] };
    return shifted ? { ...v, gtin: null, ean: null, identifiers: [] } : (cleaned as PayloadVariant);
  });
  return changed ? ({ ...p, variants } as T) : payload;
}

function payloadSizeEu(v: PayloadVariant): string | null {
  if (typeof v.size_eu === "string" && v.size_eu.trim()) return v.size_eu;
  const sizes = Array.isArray(v.sizes) ? (v.sizes as Array<{ size?: unknown; type?: unknown }>) : [];
  const eu = sizes.find((s) => String(s?.type ?? "").trim().toLowerCase() === "eu")?.size;
  return typeof eu === "string" ? eu : null;
}
