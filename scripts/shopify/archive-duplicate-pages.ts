/**
 * One-off (owner 2026-12-22): the same product must never have two pages. Archives the extra page and redirects its
 * address to the page kept (links and Google keep working).
 *
 * Input: JSON array [{ "archive": "gid://shopify/Product/…", "handle": "<old handle>", "keepHandle": "<kept handle>" }].
 * Dry run by default; APPLY=1 writes (one redirect + one status change per page).
 *
 *   APPLY=1 npx tsx scripts/shopify/archive-duplicate-pages.ts /tmp/archive.json
 */
import fs from "node:fs";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

const REDIRECT = `mutation($r: UrlRedirectInput!) { urlRedirectCreate(urlRedirect: $r) { urlRedirect { id } userErrors { message } } }`;
const ARCHIVE = `mutation($p: ProductUpdateInput!) { productUpdate(product: $p) { product { id status } userErrors { message } } }`;

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("usage: archive-duplicate-pages.ts <file.json>");
  const rows = JSON.parse(fs.readFileSync(file, "utf8")) as { archive: string; handle: string; keepHandle: string }[];
  for (const r of rows) {
    if (!/^gid:\/\/shopify\/Product\/\d+$/.test(r.archive) || !r.handle || !r.keepHandle || r.handle === r.keepHandle) throw new Error(`bad row ${JSON.stringify(r)}`);
  }
  console.log({ pages: rows.length });
  if (process.env.APPLY !== "1") return console.log("dry run: nothing written (APPLY=1 to write)");
  let ok = 0;
  const failed: string[] = [];
  for (const r of rows) {
    const a: any = await shopifyGraphQL(ARCHIVE, { p: { id: r.archive, status: "ARCHIVED" } });
    const aErr = [...(a.errors ?? []), ...(a.data?.productUpdate?.userErrors ?? [])].map((e: any) => e.message);
    if (aErr.length) { failed.push(`${r.handle}: ${aErr.join("; ")}`); continue; }
    const red: any = await shopifyGraphQL(REDIRECT, { r: { path: `/products/${r.handle}`, target: `/products/${r.keepHandle}` } });
    const rErr = [...(red.errors ?? []), ...(red.data?.urlRedirectCreate?.userErrors ?? [])].map((e: any) => e.message).filter((m: string) => !/already/i.test(m));
    if (rErr.length) failed.push(`${r.handle} (archivée, redirection refusée): ${rErr.join("; ")}`);
    else ok += 1;
  }
  console.log({ ok, failed: failed.length });
  for (const f of failed.slice(0, 30)) console.log(" ", f);
}

main().then(() => process.exit(0), (e) => { console.error("FAILED", e?.message ?? e); process.exit(1); });
