import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { gtinLookupVariants } from "@/lib/warehouse/codes";
import type { CatalogCandidate } from "@/lib/warehouse/types";

/**
 * Every table of ours that carries a barcode, read before any third party is asked.
 *
 * The catalogue lookup reads KickDB, supplier variants and the warehouse itself. A pair we bought on StockX, sold on
 * Galaxus or Decathlon, ordered from a supplier, saw at Aubonne or got from a partner is also named in its own table,
 * with its size: a scan must find it there instead of answering « inconnu ». Read only, each table on its own short
 * budget (a slow table never blocks the others), all of them at once.
 */

type OwnRow = {
  name: string | null;
  brand: string | null;
  size: string | null;
  sku: string | null;
  imageUrl: string | null;
  gtin: string | null;
  supplierVariantId: string | null;
};

type OwnSource = {
  /** Shown to the operator next to the candidate: where we already met this barcode. */
  origin: string;
  byGtin: (codes: string[]) => Prisma.Sql;
  /** Same table searched by name / reference (manual search). Null: no searchable name there. */
  byText: ((likes: string[]) => Prisma.Sql) | null;
};

const TABLE_BUDGET_MS = 2_500;

const SOURCES: OwnSource[] = [
  {
    origin: "Achat StockX",
    byGtin: (codes) => Prisma.sql`
      SELECT sv."supplierProductName" AS name, sv."supplierBrand" AS brand, coalesce(sv."sizeRaw", sv."sizeNormalized") AS size,
             sv."supplierSku" AS sku, coalesce(sv."hostedImageUrl", sv."sourceImageUrl") AS "imageUrl", u."gtin", sv."supplierVariantId"
      FROM "StxPurchaseUnit" u JOIN "SupplierVariant" sv ON sv."supplierVariantId" = u."supplierVariantId"
      WHERE u."gtin" IN (${Prisma.join(codes)}) ORDER BY u."createdAt" DESC LIMIT 3`,
    byText: (likes) => Prisma.sql`
      SELECT DISTINCT ON (u."gtin") sv."supplierProductName" AS name, sv."supplierBrand" AS brand, coalesce(sv."sizeRaw", sv."sizeNormalized") AS size,
             sv."supplierSku" AS sku, coalesce(sv."hostedImageUrl", sv."sourceImageUrl") AS "imageUrl", u."gtin", sv."supplierVariantId"
      FROM "StxPurchaseUnit" u JOIN "SupplierVariant" sv ON sv."supplierVariantId" = u."supplierVariantId"
      WHERE sv."supplierProductName" ILIKE ALL(${likes}::text[]) OR sv."supplierSku" ILIKE ALL(${likes}::text[])
      ORDER BY u."gtin" LIMIT 40`,
  },
  {
    origin: "Carnet de commandes",
    byGtin: (codes) => Prisma.sql`
      SELECT "productName" AS name, NULL AS brand, "sizeLabel" AS size, "sku", "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "OrderBookUnit" WHERE "gtin" IN (${Prisma.join(codes)}) ORDER BY "createdAt" DESC LIMIT 3`,
    byText: (likes) => Prisma.sql`
      SELECT DISTINCT ON ("gtin") "productName" AS name, NULL AS brand, "sizeLabel" AS size, "sku", "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "OrderBookUnit" WHERE "gtin" IS NOT NULL AND ("productName" ILIKE ALL(${likes}::text[]) OR "sku" ILIKE ALL(${likes}::text[]))
      ORDER BY "gtin" LIMIT 40`,
  },
  {
    origin: "Commande fournisseur",
    byGtin: (codes) => Prisma.sql`
      SELECT "productName" AS name, NULL AS brand, "sizeLabel" AS size, "sku", "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "SupplierPurchaseOrderLine" WHERE "gtin" IN (${Prisma.join(codes)}) ORDER BY "createdAt" DESC LIMIT 3`,
    byText: (likes) => Prisma.sql`
      SELECT DISTINCT ON ("gtin") "productName" AS name, NULL AS brand, "sizeLabel" AS size, "sku", "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "SupplierPurchaseOrderLine" WHERE "gtin" IS NOT NULL AND ("productName" ILIKE ALL(${likes}::text[]) OR "sku" ILIKE ALL(${likes}::text[]))
      ORDER BY "gtin" LIMIT 40`,
  },
  {
    origin: "Commande Galaxus",
    byGtin: (codes) => Prisma.sql`
      SELECT "productName" AS name, NULL AS brand, "size", "supplierSku" AS sku, NULL AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "GalaxusOrderLine" WHERE "gtin" IN (${Prisma.join(codes)}) ORDER BY "createdAt" DESC LIMIT 3`,
    byText: (likes) => Prisma.sql`
      SELECT DISTINCT ON ("gtin") "productName" AS name, NULL AS brand, "size", "supplierSku" AS sku, NULL AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "GalaxusOrderLine" WHERE "gtin" IS NOT NULL AND "productName" ILIKE ALL(${likes}::text[])
      ORDER BY "gtin" LIMIT 40`,
  },
  {
    origin: "Commande Decathlon",
    byGtin: (codes) => Prisma.sql`
      SELECT "productTitle" AS name, NULL AS brand, "size", NULL AS sku, NULL AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "DecathlonOrderLine" WHERE "gtin" IN (${Prisma.join(codes)}) ORDER BY "createdAt" DESC LIMIT 3`,
    byText: (likes) => Prisma.sql`
      SELECT DISTINCT ON ("gtin") "productTitle" AS name, NULL AS brand, "size", NULL AS sku, NULL AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "DecathlonOrderLine" WHERE "gtin" IS NOT NULL AND "productTitle" ILIKE ALL(${likes}::text[])
      ORDER BY "gtin" LIMIT 40`,
  },
  {
    origin: "Stock Aubonne",
    byGtin: (codes) => Prisma.sql`
      SELECT "name", NULL AS brand, CASE WHEN "sizeEu" IS NULL THEN NULL ELSE 'EU ' || "sizeEu" END AS size, "styleColor" AS sku, "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "AubonneStoreStock" WHERE "gtin" IN (${Prisma.join(codes)}) LIMIT 3`,
    byText: (likes) => Prisma.sql`
      SELECT "name", NULL AS brand, CASE WHEN "sizeEu" IS NULL THEN NULL ELSE 'EU ' || "sizeEu" END AS size, "styleColor" AS sku, "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "AubonneStoreStock" WHERE "name" ILIKE ALL(${likes}::text[]) OR "styleColor" ILIKE ALL(${likes}::text[])
      ORDER BY "styleColor", "sizeEu" LIMIT 40`,
  },
  {
    origin: "Produit partenaire",
    byGtin: (codes) => Prisma.sql`
      SELECT "title" AS name, "brand", "size", NULL AS sku, "mainImageUrl" AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "AlternativeProduct" WHERE "gtin" IN (${Prisma.join(codes)}) LIMIT 3`,
    byText: (likes) => Prisma.sql`
      SELECT "title" AS name, "brand", "size", NULL AS sku, "mainImageUrl" AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "AlternativeProduct" WHERE "title" ILIKE ALL(${likes}::text[]) LIMIT 40`,
  },
  {
    origin: "Catalogue partenaire",
    byGtin: (codes) => Prisma.sql`
      SELECT "productName" AS name, "brand", "sizeRaw" AS size, "externalSku" AS sku,
             CASE jsonb_typeof("images"::jsonb->0)
               WHEN 'string' THEN "images"::jsonb->>0
               WHEN 'object' THEN coalesce("images"::jsonb->0->>'url', "images"::jsonb->0->>'src')
             END AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "PartnerVariant" WHERE "gtin" IN (${Prisma.join(codes)}) LIMIT 3`,
    byText: null,
  },
  {
    origin: "Relevé de prix",
    byGtin: (codes) => Prisma.sql`
      SELECT "title" AS name, NULL AS brand, "size", "sku", NULL AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "PriceObservation" WHERE "gtin" IN (${Prisma.join(codes)}) AND "title" IS NOT NULL ORDER BY "observedAt" DESC LIMIT 3`,
    byText: null,
  },
  {
    origin: "Fiche fournisseur",
    byGtin: (codes) => Prisma.sql`
      SELECT "product_name" AS name, NULL AS brand, NULL AS size, "supplier_sku" AS sku, "image_url" AS "imageUrl", "gtin", "supplier_variant_id" AS "supplierVariantId"
      FROM "supplier_stock_review_items" WHERE "gtin" IN (${Prisma.join(codes)}) AND "product_name" IS NOT NULL LIMIT 3`,
    byText: null,
  },
  {
    origin: "Livraison annoncée",
    byGtin: (codes) => Prisma.sql`
      SELECT "description" AS name, NULL AS brand, "sizeLabel" AS size, NULL AS sku, "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "WarehouseInboundLine" WHERE "gtin" IN (${Prisma.join(codes)}) AND "description" IS NOT NULL LIMIT 3`,
    byText: null,
  },
  {
    origin: "Lot de réception",
    byGtin: (codes) => Prisma.sql`
      SELECT "description" AS name, NULL AS brand, "sizeLabel" AS size, NULL AS sku, NULL AS "imageUrl", "gtin", NULL AS "supplierVariantId"
      FROM "WarehouseBatchLine" WHERE "gtin" IN (${Prisma.join(codes)}) AND "description" IS NOT NULL ORDER BY "createdAt" DESC LIMIT 3`,
    byText: null,
  },
];

