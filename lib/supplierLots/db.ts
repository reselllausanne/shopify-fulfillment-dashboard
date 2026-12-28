import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { normalizeSize, validateGtin } from "@/app/lib/normalize";
import { buildSupplierVariantId } from "@/app/lib/partnerImport";
import { assertMappingIntegrity, buildProviderKey } from "@/galaxus/supplier/providerKey";
import { draftLot, LOT_SUPPLIER_KEY, lotStockDelta, parseLots, type CatalogSize, type LotDraftRow } from "./core";

export type LotRow = {
  id: string;
  sku: string;
  name: string | null;
  imageUrl: string | null;
  size: string;
  gtin: string | null;
  price: number;
  stock: number;
  sold: number;
  updatedAt: string;
};

const LOT_ID_LIKE = `${LOT_SUPPLIER_KEY}:%`;
const KEY_PREFIX = LOT_SUPPLIER_KEY.toUpperCase();

export async function listLots(): Promise<LotRow[]> {
  const rows = await prisma.$queryRaw<any[]>(Prisma.sql`
    SELECT sv."supplierVariantId" AS id, sv."supplierSku" AS sku, sv."supplierProductName" AS name,
           COALESCE(sv."hostedImageUrl", sv."sourceImageUrl") AS "imageUrl", COALESCE(sv."sizeRaw", '') AS size, sv.gtin,
           sv.price::float8 AS price, sv.stock, sv."updatedAt",
           COALESCE((SELECT SUM(l.quantity) FROM "GalaxusOrderLine" l JOIN "GalaxusOrder" o ON o.id = l."orderId"
                     WHERE l."providerKey" = sv."providerKey" AND o."cancelledAt" IS NULL AND l."closedAt" IS NULL), 0)::int AS sold
    FROM "SupplierVariant" sv
    WHERE sv."supplierVariantId" LIKE ${LOT_ID_LIKE}`);
  const n = (s: string) => Number.parseFloat(s) + (/1\/3/.test(s) ? 1 / 3 : /2\/3/.test(s) ? 2 / 3 : 0) || 0;
  return rows
    .map((r) => ({ ...r, updatedAt: new Date(r.updatedAt).toISOString() }) as LotRow)
    .sort((a, b) => a.sku.localeCompare(b.sku) || n(a.size) - n(b.size) || a.size.localeCompare(b.size));
}

/** Everything the catalogue knows of a model: one line per size and barcode, whatever the supplier. */
async function loadCatalogSizes(sku: string): Promise<CatalogSize[]> {
  // The model's article code is written with or without case by the suppliers; both writings use the index.
  const writings = [...new Set([sku, sku.toUpperCase(), sku.toLowerCase()])];
  const rows = await prisma.$queryRaw<any[]>(Prisma.sql`
    SELECT COALESCE(sv."sizeRaw", '') AS size, sv.gtin, sv."supplierProductName" AS name, sv."supplierBrand" AS brand,
           sv."supplierGender" AS gender, sv."supplierColorway" AS colorway,
           COALESCE(sv."hostedImageUrl", sv."sourceImageUrl") AS "imageUrl", sv."supplierVariantId" AS id
    FROM "SupplierVariant" sv
    WHERE sv."supplierSku" IN (${Prisma.join(writings)}) AND sv.gtin IS NOT NULL
    UNION ALL
    SELECT COALESCE(kv."sizeEu", '') AS size, kv.gtin, kp.name, kp.brand, kp.gender, kp.colorway, kp."imageUrl", 'kickdb' AS id
    FROM "KickDBProduct" kp JOIN "KickDBVariant" kv ON kv."productId" = kp.id
    WHERE kp."styleId" IN (${Prisma.join(writings)}) AND kv.gtin IS NOT NULL`);
  // StockX first: clean name and picture. Our own earlier lot rows come next, then the others.
  const rank = (id: string) => (/^stx_/i.test(id) ? 0 : /^the:/i.test(id) ? 1 : id === "kickdb" ? 2 : 3);
  return rows.filter((r) => r.size && validateGtin(r.gtin)).sort((a, b) => rank(a.id) - rank(b.id));
}

export async function previewLots(text: string) {
  const { lots, unread } = parseLots(text);
  const out: Array<{ sku: string } & ReturnType<typeof draftLot>> = [];
  for (const lot of lots) out.push({ sku: lot.sku, ...draftLot(lot, await loadCatalogSizes(lot.sku)) });
  return { lots: out.filter((l) => l.rows.length), unread };
}

export type SaveRow = Pick<LotDraftRow, "sku" | "size" | "qty" | "gtin" | "name" | "brand" | "gender" | "colorway" | "imageUrl"> & { price: number };

const upc = (gtin: string) => (gtin.length === 13 && gtin.startsWith("0") ? gtin.slice(1) : gtin);

