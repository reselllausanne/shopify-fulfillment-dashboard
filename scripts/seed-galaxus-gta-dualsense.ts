/**
 * Import both GTA DualSense colors and enroll the express shelf:
 * 189 CHF incl VAT, qty 2. Feed publishes express until that qty sells,
 * then normal delivery at the StockX standard price.
 *
 *   npx tsx scripts/seed-galaxus-gta-dualsense.ts
 *   npx tsx scripts/seed-galaxus-gta-dualsense.ts --apply
 */
import "dotenv/config";
import { prisma } from "../app/lib/prisma";
import { validateGtin } from "../app/lib/normalize";
import { extractVariantGtin, fetchStockxProductByIdOrSlugRaw } from "../galaxus/kickdb/client";
import { selectStxStandardOffer } from "../galaxus/stx/offerSelection";
import { importStxProductByInput } from "../galaxus/stx/importProduct";
import {
  EXPRESS_SHELF_LOCKS,
  expressShelfProviderKeys,
  expressShelfPurchaseExVat,
  findExpressShelfLock,
  mergeExpressShelfNote,
} from "../galaxus/stx/expressShelfLock";

async function standardAsksForSlug(slug: string): Promise<{ gtin: string | null; asks: number; title: string | null }> {
  const { product } = await fetchStockxProductByIdOrSlugRaw(slug);
  const title =
    (typeof product?.title === "string" && product.title) ||
    (typeof (product as { name?: string }).name === "string" && (product as { name?: string }).name) ||
    null;
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  for (const variant of variants) {
    const raw = extractVariantGtin(variant);
    if (!raw || !validateGtin(raw) || !findExpressShelfLock({ gtin: raw })) continue;
    const offer = selectStxStandardOffer(variant?.prices);
    return {
      gtin: raw,
      asks: offer && offer.asks > 0 ? Math.floor(offer.asks) : 0,
      title,
    };
  }
  return { gtin: null, asks: 0, title };
}

async function main() {
  const apply = process.argv.includes("--apply");
  for (const sku of EXPRESS_SHELF_LOCKS) {
    const live = await standardAsksForSlug(sku.slug);
    const exVat = expressShelfPurchaseExVat(sku.shelfInclVatChf);
    console.log(
      JSON.stringify({
        slug: sku.slug,
        title: live.title,
        gtin: live.gtin,
        standardAsks: live.asks,
        shelfIncl: sku.shelfInclVatChf,
        purchaseExVat: exVat,
        qty: sku.qty,
        apply,
      })
    );
    if (!apply) continue;
    const imported = await importStxProductByInput(sku.slug);
    console.log(
      JSON.stringify({
        slug: sku.slug,
        ok: imported.ok,
        imported: imported.importedVariantsCount,
        errors: imported.errors,
        warnings: imported.warnings.slice(0, 6),
      })
    );
    const row = await prisma.supplierVariant.findFirst({
      where: {
        OR: [{ providerKey: { in: expressShelfProviderKeys(sku) } }, { gtin: { in: sku.gtins } }],
      },
      select: {
        supplierVariantId: true,
        providerKey: true,
        gtin: true,
        manualNote: true,
        price: true,
        stock: true,
        deliveryType: true,
      },
    });
    if (!row) {
      console.error("row missing after import", sku.slug);
      continue;
    }
    const data = {
      manualStock: sku.qty,
      manualPrice: exVat,
      manualLock: false,
      manualNote: mergeExpressShelfNote(row.manualNote, live.asks),
      manualUpdatedAt: new Date(),
    };
    await prisma.supplierVariant.update({
      where: { supplierVariantId: row.supplierVariantId },
      data,
    });
    console.log("enrolled", row.providerKey, row.gtin, row.deliveryType, "buy", String(row.price), "asks", row.stock);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
