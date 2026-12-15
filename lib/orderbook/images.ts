import { Prisma } from "@prisma/client";
import { styleIdFromSku } from "@/lib/stockxAutoCheckout/prebuyDedupe";
import type { BookDb } from "./book";
import type { UnitObservation } from "./types";

/**
 * A photo for every order line. The channels give one only sometimes:
 *   Shopify    the line's own image (null once the product or variant was deleted or has no image)
 *   Galaxus    the main image of the master data we send, by provider key (null once the key left the feed)
 *   Decathlon  never
 * A line without a photo takes the catalogue's, by barcode first, then by style code. Read in one batch per
 * pass and kept in memory, misses too: a Decathlon line (never a channel photo) is looked up once per code, then
 * not again for 30 min; a failed read is retried after 2 min. The book's 90-second pass costs one query at most.
 */

const TTL_MS = 30 * 60_000;
/** A catalogue that could not be read is asked again after this, not on every 90-second pass. */
const ERROR_TTL_MS = 2 * 60_000;
const cache = new Map<string, { url: string | null; at: number; ttl: number }>();

/** Barcode as the catalogue keys it: digits, no leading zeros. */
export const gtinKeyOf = (v: string | null | undefined): string | null => {
  const d = String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
  return d.length >= 8 ? d : null;
};
export const styleKeyOf = (sku: string | null | undefined): string | null => {
  const s = styleIdFromSku(sku);
  const k = String(s ?? "").trim().toUpperCase();
  return k.length >= 4 ? k : null;
};

const isUrl = (v: unknown): v is string => typeof v === "string" && /^https?:\/\//i.test(v.trim());

/** First image of a SupplierVariant.images JSON (array of strings or of { url | src }). */
export function firstJsonImage(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  for (const v of raw) {
    if (isUrl(v)) return v.trim();
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const k of ["url", "src", "imageUrl"]) if (isUrl(o[k])) return String(o[k]).trim();
    }
  }
  return null;
}

/** Pure: the photo of one line, its own first, then the catalogue's by barcode, then by style code. */
export function pickImage(
  line: { imageUrl: string | null; gtin: string | null; sku: string | null },
  byGtin: ReadonlyMap<string, string | null>,
  byStyle: ReadonlyMap<string, string | null>
): string | null {
  if (isUrl(line.imageUrl)) return line.imageUrl;
  const g = gtinKeyOf(line.gtin);
  const s = styleKeyOf(line.sku);
  return (g ? byGtin.get(g) : null) ?? (s ? byStyle.get(s) : null) ?? line.imageUrl ?? null;
}

type Lookup = (gtins: string[], styles: string[]) => Promise<{ byGtin: Map<string, string | null>; byStyle: Map<string, string | null> }>;

/** Spellings a barcode key can be stored under: as keyed (no leading zeros) and zero-padded to UPC-A / EAN-13 / GTIN-14. */
export function gtinSpellings(key: string): string[] {
  const out = new Set<string>([key]);
  for (const n of [12, 13, 14]) if (key.length <= n) out.add(key.padStart(n, "0"));
  return [...out];
}
/** Spellings a style key can be stored under (keys are upper case). */
export function styleSpellings(key: string): string[] {
  return [...new Set([key, key.toUpperCase(), key.toLowerCase()])];
}

/**
 * The catalogue, read in ONE query for every missing code: KickDB (barcode, EAN and style), our feed variants,
 * our warehouse items. Every branch compares a plain indexed column with the code's spellings (no function on
 * the column), so each branch is an index lookup, never a table scan.
 */