function checkedRow(r: SaveRow) {
  const where = `${r.sku} ${r.size}`;
  const size = normalizeSize(r.size);
  if (!r.sku || !size) throw new Error(`${where} : modèle ou taille manquant.`);
  if (!r.gtin || !validateGtin(r.gtin)) throw new Error(`${where} : code-barres manquant ou faux.`);
  if (!r.name || !r.brand) throw new Error(`${where} : nom ou marque manquant.`);
  if (!/^https:\/\//i.test(String(r.imageUrl ?? ""))) throw new Error(`${where} : photo manquante (adresse https).`);
  if (!(Number(r.price) > 0) || Number(r.price) > 5000) throw new Error(`${where} : prix invalide.`);
  if (!Number.isInteger(r.qty) || r.qty < 0 || r.qty > 9999) throw new Error(`${where} : quantité invalide.`);
  const gtin = upc(r.gtin);
  const id = buildSupplierVariantId(KEY_PREFIX, r.sku, size);
  const providerKey = buildProviderKey(gtin, id);
  if (!providerKey) throw new Error(`${where} : clé Galaxus impossible à former.`);
  assertMappingIntegrity({ supplierVariantId: id, gtin, providerKey, status: "SUPPLIER_GTIN" });
  return { r, id, gtin, providerKey, size };
}

/** Puts the lines on sale (or rewrites them). All or nothing. Returns the Galaxus keys to push. */
export async function saveLots(rows: SaveRow[]): Promise<string[]> {
  if (!rows.length) throw new Error("Aucune ligne.");
  if (rows.length > 300) throw new Error("300 lignes au plus à la fois.");
  const checked = rows.map(checkedRow);
  if (new Set(checked.map((c) => c.id)).size !== checked.length || new Set(checked.map((c) => c.gtin)).size !== checked.length)
    throw new Error("Une taille ou un code-barres est écrit deux fois.");
  const now = new Date();
  await prisma.$transaction(
    async (tx) => {
      for (const c of checked) {
        const data = {
          supplierSku: c.r.sku,
          providerKey: c.providerKey,
          gtin: c.gtin,
          price: new Prisma.Decimal(Number(c.r.price).toFixed(2)),
          stock: c.r.qty,
          sizeRaw: c.r.size,
          sizeNormalized: c.size,
          supplierBrand: c.r.brand,
          supplierProductName: c.r.name,
          supplierGender: c.r.gender,
          supplierColorway: c.r.colorway,
          sourceImageUrl: c.r.imageUrl,
          images: [c.r.imageUrl] as Prisma.InputJsonValue,
          lastSyncAt: now,
        };
        await tx.supplierVariant.upsert({ where: { supplierVariantId: c.id }, create: { id: randomUUID(), supplierVariantId: c.id, ...data }, update: data });
        const mapping = { gtin: c.gtin, providerKey: c.providerKey, status: "SUPPLIER_GTIN" };
        await tx.variantMapping.upsert({ where: { supplierVariantId: c.id }, create: { supplierVariantId: c.id, ...mapping }, update: mapping });
      }
    },
    { timeout: 60_000 }
  );
  return checked.map((c) => c.providerKey);
}

/** A new price and/or number of pairs left, typed on the page. */
export async function updateLots(updates: Array<{ id: string; price?: number; stock?: number }>): Promise<string[]> {
  if (!updates.length || updates.length > 300) throw new Error("Rien à modifier.");
  for (const u of updates) {
    if (!u.id?.startsWith(`${LOT_SUPPLIER_KEY}:`)) throw new Error("Cette ligne n'est pas un lot fournisseur.");
    if (u.price !== undefined && !(u.price > 0 && u.price <= 5000)) throw new Error("Prix invalide.");
    if (u.stock !== undefined && !(Number.isInteger(u.stock) && u.stock >= 0 && u.stock <= 9999)) throw new Error("Quantité invalide.");
  }
  const now = new Date();
  const rows = await prisma.$transaction(
    updates.map((u) =>
      prisma.supplierVariant.update({
        where: { supplierVariantId: u.id },
        data: {
          ...(u.price !== undefined ? { price: new Prisma.Decimal(u.price.toFixed(2)) } : {}),
          ...(u.stock !== undefined ? { stock: u.stock } : {}),
          lastSyncAt: now,
        },
        select: { providerKey: true },
      })
    )
  );
  return rows.map((r) => r.providerKey).filter((k): k is string => Boolean(k));
}

/** A Galaxus or shop movement on a lot row: the pairs left go down with the sale, in the same transaction. */
export async function applyLotSale(
  tx: { $executeRaw: (query: Prisma.Sql) => Promise<unknown> },
  input: { supplierVariantId: string; eventType: string; quantity: number }
): Promise<void> {
  if (!input.supplierVariantId.toLowerCase().startsWith(`${LOT_SUPPLIER_KEY}:`)) return;
  const delta = lotStockDelta(input.eventType, input.quantity);
  if (!delta) return;
  await tx.$executeRaw(Prisma.sql`
    UPDATE "SupplierVariant" SET stock = GREATEST(0, stock + ${delta}::int), "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE "supplierVariantId" = ${input.supplierVariantId}`);
}
