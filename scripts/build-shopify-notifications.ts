/**
 * Writes the Shopify notification templates into shopify/notifications/dist, one file per mail and
 * language, ready to paste into Shopify (Settings → Notifications). Run: npm run mails:shopify
 * `--check` writes nothing and fails when a file on disk differs from the source.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { shopifyDistFiles } from "@/shopify/notifications/dist-files";

const dir = path.join(process.cwd(), "shopify", "notifications", "dist");
const check = process.argv.includes("--check");
let stale = 0;
if (!check) mkdirSync(dir, { recursive: true });
for (const file of shopifyDistFiles()) {
  const target = path.join(dir, file.name);
  if (check) {
    let current = "";
    try {
      current = readFileSync(target, "utf8");
    } catch {
      current = "";
    }
    if (current !== file.content) {
      stale += 1;
      console.error(`À régénérer : ${file.name}`);
    }
  } else {
    writeFileSync(target, file.content, "utf8");
    console.log(`écrit ${file.name}`);
  }
}
if (stale) process.exit(1);
