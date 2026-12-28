/**
 * Luxe pieces → Shopify DRAFTS (never active, never published to a channel).
 *
 *   npx tsx --env-file=.env scripts/luxe/import.ts pieces.json            dry run: prices and pages, nothing written
 *   npx tsx --env-file=.env scripts/luxe/import.ts pieces.json --apply    writes; a piece already there is updated
 *   … --apply --facts                                                     pieces already there: rewrites the facts
 *                                                                         (condition, description), not the photos
 *
 * The result file (pieces.result.json) keeps product id, preview address and photo addresses per piece.
 */
import fs from "node:fs";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { luxePrice, luxeRef, productSetInput, type Piece } from "@/luxe/product";

const WEBSITE_STOCK = "gid://shopify/Location/72553660705";
const SET = `mutation LuxeSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
  productSet(synchronous: true, input: $input, identifier: $identifier) {
    product { id handle status onlineStorePreviewUrl collections(first: 30) { nodes { handle } } }
    userErrors { field message code }
  }
}`;

const UPDATE = `mutation LuxeFacts($product: ProductUpdateInput!) {
  productUpdate(product: $product) { product { id status } userErrors { message } }
}`;

type Result = { ref: string; sku: string; productId: string; handle: string; priceChf: number; previewUrl: string; collections: string[] };

async function main() {
  const [file, ...flags] = process.argv.slice(2);
  if (!file) throw new Error("usage: import.ts pieces.json [--apply] [--limit=n]");
  const apply = flags.includes("--apply");
  const limit = Number(flags.find((f) => f.startsWith("--limit="))?.slice(8) ?? Infinity);
  const pieces = (JSON.parse(fs.readFileSync(file, "utf8")) as Piece[]).slice(0, limit);
  const fx = (await (await fetch("https://api.frankfurter.dev/v1/latest?base=EUR&symbols=CHF")).json()) as { date: string; rates: { CHF: number } };
  const rate = fx.rates.CHF;
  if (!(rate > 0.7 && rate < 1.3)) throw new Error(`taux EUR/CHF inattendu : ${rate}`);

  const out = file.replace(/\.json$/, ".result.json");
  const done: Record<string, Result> = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : {};
  const failed: string[] = [];
  const factsOnly = flags.includes("--facts");
  const queue = pieces.filter((p) => Boolean(done[p.source.sku]) === factsOnly);
  const one = async (p: Piece) => {
    const priceChf = luxePrice(p.source.costEur, rate);
    const input = productSetInput(p, { priceChf, locationId: WEBSITE_STOCK });
    if (!apply) return void console.log(`[essai] ${input.title} : ${p.source.costEur} EUR → ${priceChf} CHF, ${p.photos.length} photos, ${input.handle}`);
    if (factsOnly) {
      const product = { id: done[p.source.sku]!.productId, descriptionHtml: input.descriptionHtml, seo: input.seo, metafields: input.metafields };
      const r = await shopifyGraphQL<{ productUpdate: { userErrors: { message: string }[] } }>(UPDATE, { product });
      const errs = [...(r.errors ?? []), ...(r.data?.productUpdate?.userErrors ?? [])].map((e) => e.message);
      if (errs.length) failed.push(`${input.title} : ${errs.join("; ").slice(0, 200)}`);
      return;
    }
    const res = await shopifyGraphQL<{ productSet: { product: any; userErrors: { message: string }[] } }>(SET, { input, identifier: { handle: input.handle } });
    const errors = [...(res.errors ?? []), ...(res.data?.productSet?.userErrors ?? [])].map((e) => e.message);
    const product = res.data?.productSet?.product;
    if (errors.length || !product) return void failed.push(`${input.title} : ${errors.join("; ").slice(0, 200) || "aucune réponse"}`);
    if (product.status !== "DRAFT") throw new Error(`${product.handle} n'est pas un brouillon (${product.status})`);
    done[p.source.sku] = { ref: luxeRef(p.source.sku), sku: p.source.sku, productId: product.id, handle: product.handle, priceChf, previewUrl: product.onlineStorePreviewUrl, collections: product.collections.nodes.map((c: { handle: string }) => c.handle) };
    fs.writeFileSync(out, JSON.stringify(done, null, 1), { mode: 0o600 });
  };
  let next = 0;
  const lane = async () => {
    while (next < queue.length) await one(queue[next++]!);
  };
  await Promise.all(apply ? [lane(), lane(), lane()] : [lane()]);
  console.log(`${apply ? "écrit" : "essai"} : ${apply ? Object.keys(done).length : pieces.length} pièces, taux ${rate} du ${fx.date}, échecs ${failed.length}`);
  for (const f of failed) console.log(`  ${f}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
