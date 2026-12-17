/**
 * Renames Shopify size option values shown as a bare US number ("6") to their EU size ("38"), or to "US 6" for a
 * shoe with no EU chart, and titles from a corrected chart (Puma women "37" for US 6, now "36"). One product per
 * productOptionUpdate call (two when names shift along, through temporary names). Variant ids, SKUs, URLs and
 * stock stay as they are.
 *
 *   npx tsx scripts/size-conversion-rename.ts                         dry run (reads Shopify, changes nothing)
 *   npx tsx scripts/size-conversion-rename.ts --in-stock-only --limit 50
 *   npx tsx scripts/size-conversion-rename.ts --apply [--in-stock-only] [--limit N] [--log /tmp/rename.csv]
 *
 * Run --apply only once the pipeline EU fix is deployed (main.py matches old bare titles; otherwise the next
 * update would create the EU size a second time). Paced at most one mutation a second and keeps a large reserve
 * of API points so the price sync always goes first. Idempotent: an EU value is never renamed again.
 */
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { crossEuByGtin, planOptionRenames, planSize } from "@/lib/sizeConversion/plan";

const RESERVE_POINTS = 1200;
const MIN_GAP_MS = 1000;

type Row = {
  shopifyProductId: string;
  brand: string | null;
  gender: string | null;
  productType: string | null;
  sizeUs: string | null;
  sizeEu: string | null;
  gtin: string | null;
};

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gid = (id: string) => (id.startsWith("gid://") ? id : `gid://shopify/Product/${id}`);
const csv = (v: unknown) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const PRODUCT_QUERY = `query SizeOptions($id: ID!) {
  product(id: $id) { id title options { id name optionValues { id name } } }
}`;

const RENAME_MUTATION = `mutation RenameSizes($productId: ID!, $option: OptionUpdateInput!, $values: [OptionValueUpdateInput!]) {
  productOptionUpdate(productId: $productId, option: $option, optionValuesToUpdate: $values, variantStrategy: LEAVE_AS_IS) {
    userErrors { field message code }
  }
}`;