const clean = (v: string | null | undefined) => {
  const t = String(v ?? "").trim();
  return t ? t : null;
};

/** « Nike Total 90 (48.5) » → the name, and the size the shop glued at the end. */
export function splitNameSize(raw: string): { name: string; size: string | null } {
  const m = /^(.*\S)\s*\((?:EU\s*)?(\d{1,2}(?:[.,]\d)?(?:\s*[123]\/3)?|XXS|XS|S|M|L|XL|XXL|2XL|3XL)\)\s*$/i.exec(raw.trim());
  return m ? { name: m[1].trim(), size: m[2].trim() } : { name: raw.trim(), size: null };
}

/**
 * A size as our tables write it. « EU 42 », « US M 9.5 » keep their system; a bare 16–52 is a European size (no
 * US or UK size reaches 16); letters (M, XL) and anything else stay as written, never converted.
 */
export function ownSize(raw: string | null | undefined): Pick<CatalogCandidate, "sizeSystem" | "sizeLabel" | "sizeEu" | "sizeUs"> {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return { sizeSystem: null, sizeLabel: null, sizeEu: null, sizeUs: null };
  const eu = /^EU\s*(.+)$/i.exec(s);
  if (eu) return { sizeSystem: "EU", sizeLabel: `EU ${eu[1]}`, sizeEu: eu[1], sizeUs: null };
  const us = /^US\s*(.+)$/i.exec(s);
  if (us) return { sizeSystem: "US", sizeLabel: `US ${us[1]}`, sizeEu: null, sizeUs: us[1] };
  const bare = /^(\d{1,2})(?:[.,](\d))?(\s*[12]\/3)?$/.exec(s);
  if (bare && Number(bare[1]) >= 16 && Number(bare[1]) <= 52) {
    const v = `${bare[1]}${bare[2] ? `.${bare[2]}` : ""}${bare[3] ? ` ${bare[3].trim()}` : ""}`;
    return { sizeSystem: "EU", sizeLabel: `EU ${v}`, sizeEu: v, sizeUs: null };
  }
  return { sizeSystem: null, sizeLabel: s, sizeEu: null, sizeUs: null };
}

