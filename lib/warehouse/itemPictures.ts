import { Prisma } from "@prisma/client";
import type { WarehouseDb } from "./db";
import { findCatalogCandidatesByGtin } from "./items";

/**
 * Pictures of articles received without one. An article typed by hand at the reception (or made from a name found
 * online) keeps no picture, even when the catalogue knows its barcode: 30.12.2026, a New Balance 9060 entered by hand
 * showed an empty square in « Prix du stock » while its StockX photo was one read away. Only an empty picture is
 * filled; a picture already there is never replaced.
 */

/** Articles read per pass: a handful are missing in practice, and one whose barcode is unknown everywhere comes back each time. */
const PER_PASS = 40;

/** Pure. First usable address among the catalogue's (StockX first, see findCatalogCandidatesByGtin), then those found online for the barcode. */
export function pickItemPicture(catalog: (string | null | undefined)[], online: unknown): string | null {
  const urls = (online as { urls?: unknown } | null)?.urls;
  for (const u of [...catalog, ...(Array.isArray(urls) ? urls : [])]) {
    const s = typeof u === "string" ? u.trim() : "";
    if (/^https?:\/\//i.test(s)) return s;
  }
  return null;
}

export async function fillMissingItemPictures(db: WarehouseDb): Promise<{ filled: number; missing: number }> {
  const items = await db.$queryRaw<{ id: string; gtin: string }[]>(Prisma.sql`
    SELECT i."id", i."gtin" FROM "WarehouseItem" i
    WHERE coalesce(i."imageUrl", '') = '' AND i."gtin" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "WarehouseUnit" u WHERE u."itemId" = i."id" AND u."presence" = 'PRESENT')
    ORDER BY i."createdAt" DESC LIMIT ${PER_PASS}`);
  if (!items.length) return { filled: 0, missing: 0 };
  // A warehouse machine on its own database may not have the online finds.
  const table = await db.$queryRaw<{ ok: boolean }[]>(Prisma.sql`SELECT to_regclass('public."WarehouseCatalogEnrichment"') IS NOT NULL AS ok`);
  let filled = 0;
  for (const it of items) {
    const catalog = (await findCatalogCandidatesByGtin(db, it.gtin)).map((c) => c.imageUrl);
    const online = table[0]?.ok
      ? await db.$queryRaw<{ images: unknown }[]>(Prisma.sql`SELECT "images" FROM "WarehouseCatalogEnrichment" WHERE "gtinKey" = ${it.gtin.replace(/\D/g, "").replace(/^0+/, "")} LIMIT 1`)
      : [];
    const url = pickItemPicture(catalog, online[0]?.images);
    if (!url) continue;
    filled += await db.$executeRaw(Prisma.sql`
      UPDATE "WarehouseItem" SET "imageUrl" = ${url}, "updatedAt" = now() WHERE "id" = ${it.id} AND coalesce("imageUrl", '') = ''`);
  }
  return { filled, missing: items.length - filled };
}
