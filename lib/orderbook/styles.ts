import { Prisma } from "@prisma/client";
import type { BookDb } from "./book";
import { gtinKeyOf, gtinSpellings, styleKeyOf } from "./images";

/**
 * The model's style code (« U1906980 », « DD1391-100 ») on every order line, so a person finds the line by it.
 * The channels rarely give it: a Galaxus line's SKU is our provider key (STX_<barcode>, NER_<barcode>), a Decathlon
 * line has none. Read from the catalogue, best source first:
 *   1  KickDB (the StockX catalogue), by barcode
 *   2  our feed variant, by the line's provider key
 *   3  our feed variant, by barcode
 *   4  our warehouse item, by barcode
 *   5  the line's own SKU, size suffix cut (Shopify)
 * One query per pass for the codes not yet known, kept in memory 30 min (misses too, 2 min after a failed read).
 */

const TTL_MS = 30 * 60_000;
const ERROR_TTL_MS = 2 * 60_000;
type Found = { style: string; rank: number };
const cache = new Map<string, { found: Found | null; at: number; ttl: number }>();

/** A usable style code, upper case; null for a barcode, a provider key, an internal id or a code too short. */
export function cleanStyle(v: string | null | undefined): string | null {
  const s = String(v ?? "").trim().toUpperCase();
  if (s.length < 4 || s.length > 40) return null;
  if (/^\d{8,}$/.test(s)) return null;
  if (s.includes("_") || /^(STX|NER|WHS)[:-]/.test(s)) return null;
  if (/^[0-9A-F]{8}-[0-9A-F]{4}-/.test(s)) return null;
  // A style code always carries a digit (FY5717, U9060493): a bare word (« HOODIE ») is a catalogue placeholder.
  if (!/\d/.test(s)) return null;
  return s;
}

/** A SKU that names our feed record (STX_197673280010): looked up as a provider key. */
export const providerKeyOf = (sku: string | null | undefined): string | null => {
  const s = String(sku ?? "").trim();
  return /^[A-Za-z]{2,6}_\S{4,}$/.test(s) ? s : null;
};

const better = (a: Found | null | undefined, b: Found | null | undefined): Found | null => (!a ? (b ?? null) : !b || a.rank <= b.rank ? a : b);

/** Pure: the style code of one line from what the catalogue answered. */
export function pickStyle(
  line: { gtin: string | null; sku: string | null },
  byGtin: ReadonlyMap<string, Found | null>,
  byKey: ReadonlyMap<string, Found | null>
): string | null {
  const g = gtinKeyOf(line.gtin);
  const k = providerKeyOf(line.sku);
  const own = k ? null : cleanStyle(/\s/.test(String(line.sku ?? "").trim()) ? null : styleKeyOf(line.sku));
  const best = better(better(g ? byGtin.get(g) : null, k ? byKey.get(k) : null), own ? { style: own, rank: 5 } : null);
  return best?.style ?? null;
}

type StyleLookup = (gtins: string[], keys: string[]) => Promise<{ byGtin: Map<string, Found>; byKey: Map<string, Found> }>;

/** The catalogue, in ONE query: each branch compares a plain indexed column with the codes (index lookups only). */
export function catalogStyleLookup(db: BookDb): StyleLookup {
  return async (gtins, keys) => {
    const byGtin = new Map<string, Found>();
    const byKey = new Map<string, Found>();
    const g = [...new Set(gtins.flatMap(gtinSpellings))];
    const parts: Prisma.Sql[] = [];
    if (g.length) {
      const inG = Prisma.join(g);
      parts.push(
        Prisma.sql`SELECT 1 AS rank, 'g' AS kind, v."gtin" AS code, p."styleId" AS style FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId" WHERE p."styleId" IS NOT NULL AND v."gtin" IN (${inG})`,
        Prisma.sql`SELECT 1, 'g', v."ean", p."styleId" FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId" WHERE p."styleId" IS NOT NULL AND v."ean" IN (${inG})`,
        Prisma.sql`SELECT 3, 'g', "gtin", "supplierSku" FROM "SupplierVariant" WHERE "gtin" IN (${inG})`,
        Prisma.sql`SELECT 4, 'g', a."value", i."styleCode" FROM "WarehouseItemAlias" a JOIN "WarehouseItem" i ON i."id" = a."itemId" WHERE a."namespace" = 'GTIN' AND i."styleCode" IS NOT NULL AND a."value" IN (${inG})`
      );
    }
    if (keys.length) parts.push(Prisma.sql`SELECT 2, 'k', "providerKey", "supplierSku" FROM "SupplierVariant" WHERE "providerKey" IN (${Prisma.join(keys)})`);
    if (!parts.length) return { byGtin, byKey };
    const rows = await db.$queryRaw<Array<{ rank: number; kind: string; code: string | null; style: string | null }>>(Prisma.join(parts, " UNION ALL "));
    for (const r of rows) {
      const style = cleanStyle(r.style);
      if (!style) continue;
      const found = { style, rank: Number(r.rank) };
      const map = r.kind === "k" ? byKey : byGtin;
      const key = r.kind === "k" ? String(r.code ?? "").trim() : gtinKeyOf(r.code);
      if (key) map.set(key, better(map.get(key), found)!);
    }
    return { byGtin, byKey };
  };
}

/** Lines get their style code. Never fails: without the catalogue the lines come back as they were. */
export async function withCatalogStyles<T extends { gtin: string | null; sku: string | null; styleCode?: string | null }>(
  db: BookDb,
  lines: T[],
  lookup: StyleLookup = catalogStyleLookup(db),
  now: number = Date.now()
): Promise<T[]> {
  const fresh = (k: string) => {
    const c = cache.get(k);
    return c && now - c.at < c.ttl ? c : null;
  };
  const todo = lines.filter((l) => !l.styleCode);
  const gtins = [...new Set(todo.map((l) => gtinKeyOf(l.gtin)).filter((k): k is string => Boolean(k) && !fresh(`g:${k}`)))];
  const keys = [...new Set(todo.map((l) => providerKeyOf(l.sku)).filter((k): k is string => Boolean(k) && !fresh(`k:${k}`)))];
  if (gtins.length || keys.length) {
    try {
      const found = await lookup(gtins, keys);
      for (const g of gtins) cache.set(`g:${g}`, { found: found.byGtin.get(g) ?? null, at: now, ttl: TTL_MS });
      for (const k of keys) cache.set(`k:${k}`, { found: found.byKey.get(k) ?? null, at: now, ttl: TTL_MS });
    } catch (err) {
      console.warn(`[orderbook] catalogue style codes: ${(err as Error)?.message ?? err}`);
      for (const g of gtins) cache.set(`g:${g}`, { found: null, at: now, ttl: ERROR_TTL_MS });
      for (const k of keys) cache.set(`k:${k}`, { found: null, at: now, ttl: ERROR_TTL_MS });
    }
  }
  const byGtin = new Map<string, Found | null>();
  const byKey = new Map<string, Found | null>();
  for (const [k, v] of cache) {
    if (k.startsWith("g:")) byGtin.set(k.slice(2), v.found);
    else if (k.startsWith("k:")) byKey.set(k.slice(2), v.found);
  }
  return lines.map((l) => (l.styleCode ? l : { ...l, styleCode: pickStyle(l, byGtin, byKey) }));
}

/** Tests only. */
export function clearCatalogStyleCache(): void {
  cache.clear();
}
