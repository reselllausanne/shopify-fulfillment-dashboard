import { Prisma, type PrismaClient } from "@prisma/client";
import { expandGtinCandidates } from "@/lib/gtinCandidates";
import { isSharedBoxCode } from "@/lib/sharedBoxCodes";
import { createItemTx, findItemsByGtin, linkGtinsTx } from "@/lib/warehouse/items";
import "@/lib/warehouseSizeCharts";

/**
 * The barcodes we have learned. A box often carries another barcode than the order line (ASICS, Puma have several per
 * size). WarehouseItemAlias remembers every code of one model in one size; receiving fills it, and so does
 * « C'est cette paire » at packing. The catalogue also knows two codes for many sizes (US barcode and European one,
 * Puma and ASICS above all). The order scan asks here for every code that means the same pair.
 */

/**
 * The scanned codes first, then every other code of the same pair(s). Never throws: a database without the warehouse
 * tables just returns the codes as they came, so the shipping scan keeps working.
 */
export async function equivalentGtins(db: PrismaClient, codes: string[]): Promise<string[]> {
  const asked = expandGtinCandidates(codes);
  if (asked.length === 0) return codes;
  const [learned, catalogue] = await Promise.all([learnedGtins(db, asked), catalogueGtins(db, asked)]);
  if (learned.length === 0 && catalogue.length === 0) return codes;
  return Array.from(new Set([...codes, ...expandGtinCandidates([...learned, ...catalogue])]));
}

/** The other catalogue code of the same size. Refused when the code names two models or two sizes there. */
async function catalogueGtins(db: PrismaClient, asked: string[]): Promise<string[]> {
  try {
    const rows = await db.$queryRaw<{ productId: string; size: string | null; gtin: string | null; ean: string | null }[]>(Prisma.sql`
      SELECT "productId", COALESCE("sizeEu", "sizeUs") AS "size", "gtin", "ean" FROM "KickDBVariant" WHERE "gtin" IN (${Prisma.join(asked)})
      UNION
      SELECT "productId", COALESCE("sizeEu", "sizeUs"), "gtin", "ean" FROM "KickDBVariant" WHERE "ean" IN (${Prisma.join(asked)})`);
    if (new Set(rows.map((r) => `${r.productId}|${r.size ?? ""}`)).size !== 1) return [];
    return rows.flatMap((r) => [r.gtin, r.ean]).filter((v): v is string => Boolean(v));
  } catch (err) {
    console.error("[barcode] catalogue read:", (err as Error)?.message ?? err);
    return [];
  }
}

async function learnedGtins(db: PrismaClient, asked: string[]): Promise<string[]> {
  try {
    const rows = await db.$queryRaw<{ value: string }[]>(Prisma.sql`
      WITH mine AS (SELECT "itemId" FROM "WarehouseItemAlias" WHERE "namespace" = 'GTIN' AND "value" IN (${Prisma.join(asked)}))
      SELECT "value" FROM "WarehouseItemAlias" WHERE "namespace" = 'GTIN' AND "itemId" IN (SELECT "itemId" FROM mine)
      UNION
      SELECT "gtin" AS "value" FROM "WarehouseItem" WHERE "id" IN (SELECT "itemId" FROM mine) AND "gtin" IS NOT NULL`);
    return rows.map((r) => r.value);
  } catch (err) {
    console.error("[barcode] alias read:", (err as Error)?.message ?? err);
    return [];
  }
}

export class BarcodeLinkError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export type BarcodeLink = { scanned: string; orderGtin: string; name: string; sizeLabel?: string | null };

/**
 * « This barcode is that pair » : the scanned code joins the codes of the order line's pair (the pair is created in
 * the register when it was not there yet). A code that already names another pair is refused, never moved.
 */
export async function linkBarcode(db: PrismaClient, input: BarcodeLink): Promise<{ scanned: string; name: string; sizeLabel: string | null }> {
  const scanned = String(input.scanned ?? "").replace(/\D/g, "");
  const orderGtin = String(input.orderGtin ?? "").replace(/\D/g, "");
  const name = String(input.name ?? "").trim().slice(0, 200);
  if (scanned.length < 8 || scanned.length > 14) throw new BarcodeLinkError("Le code scanné n'est pas un code-barres produit (8 à 14 chiffres).");
  if (isSharedBoxCode(scanned)) throw new BarcodeLinkError("Ce code est le même sur des boîtes de modèles différents : il ne désigne pas une paire. Scanner l'autre code-barres.", 409);
  if (orderGtin.length < 8 || orderGtin.length > 14) throw new BarcodeLinkError("Cette commande n'a pas de code-barres : impossible de lier.");
  if (!name) throw new BarcodeLinkError("Nom de l'article manquant.");
  const sizeLabel = String(input.sizeLabel ?? "").trim().slice(0, 40) || null;

  return db.$transaction(async (tx) => {
    const known = await findItemsByGtin(tx, orderGtin);
    if (known.length > 1) throw new BarcodeLinkError("Le code de la commande désigne plusieurs articles : à arbitrer dans Écarts.", 409);
    const item = known[0] ?? (await createItemTx(tx, { name, sizeLabel, gtin: orderGtin })).item;
    const report = await linkGtinsTx(tx, item.id, [scanned], { requireChecksum: false });
    const taken = report.conflicts[0];
    if (taken) throw new BarcodeLinkError(`Ce code-barres est déjà celui de « ${taken.ownerItemName}${taken.ownerSizeLabel ? ` (${taken.ownerSizeLabel})` : ""} ». Rien n'a été changé.`, 409);
    if (report.skipped.length) throw new BarcodeLinkError("Ce code est un code de carton, pas celui d'une paire.");
    return { scanned, name: item.name, sizeLabel: item.sizeLabel ?? sizeLabel };
  });
}
