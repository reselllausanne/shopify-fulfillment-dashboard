/**
 * Read-only list of Shopify sizes shown as a bare US number ("6" for a Dr. Martens US M 6), what each becomes
 * in EU and where that EU size comes from (other supplier with the same GTIN / brand chart / none).
 *
 *   npx tsx scripts/size-conversion-dry-run.ts [--out /tmp/size-dry-run.csv] [--write-snapshot]
 *
 * Writes nothing to the shop or the database. --write-snapshot refreshes portable_product_upsert/size_brand_counts.json
 * (live products with bare sizes per brand), read by the guard test in test_size_resolution.py.
 * The last block, « Tailles sans équivalent EU », lists the shoe sizes shown as "US 9" for lack of a chart, by brand.
 */
import { writeFileSync } from "node:fs";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { crossEuByGtin, planSize } from "@/lib/sizeConversion/plan";

const BATCH = 2000;

type VariantRow = {
  syncId: string;
  shopifyProductId: string;
  shopifyHandle: string | null;
  productType: string | null;
  brand: string | null;
  gender: string | null;
  name: string | null;
  sizeUs: string | null;
  sizeEu: string | null;
  gtin: string | null;
};

const csvCell = (v: unknown) => {
  const s = String(v ?? "");
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx > 0 ? process.argv[outIdx + 1] : "size-dry-run.csv";
  const writeSnapshot = process.argv.includes("--write-snapshot");

  const lines: string[] = ["shopifyProductId,handle,brand,gender,product,gtin,currentTitle,proposedEu,source,inStock"];
  const byBrand = new Map<string, { products: Set<string>; variants: number; inStockVariants: number; bySource: Record<string, number>; example: string }>();
  const bareProducts = new Map<string, Set<string>>();
  const totals = { variants: 0, products: new Set<string>(), inStockVariants: 0, inStockProducts: new Set<string>(), bySource: {} as Record<string, number> };

  let cursor = "";
  let batches = 0;
  for (;;) {
    const ids = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "public"."ShopifySyncState"
      WHERE "shopifyProductId" IS NOT NULL AND id > ${cursor}
      ORDER BY id LIMIT ${BATCH}`;
    if (!ids.length) break;
    cursor = ids[ids.length - 1].id;
    batches += 1;
    if (batches % 5 === 0) console.error(`… ${batches * BATCH} produits lus, ${totals.variants} tailles nues`);
    const rows = await prisma.$queryRaw<VariantRow[]>`
      SELECT s.id AS "syncId", s."shopifyProductId", s."shopifyHandle", p.brand, p.gender, p.name,
             p."rawJson"->>'product_type' AS "productType",
             v."sizeUs", v."sizeEu", v.gtin
      FROM "public"."ShopifySyncState" s
      JOIN "public"."KickDBProduct" p ON p."kickdbProductId" = s."kickdbProductId"
      JOIN "public"."KickDBVariant" v ON v."productId" = p.id
      WHERE s.id IN (${Prisma.join(ids.map((r) => r.id))})
        AND v."sizeUs" IS NOT NULL
        AND (v."sizeEu" IS NULL OR v."sizeEu" ~ '^[0-9]{1,2}(\\.[0-9])?$')`;
    // Only rows whose title may be a bare number need the cross-supplier lookup.
    const candidates = rows.filter((r) => {
      const p = planSize({ ...r, otherSupplierEu: null });
      return p.bare || p.fix;
    });
    if (!candidates.length) continue;
    const gtins = [...new Set(candidates.map((r) => r.gtin).filter((g): g is string => Boolean(g)))];
    const cross = gtins.length
      ? crossEuByGtin(
          await prisma.$queryRaw<{ gtin: string; eu: string | null }[]>`
            SELECT gtin, "sizeNormalized" AS eu FROM "public"."SupplierVariant"
            WHERE gtin IN (${Prisma.join(gtins)})
              AND ("supplierVariantId" LIKE 'ner:%' OR "supplierVariantId" LIKE 'bwz!_%' ESCAPE '!')`
        )
      : new Map<string, string>();
    const active = gtins.length
      ? new Set(
          (
            await prisma.$queryRaw<{ providerKey: string }[]>`
              SELECT "providerKey" FROM "public"."ChannelListingState"
              WHERE channel::text = 'SHOPIFY' AND status = 'ACTIVE'
                AND "providerKey" IN (${Prisma.join(gtins.map((g) => `STX_${g}`))})`
          ).map((r) => r.providerKey.slice(4))
        )
      : new Set<string>();

    for (const r of candidates) {
      const planned = planSize({ ...r, otherSupplierEu: r.gtin ? cross.get(r.gtin.replace(/^0+/, "")) ?? null : null });
      // "chart_fix": a title from an old chart value corrected since (Puma women "37" for US 6, now "36").
      const plan = { ...planned, source: planned.fix ? ("chart_fix" as const) : planned.source };
      const inStock = Boolean(r.gtin && active.has(r.gtin));
      const brand = r.brand ?? "(sans marque)";
      lines.push([r.shopifyProductId, r.shopifyHandle, brand, r.gender, r.name, r.gtin, plan.currentTitle, plan.proposed ?? "", plan.source, inStock ? "1" : "0"].map(csvCell).join(","));
      totals.variants += 1;
      totals.products.add(r.shopifyProductId);
      totals.bySource[plan.source] = (totals.bySource[plan.source] ?? 0) + 1;
      if (inStock) {
        totals.inStockVariants += 1;
        totals.inStockProducts.add(r.shopifyProductId);
      }
      const b = byBrand.get(brand) ?? { products: new Set<string>(), variants: 0, inStockVariants: 0, bySource: {}, example: "" };
      b.products.add(r.shopifyProductId);
      b.variants += 1;
      if (inStock) b.inStockVariants += 1;
      b.bySource[plan.source] = (b.bySource[plan.source] ?? 0) + 1;
      if (plan.source === "none" && !b.example) b.example = `${r.name ?? ""} US ${plan.currentTitle}`;
      byBrand.set(brand, b);
      // Guard snapshot = shoe sizes still without EU (shown "US 9"); bare numbers on apparel (waist 32) are not shoe sizes.
      if (plan.source === "none" && (r.productType ?? "sneakers").toLowerCase() === "sneakers") {
        const bp = bareProducts.get(brand) ?? new Set<string>();
        bp.add(r.shopifyProductId);
        bareProducts.set(brand, bp);
      }
    }
  }

  writeFileSync(outPath, lines.join("\n") + "\n");
  console.log(`Tailles nues : ${totals.variants} tailles sur ${totals.products.size} produits ; en stock : ${totals.inStockVariants} tailles sur ${totals.inStockProducts.size} produits.`);
  console.log(`Par source : ${JSON.stringify(totals.bySource)}`);
  console.log("\nPar marque (produits / tailles / en stock / sources) :");
  const sorted = [...byBrand.entries()].sort((a, b) => b[1].products.size - a[1].products.size);
  for (const [brand, b] of sorted.slice(0, 40)) {
    console.log(`  ${brand}: ${b.products.size} / ${b.variants} / ${b.inStockVariants} / ${JSON.stringify(b.bySource)}`);
  }
  console.log("\nTailles sans équivalent EU (affichées « US 9 », tableau à ajouter) :");
  for (const [brand, b] of sorted.filter(([, b]) => (b.bySource.none ?? 0) > 0).slice(0, 40)) {
    console.log(`  ${brand}: ${b.bySource.none} tailles, ex. ${b.example}`);
  }
  console.log(`\nCSV : ${outPath}`);

  if (writeSnapshot) {
    const snapshot = {
      _doc: "Live Shopify footwear products (KicksDB product_type sneakers) with sizes that still have no EU (shown \"US 9\"), per brand (scripts/size-conversion-dry-run.ts --write-snapshot). Read by the guard test.",
      generatedAt: new Date().toISOString(),
      bareProductsByBrand: Object.fromEntries(
        [...bareProducts.entries()].sort((a, b) => b[1].size - a[1].size).map(([k, v]) => [k, v.size])
      ),
    };
    writeFileSync("portable_product_upsert/size_brand_counts.json", JSON.stringify(snapshot, null, 1) + "\n");
    console.log("Snapshot : portable_product_upsert/size_brand_counts.json");
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