async function plannedProducts(inStockOnly: boolean, limit: number): Promise<Map<string, Map<string, string | null>>> {
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT s."shopifyProductId", p.brand, p.gender, p."rawJson"->>'product_type' AS "productType", v."sizeUs", v."sizeEu", v.gtin
    FROM "public"."ShopifySyncState" s
    JOIN "public"."KickDBProduct" p ON p."kickdbProductId" = s."kickdbProductId"
    JOIN "public"."KickDBVariant" v ON v."productId" = p.id
    WHERE s."shopifyProductId" IS NOT NULL AND v."sizeUs" IS NOT NULL
      AND (v."sizeEu" IS NULL OR v."sizeEu" ~ '^[0-9]{1,2}(\\.[0-9])?$')
      ${inStockOnly ? Prisma.sql`AND EXISTS (SELECT 1 FROM "public"."ChannelListingState" c
            WHERE c.channel::text = 'SHOPIFY' AND c.status = 'ACTIVE' AND c."providerKey" = 'STX_' || v.gtin)` : Prisma.empty}`;
  const bare = rows.filter((r) => {
    const p = planSize({ ...r, otherSupplierEu: null });
    return p.bare || p.fix;
  });
  const gtins = [...new Set(bare.map((r) => r.gtin).filter((g): g is string => Boolean(g)))];
  const cross = new Map<string, string>();
  for (let i = 0; i < gtins.length; i += 5000) {
    const part = gtins.slice(i, i + 5000);
    const m = crossEuByGtin(
      await prisma.$queryRaw<{ gtin: string; eu: string | null }[]>`
        SELECT gtin, "sizeNormalized" AS eu FROM "public"."SupplierVariant"
        WHERE gtin IN (${Prisma.join(part)})
          AND ("supplierVariantId" LIKE 'ner:%' OR "supplierVariantId" LIKE 'bwz!_%' ESCAPE '!')`
    );
    for (const [k, v] of m) cross.set(k, v);
  }
  const out = new Map<string, Map<string, string | null>>();
  for (const r of bare) {
    const plan = planSize({ ...r, otherSupplierEu: r.gtin ? cross.get(r.gtin.replace(/^0+/, "")) ?? null : null });
    if (!plan.currentTitle) continue;
    const m = out.get(r.shopifyProductId) ?? new Map<string, string | null>();
    // Two GTINs on one bare title with different EU sizes: ambiguous, leave it.
    if (m.has(plan.currentTitle) && m.get(plan.currentTitle) !== plan.proposed) m.set(plan.currentTitle, null);
    else m.set(plan.currentTitle, plan.proposed);
    out.set(r.shopifyProductId, m);
  }
  return new Map([...out.entries()].slice(0, limit));
}

async function main() {
  const apply = process.argv.includes("--apply");
  const inStockOnly = process.argv.includes("--in-stock-only");
  const limit = Number(arg("--limit") ?? Number.MAX_SAFE_INTEGER);
  const logPath = arg("--log") ?? `size-rename-${apply ? "apply" : "dry"}.csv`;
  if (!existsSync(logPath)) writeFileSync(logPath, "at,shopifyProductId,title,from,to,result\n");

  const products = await plannedProducts(inStockOnly, limit);
  console.log(`${products.size} produit(s) à traiter (${apply ? "APPLY" : "essai à blanc"}${inStockOnly ? ", en stock seulement" : ""}).`);
  const stats = { renamed: 0, products: 0, skipped: 0, errors: 0, unchanged: 0 };
  let last = 0;

  for (const [productId, proposed] of products) {
    const read = await shopifyGraphQL<{ product: { id: string; title: string; options: { id: string; name: string; optionValues: { id: string; name: string }[] }[] } | null }>(
      PRODUCT_QUERY,
      { id: gid(productId) },
      { reservePoints: RESERVE_POINTS }
    );
    const product = read.data?.product;
    if (!product) {
      appendFileSync(logPath, [new Date().toISOString(), productId, "", "", "", "produit introuvable"].map(csv).join(",") + "\n");
      stats.errors += 1;
      continue;
    }
    const option = product.options.find((o) => /^(taille|size|gr[öo]sse)$/i.test(o.name.trim())) ?? product.options[0];
    if (!option) continue;
    const { renames, skipped, twoStep } = planOptionRenames(option.optionValues, proposed);
    for (const s of skipped) {
      stats.skipped += 1;
      appendFileSync(logPath, [new Date().toISOString(), productId, product.title, s.from, s.to ?? "", `ignoré: ${s.why}`].map(csv).join(",") + "\n");
    }
    if (!renames.length) {
      stats.unchanged += 1;
      continue;
    }
    let result = "essai à blanc";
    if (apply) {
      // Names that shift along ("37" -> "36" while "36" -> "35.5") go through temporary names first.
      const steps = twoStep
        ? [renames.map((r) => ({ id: r.id, name: `${r.to} (maj)` })), renames.map((r) => ({ id: r.id, name: r.to }))]
        : [renames.map((r) => ({ id: r.id, name: r.to }))];
      const errs: string[] = [];
      for (const values of steps) {
        const wait = last + MIN_GAP_MS - Date.now();
        if (wait > 0) await sleep(wait);
        last = Date.now();
        const res = await shopifyGraphQL<{ productOptionUpdate: { userErrors: { message: string }[] } }>(
          RENAME_MUTATION,
          { productId: product.id, option: { id: option.id }, values },
          { reservePoints: RESERVE_POINTS }
        );
        errs.push(...(res.errors ?? []).map((e) => e.message), ...(res.data?.productOptionUpdate?.userErrors ?? []).map((e) => e.message));
        if (errs.length) break;
      }
      result = errs.length ? `erreur: ${errs.join(" | ")}` : "renommé";
      if (errs.length) stats.errors += 1;
      else stats.renamed += renames.length;
    }
    stats.products += 1;
    for (const r of renames) {
      appendFileSync(logPath, [new Date().toISOString(), productId, product.title, r.from, r.to, result].map(csv).join(",") + "\n");
    }
  }
  console.log(JSON.stringify(stats));
  console.log(`Journal : ${logPath}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