/** The brand's style code in a sku (« IF4098-084-38 » → IF4098-084). Channel keys (STX_…, NER_…) and ids are no style. */
export function ownStyle(sku: string | null | undefined): string | null {
  const raw = String(sku ?? "").trim();
  if (!raw || /^[A-Z]{2,5}_/i.test(raw) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(raw) || /^\d{8,14}$/.test(raw)) return null;
  const style = raw.replace(/-(?:EU\s*)?\d{1,2}(?:[.,]\d)?(?:\s*[123]\/[23])?[CYW]?$/i, "").trim();
  return style.length >= 4 ? style : null;
}

function candidateFrom(gtin: string, origin: string, row: OwnRow): CatalogCandidate | null {
  const rawName = clean(row.name);
  if (!rawName) return null;
  const split = splitNameSize(rawName);
  return {
    source: row.supplierVariantId ? "SUPPLIER_VARIANT" : "ONLINE",
    origin,
    gtin,
    brand: clean(row.brand),
    name: split.name,
    styleCode: ownStyle(row.sku),
    colorway: null,
    ...ownSize(clean(row.size) ?? split.size),
    imageUrl: clean(row.imageUrl),
    kickdbVariantId: null,
    supplierVariantId: row.supplierVariantId ?? null,
  };
}

type Runner = (sql: Prisma.Sql) => Promise<OwnRow[]>;
const defaultRunner: Runner = (sql) => prisma.$queryRaw<OwnRow[]>(sql);

