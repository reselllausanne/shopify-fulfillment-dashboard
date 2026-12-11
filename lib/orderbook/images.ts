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
 * pass and kept in memory (misses too), so the book's 90-second pass costs at most one query per new code.
 */

const TTL_MS = 30 * 60_000;
const cache = new Map<string, { url: string | null; at: number }>();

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

/** The catalogue, read once for every missing code: KickDB (barcode and style), our feed variants, our warehouse items. */
export function catalogLookup(db: BookDb): Lookup {
  return async (gtins, styles) => {
    const byGtin = new Map<string, string | null>();
    const byStyle = new Map<string, string | null>();
    const put = (m: Map<string, string | null>, k: string | null, url: string | null) => {
      if (k && isUrl(url) && !m.get(k)) m.set(k, url.trim());
    };
    if (gtins.length) {
      const kick = await db.$queryRaw<Array<{ g: string | null; e: string | null; img: string | null }>>(Prisma.sql`
        SELECT v."gtin" AS g, v."ean" AS e, p."imageUrl" AS img FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId"
        WHERE p."imageUrl" IS NOT NULL AND (ltrim(v."gtin", '0') IN (${Prisma.join(gtins)}) OR ltrim(v."ean", '0') IN (${Prisma.join(gtins)}))`);
      for (const r of kick) {
        put(byGtin, gtinKeyOf(r.g), r.img);
        put(byGtin, gtinKeyOf(r.e), r.img);
      }
      const sv = await db.$queryRaw<Array<{ g: string | null; hosted: string | null; src: string | null; images: unknown }>>(Prisma.sql`
        SELECT "gtin" AS g, "hostedImageUrl" AS hosted, "sourceImageUrl" AS src, "images" FROM "SupplierVariant" WHERE ltrim("gtin", '0') IN (${Prisma.join(gtins)})`);
      for (const r of sv) put(byGtin, gtinKeyOf(r.g), r.hosted ?? r.src ?? firstJsonImage(r.images));
      const wh = await db.$queryRaw<Array<{ g: string | null; img: string | null }>>(Prisma.sql`
        SELECT a."value" AS g, i."imageUrl" AS img FROM "WarehouseItemAlias" a JOIN "WarehouseItem" i ON i."id" = a."itemId"
        WHERE a."namespace" = 'GTIN' AND i."imageUrl" IS NOT NULL AND ltrim(a."value", '0') IN (${Prisma.join(gtins)})`);
      for (const r of wh) put(byGtin, gtinKeyOf(r.g), r.img);
    }
    if (styles.length) {
      const kick = await db.$queryRaw<Array<{ s: string | null; img: string | null }>>(Prisma.sql`
        SELECT upper("styleId") AS s, "imageUrl" AS img FROM "KickDBProduct" WHERE "imageUrl" IS NOT NULL AND upper("styleId") IN (${Prisma.join(styles)})`);
      for (const r of kick) put(byStyle, r.s, r.img);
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
    return c && now - c.at < TTL_MS ? c : null;
  };
  const gtins = [...new Set(missing.map((o) => gtinKeyOf(o.gtin)).filter((k): k is string => Boolean(k) && !fresh(`g:${k}`)))];
  const styles = [...new Set(missing.map((o) => styleKeyOf(o.sku)).filter((k): k is string => Boolean(k) && !fresh(`s:${k}`)))];
  if (gtins.length || styles.length) {
    try {
      const found = await lookup(gtins, styles);
      for (const g of gtins) cache.set(`g:${g}`, { url: found.byGtin.get(g) ?? null, at: now });
      for (const s of styles) cache.set(`s:${s}`, { url: found.byStyle.get(s) ?? null, at: now });
    } catch (err) {
      console.warn(`[orderbook] catalogue photos: ${(err as Error)?.message ?? err}`);
      return observations;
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
