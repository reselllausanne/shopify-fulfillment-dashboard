/**
 * Official Nike barcode per EU size, read on nike.com (Swiss product feed) on 2026-12-26.
 *
 * StockX / KickDB attach several of these to the wrong size and copy them onto other editions
 * (AF1 '07 White 194500874961 = EU 44 at Nike and on Galaxus, EU 40 at StockX; the Travis Scott
 * Utopia pages carried the classic codes). Every import runs its barcode through officialGtin so a
 * refetch cannot bring the error back. Galaxus product records agree with Nike.
 */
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
 * - a listed edition (NO_GTIN_URLKEYS) carries none;
 * - a product of the table carries Nike's code for its EU size (none when Nike has no such size
 *   and the incoming code belongs to another size);
 * - any other product loses a code the table gives to a listed product.
 */
export function officialGtin(input: { urlKey: string | null | undefined; sizeEu: string | null | undefined; gtin: string | null }): string | null {
  const urlKey = String(input.urlKey ?? "").trim().toLowerCase();
  const gtin = input.gtin ? String(input.gtin).trim() : null;
  if (NO_GTIN_URLKEYS.has(urlKey)) return null;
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
 * - NO_GTIN editions keep none;
 * - on any other product only the codes that belong to a listed product are dropped.
 * Same object back when there is nothing to change.
 */
export function withOfficialGtins<T>(payload: T): T {
  if (!payload || typeof payload !== "object") return payload;
  const p = payload as Record<string, unknown>;
  if (!Array.isArray(p.variants)) return payload;
  const urlKey = String(p.slug ?? p.url_key ?? p.urlKey ?? "").trim().toLowerCase();
  const none = NO_GTIN_URLKEYS.has(urlKey);
  const table = OFFICIAL_GTIN_BY_URLKEY[urlKey];
  let changed = false;
  const variants = (p.variants as PayloadVariant[]).map((v) => {
    if (!v || typeof v !== "object") return v;
    const official = table?.[euKey(payloadSizeEu(v))];
    if (none || official) {
      changed = true;
      return { ...v, gtin: official ?? null, ean: null, identifiers: official ? [{ identifier: official, identifier_type: "UPC" }] : [] };
    }
    const ids = v.identifiers;
    const dirtyIds = Array.isArray(ids)
      ? ids.some((i) => OWNED_ID((i as { identifier?: unknown } | null)?.identifier))
      : Boolean(ids) && typeof ids === "object" && Object.values(ids as object).flat().some(OWNED_ID);
    if (!dirtyIds && !OWNED_ID(v.gtin) && !OWNED_ID(v.ean)) return v;
    changed = true;
    const out: PayloadVariant = { ...v };
    if (OWNED_ID(v.gtin)) out.gtin = null;
    if (OWNED_ID(v.ean)) out.ean = null;
    if (Array.isArray(ids)) out.identifiers = ids.filter((i) => !OWNED_ID((i as { identifier?: unknown } | null)?.identifier));
    else if (dirtyIds) {
      out.identifiers = Object.fromEntries(
        Object.entries(ids as Record<string, unknown>).map(([k, x]) => [k, (Array.isArray(x) ? x : [x]).filter((i) => !OWNED_ID(i))])
      );
    }
    return out;
  });
  return changed ? ({ ...p, variants } as T) : payload;
}

function payloadSizeEu(v: PayloadVariant): string | null {
  if (typeof v.size_eu === "string" && v.size_eu.trim()) return v.size_eu;
  const sizes = Array.isArray(v.sizes) ? (v.sizes as Array<{ size?: unknown; type?: unknown }>) : [];
  const eu = sizes.find((s) => String(s?.type ?? "").trim().toLowerCase() === "eu")?.size;
  return typeof eu === "string" ? eu : null;
}