async function withinBudget<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]);
  } catch (error) {
    console.warn("[WAREHOUSE][OWN-DATA] table read failed", error instanceof Error ? error.message.slice(0, 160) : String(error));
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The barcode in our own tables. One candidate (one barcode is one size of one model): the first source that names it
 * with a size, completed by the others (brand, photo, style) — they all describe the same box.
 */
export async function ownDataByGtin(gtin: string, run: Runner = defaultRunner): Promise<CatalogCandidate[]> {
  const codes = gtinLookupVariants(gtin);
  if (codes.length === 0) return [];
  const found = await Promise.all(SOURCES.map((s) => withinBudget(run(s.byGtin(codes)), TABLE_BUDGET_MS, [] as OwnRow[]).then((rows) => ({ s, rows }))));
  const all: CatalogCandidate[] = [];
  for (const { s, rows } of found) {
    for (const row of rows) {
      const c = candidateFrom(gtin, s.origin, row);
      if (c) all.push(c);
    }
  }
  if (all.length === 0) return [];
  const best = all.find((c) => c.sizeLabel) ?? all[0];
  const fill = <K extends keyof CatalogCandidate>(key: K) => best[key] ?? all.find((c) => c[key])?.[key] ?? null;
  return [
    {
      ...best,
      brand: fill("brand") as string | null,
      styleCode: fill("styleCode") as string | null,
      imageUrl: fill("imageUrl") as string | null,
      supplierVariantId: fill("supplierVariantId") as string | null,
      source: fill("supplierVariantId") ? "SUPPLIER_VARIANT" : best.source,
    },
  ];
}

/** Manual search (model name, reference) in the same tables: every size we already met, with its barcode. */
export async function ownDataByText(query: string, run: Runner = defaultRunner): Promise<CatalogCandidate[]> {
  const words = String(query ?? "")
    .trim()
    .replace(/[%_\\]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  if (words.join("").length < 3) return [];
  const likes = words.map((w) => `%${w}%`);
  const found = await Promise.all(
    SOURCES.filter((s) => s.byText).map((s) => withinBudget(run(s.byText!(likes)), TABLE_BUDGET_MS, [] as OwnRow[]).then((rows) => ({ s, rows })))
  );
  const out: CatalogCandidate[] = [];
  const seen = new Set<string>();
  for (const { s, rows } of found) {
    for (const row of rows) {
      const gtin = clean(row.gtin);
      if (!gtin) continue;
      const key = gtin.replace(/^0+/, "");
      if (seen.has(key)) continue;
      const c = candidateFrom(gtin, s.origin, row);
      if (!c) continue;
      seen.add(key);
      out.push(c);
    }
  }
  return out.slice(0, 80);
}
