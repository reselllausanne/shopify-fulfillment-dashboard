/**
 * One-off (owner 2026-12-22): one barcode = one size on one page, every barcode in one written form.
 *
 * Input: a JSONL file, one line per product: {"productId": "gid://shopify/Product/…", "variants": [{"id": "gid://shopify/ProductVariant/…", "barcode": "<standard form>" | ""}]}
 *   - barcode "" = the barcode leaves a page that held it wrongly (another page keeps it);
 *   - otherwise the same barcode rewritten in its standard form (standardGtin: "0198…" → "198…").
 * Built from a bulk export of every variant; the choice of the page that keeps a barcode is in the PR description.
 *
 * Dry run by default (counts only). APPLY=1 runs it as ONE Shopify bulk mutation (no storefront or API-budget impact:
 * bulk mutations run in the background, outside the request rate limit, next to the price feed's).
 *
 *   npx tsx scripts/shopify/barcode-one-page-fix.ts /tmp/barcode-fix.jsonl          # dry run
 *   APPLY=1 npx tsx scripts/shopify/barcode-one-page-fix.ts /tmp/barcode-fix.jsonl  # write
 */
import fs from "node:fs";
import { runBulkMutation } from "@/shopify/bulk/bulkMutation";
import { standardGtin } from "@/shopify/restock/gtinNormalize";

const MUTATION = `mutation BarcodeOnePage($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id barcode }
    userErrors { field message }
  }
}`;

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("usage: barcode-one-page-fix.ts <file.jsonl>");
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { productId: string; variants: { id: string; barcode: string }[] });
  let cleared = 0;
  let rewritten = 0;
  for (const l of lines) {
    if (!/^gid:\/\/shopify\/Product\/\d+$/.test(l.productId)) throw new Error(`bad product id ${l.productId}`);
    for (const v of l.variants) {
      if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(v.id)) throw new Error(`bad variant id ${v.id}`);
      if (v.barcode === "") cleared += 1;
      else if (standardGtin(v.barcode) === v.barcode) rewritten += 1;
      else throw new Error(`not a standard barcode: ${v.barcode}`);
    }
  }
  console.log({ products: lines.length, cleared, rewritten });
  if (process.env.APPLY !== "1") return console.log("dry run: nothing written (APPLY=1 to write)");
  const run = await runBulkMutation({ mutation: MUTATION, lines, label: "barcode-one-page-fix-2026-12-22", timeoutMs: 6 * 60 * 60_000 });
  console.log({ status: run.status, errorCode: run.errorCode, ok: run.ok, failed: run.failed, minutes: Math.round(run.durationMs / 60000) });
  for (const r of run.results.filter((x) => x.errors.length).slice(0, 20)) console.log("line", r.lineNumber, lines[r.lineNumber]?.productId, r.errors.join("; ").slice(0, 200));
}

main().then(() => process.exit(0), (e) => { console.error("FAILED", e?.message ?? e); process.exit(1); });
