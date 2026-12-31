#!/usr/bin/env npx tsx
/**
 * Put every Shopify product in the category StockX gives it (same job the ops
 * worker runs each night, see shopify/classify/categorySync.ts).
 *
 *   npx tsx scripts/shopify-category-sync.ts                 # plan only, writes nothing
 *   npx tsx scripts/shopify-category-sync.ts --apply         # write (max 4000, reserve 1000 pts)
 *   npx tsx scripts/shopify-category-sync.ts --apply --max=20000 --concurrency=4 --out=/tmp/plan.json
 *   npx tsx scripts/shopify-category-sync.ts --apply --max-audience=200000 --concurrency=4   # audience backlog
 */
import "dotenv/config";
import fs from "node:fs";
import { runShopifyCategorySync } from "@/shopify/classify/categorySync";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

async function main() {
  const apply = process.argv.includes("--apply");
  const maxWrites = Number(arg("max") ?? 4000);
  const reservePoints = Number(arg("reserve") ?? 1000);
  const concurrency = Number(arg("concurrency") ?? 1);
  const maxAudienceWrites = Number(arg("max-audience") ?? 25000);
  const out = arg("out");
  // The plan (with each product's previous category and type) is saved before any write.
  const { summary } = await runShopifyCategorySync({
    apply,
    maxWrites,
    reservePoints,
    maxAudienceWrites,
    concurrency,
    onPlan: (changes) => {
      if (out) fs.writeFileSync(out, JSON.stringify(changes, null, 1));
    },
  });
  console.log(JSON.stringify(summary, null, 2));
  if (!apply) console.log("plan only (add --apply to write)");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
