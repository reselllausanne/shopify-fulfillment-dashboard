import { prisma } from "@/app/lib/prisma";
import { shopifySkuBase, sizeEquals, sizesCompatible } from "@/app/lib/shopifyAwbFallback";
import { expandGtinCandidates } from "@/lib/gtinCandidates";

/**
 * Is this order line the size of the box just scanned?
 *
 * Orders are searched by SKU, and a SKU is not always one size: some pages carry the model code alone on every size
 * (3ME10101430), and a box known by its model code only finds every `MODEL-<size>`. On 2026-12-16 five On Cloudtilt
 * boxes went to the five oldest orders of the model whatever their size (#7990 and #8005, sold in 44, left before any
 * 44 had arrived). The oldest order still ships first, but only among the orders of the scanned size.
 */
export type ScannedPair = { gtins: string[]; sizes: string[]; skus: string[] };
export type OrderLineSize = { sku: string | null; size: string | null; barcode?: string | null; productName?: string | null };

const core = (v: unknown) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
const norm = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");

function sizeIs(catalogue: string, line: OrderLineSize): boolean {
  if (sizeEquals(catalogue, line.size)) return true;
  // Some catalogue rows hold the US size (8.5): converted, never compared as it stands with a European one.
  const n = Number(String(catalogue).replace(",", "."));
  return Number.isFinite(n) && n < 20 && sizesCompatible(catalogue, line.size, null, line.productName);
}

export function lineIsScannedSize(line: OrderLineSize, pair: ScannedPair): boolean {
  const barcode = core(line.barcode);
  if (barcode && pair.gtins.some((g) => core(g) === barcode)) return true;
  const sku = norm(line.sku);
  // The SKU this barcode is known under holds the size itself (DM0032-106-42.5): same SKU, same size.
  const sized = Boolean(sku) && shopifySkuBase(line.sku) !== String(line.sku ?? "").trim();
  if (sized && pair.skus.some((s) => norm(s) === sku)) return true;
  if (!/\d|^(x*s|m|x*l)$/i.test(String(line.size ?? "").trim())) return true; // one size, or no size at all
  return pair.sizes.some((s) => sizeIs(s, line));
}

/** What we know of the scanned barcode: its written forms, its size in the catalogue and in the warehouse. */
export async function loadScannedPair(gtinCandidates: string[], skus: string[]): Promise<ScannedPair> {
  const gtins = expandGtinCandidates(gtinCandidates);
  if (!gtins.length) return { gtins, sizes: [], skus };
  const [variants, items] = await Promise.all([
    prisma.supplierVariant.findMany({ where: { gtin: { in: gtins } }, select: { sizeRaw: true }, take: 40 }),
    prisma.$queryRaw<{ size: string | null }[]>`
      SELECT COALESCE(i."sizeEu", i."sizeLabel") AS "size" FROM "WarehouseItem" i WHERE i."gtin" = ANY(${gtins}) LIMIT 20`,
  ]);
  const sizes = [...variants.map((v) => v.sizeRaw), ...items.map((i) => i.size)].map((s) => String(s ?? "").trim()).filter(Boolean);
  return { gtins, sizes: [...new Set(sizes)], skus };
}