export function catalogLookup(db: BookDb): Lookup {
  return async (gtins, styles) => {
    const byGtin = new Map<string, string | null>();
    const byStyle = new Map<string, string | null>();
    const put = (m: Map<string, string | null>, k: string | null, url: string | null) => {
      if (k && isUrl(url) && !m.get(k)) m.set(k, url.trim());
    };
    const g = [...new Set(gtins.flatMap(gtinSpellings))];
    const st = [...new Set(styles.flatMap(styleSpellings))];
    const parts: Prisma.Sql[] = [];
    if (g.length) {
      const inG = Prisma.join(g);
      parts.push(
        Prisma.sql`SELECT 'g' AS kind, v."gtin" AS code, p."imageUrl" AS img, NULL::jsonb AS images FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId" WHERE p."imageUrl" IS NOT NULL AND v."gtin" IN (${inG})`,
        Prisma.sql`SELECT 'g', v."ean", p."imageUrl", NULL::jsonb FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId" WHERE p."imageUrl" IS NOT NULL AND v."ean" IN (${inG})`,
        Prisma.sql`SELECT 'g', "gtin", COALESCE("hostedImageUrl", "sourceImageUrl"), "images"::jsonb FROM "SupplierVariant" WHERE "gtin" IN (${inG})`,
        Prisma.sql`SELECT 'g', a."value", i."imageUrl", NULL::jsonb FROM "WarehouseItemAlias" a JOIN "WarehouseItem" i ON i."id" = a."itemId" WHERE a."namespace" = 'GTIN' AND i."imageUrl" IS NOT NULL AND a."value" IN (${inG})`
      );
    }
    if (st.length) {
      parts.push(Prisma.sql`SELECT 's' AS kind, "styleId" AS code, "imageUrl" AS img, NULL::jsonb AS images FROM "KickDBProduct" WHERE "imageUrl" IS NOT NULL AND "styleId" IN (${Prisma.join(st)})`);
    }
    if (!parts.length) return { byGtin, byStyle };
    const rows = await db.$queryRaw<Array<{ kind: string; code: string | null; img: string | null; images: unknown }>>(Prisma.join(parts, " UNION ALL "));
    for (const r of rows) {
      if (r.kind === "s") put(byStyle, String(r.code ?? "").trim().toUpperCase() || null, r.img);
      else put(byGtin, gtinKeyOf(r.code), r.img ?? firstJsonImage(r.images));
    }
    return { byGtin, byStyle };
  };
}

/**
 * Observations whose line has no photo get the catalogue's. Never fails: without the catalogue (other database,
 * a table missing) the observations are returned as they came.
 */
export async function withCatalogImages<T extends Pick<UnitObservation, "imageUrl" | "gtin" | "sku">>(db: BookDb, observations: T[], lookup: Lookup = catalogLookup(db), now: number = Date.now()): Promise<T[]> {
  const missing = observations.filter((o) => !isUrl(o.imageUrl));
  if (!missing.length) return observations;
  const fresh = (k: string) => {
    const c = cache.get(k);
    return c && now - c.at < c.ttl ? c : null;
  };
  const gtins = [...new Set(missing.map((o) => gtinKeyOf(o.gtin)).filter((k): k is string => Boolean(k) && !fresh(`g:${k}`)))];
  const styles = [...new Set(missing.map((o) => styleKeyOf(o.sku)).filter((k): k is string => Boolean(k) && !fresh(`s:${k}`)))];
  if (gtins.length || styles.length) {
    try {
      const found = await lookup(gtins, styles);
      for (const g of gtins) cache.set(`g:${g}`, { url: found.byGtin.get(g) ?? null, at: now, ttl: TTL_MS });
      for (const s of styles) cache.set(`s:${s}`, { url: found.byStyle.get(s) ?? null, at: now, ttl: TTL_MS });
    } catch (err) {
      console.warn(`[orderbook] catalogue photos: ${(err as Error)?.message ?? err}`);
      // Remember the miss briefly: a catalogue that cannot be read is not hit again on every pass.
      for (const g of gtins) cache.set(`g:${g}`, { url: null, at: now, ttl: ERROR_TTL_MS });
      for (const s of styles) cache.set(`s:${s}`, { url: null, at: now, ttl: ERROR_TTL_MS });
    }
  }
  const byGtin = new Map<string, string | null>();
  const byStyle = new Map<string, string | null>();
  for (const [k, v] of cache) {
    if (k.startsWith("g:")) byGtin.set(k.slice(2), v.url);
    else if (k.startsWith("s:")) byStyle.set(k.slice(2), v.url);
  }
  return observations.map((o) => (isUrl(o.imageUrl) ? o : { ...o, imageUrl: pickImage(o, byGtin, byStyle) }));
}

/** Tests only. */
export function clearCatalogImageCache(): void {
  cache.clear();
}
