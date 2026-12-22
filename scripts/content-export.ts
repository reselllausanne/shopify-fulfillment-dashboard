/**
 * Exports every active product with the fields the page generator needs, through one
 * Shopify bulk query, and writes the products not yet written by the generator to --out
 * (in-stock first). Read only.
 *
 *   npx tsx scripts/content-export.ts --out products.json [--exclude group-a-input.json]
 */
import fs from "node:fs";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v && !v.startsWith("--")) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
}

const mf = (alias: string, key: string) => `${alias}: metafield(namespace: "custom", key: "${key}") { value }`;
const QUERY = `{
  products(query: "status:active") {
    edges { node {
      id handle title vendor productType totalInventory
      category { fullName }
      mediaCount { count }
      featuredMedia { preview { image { url } } }
      ${mf("colorway", "colorway")} ${mf("style", "style_code")} ${mf("release", "release_date")}
      ${mf("model", "model")} ${mf("country", "country_of_manufacture")} ${mf("cv", "content_version")}
    } }
  }
}`;

type BulkOp = { id: string; status: string; url: string | null; objectCount: string; errorCode: string | null };

async function main() {
  const out = arg("out");
  const excludeFile = arg("exclude", "");
  const started = await shopifyGraphQL<{ bulkOperationRunQuery: { bulkOperation: BulkOp | null; userErrors: { message: string }[] } }>(
    `mutation($q: String!) { bulkOperationRunQuery(query: $q) { bulkOperation { id status url objectCount errorCode } userErrors { message } } }`,
    { q: QUERY }
  );
  const errors = started.data?.bulkOperationRunQuery?.userErrors ?? [];
  const op = started.data?.bulkOperationRunQuery?.bulkOperation;
  if (errors.length || !op) throw new Error(`bulk export refused: ${errors.map((e) => e.message).join("; ")}`);
  console.log(`bulk export ${op.id} started`);

  let done: BulkOp | null = null;
  for (;;) {
    await new Promise((r) => setTimeout(r, 15_000));
    const res = await shopifyGraphQL<{ node: BulkOp | null }>(
      `query($id: ID!) { node(id: $id) { ... on BulkOperation { id status url objectCount errorCode } } }`,
      { id: op.id }
    );
    const cur = res.data?.node;
    if (!cur) continue;
    if (cur.status === "COMPLETED") {
      done = cur;
      break;
    }
    if (["FAILED", "CANCELED", "EXPIRED"].includes(cur.status)) throw new Error(`bulk export ${cur.status} (${cur.errorCode})`);
    console.log(`  ${cur.status} ${cur.objectCount} products`);
  }
  if (!done.url) throw new Error("bulk export finished without a file");

  const text = await (await fetch(done.url)).text();
  const exclude = new Set<string>(excludeFile ? (JSON.parse(fs.readFileSync(excludeFile, "utf8")) as Array<{ id: string }>).map((p) => p.id) : []);
  const all = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const todo = all.filter((p) => !p.cv?.value && !exclude.has(p.id));
  todo.sort((a, b) => Number((b.totalInventory ?? 0) > 0) - Number((a.totalInventory ?? 0) > 0));
  fs.writeFileSync(out, JSON.stringify(todo));
  console.log(
    JSON.stringify({ active: all.length, alreadyWritten: all.filter((p) => p.cv?.value).length, excluded: exclude.size, toWrite: todo.length, inStock: todo.filter((p) => (p.totalInventory ?? 0) > 0).length })
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
