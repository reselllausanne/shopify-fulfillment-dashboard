#!/usr/bin/env npx tsx
/**
 * Gives each StockX product its own page where two of them share one (men's and women's version).
 *
 *   npx tsx scripts/shopify/split-shared-pages.ts --list=<file.json>                  # plan only, writes nothing
 *   npx tsx scripts/shopify/split-shared-pages.ts --list=<file.json> --apply          # up to 900 new sizes a day
 *   … --page=<shopify product id>   one page      --max-pages=5      --concurrency=2
 *
 * List: [{ page, keep, move, slug }]: the page, the ShopifySyncState id of the product that keeps it, the one of
 * the product that leaves, and the StockX slug of the latter. Pages approved by the owner on 2026-12-29.
 *
 * Per page: the new page is created first; the shared page is only touched once it exists. Then the sizes of the
 * other product leave the shared page, barcodes go back to their product, and the database follows. Every page is
 * saved before (--dir, default .data/split-shared-pages). A page already split is skipped, so the script can run
 * every day until Shopify's daily limit of new sizes (1,000 on our plan) lets it finish.
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { prisma } from "@/app/lib/prisma";
import { cleanGtin } from "@/shopify/restock/gtinNormalize";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { ONLINE_LOCATION } from "@/shopify/inventory/locationConfig";
import { planSplit, sizeKey, type PageSize, type ProductSize, type SplitPlan } from "@/shopify/stx/splitSharedPage";

type Entry = { page: string; keep: string; move: string; slug: string };
type DbSize = {
  sid: string;
  size: string | null;
  gtin: string | null;
  ean: string | null;
  stock: number | null;
  cls: string | null;
  price: number | null;
};

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const APPLY = process.argv.includes("--apply");
const DIR = arg("dir") ?? ".data/split-shared-pages";
/** Room left for the pages made by a warehouse scan. */
const MAX_NEW_SIZES_PER_DAY = Number(arg("max-new-sizes") ?? 900);
const barcodeKey = (value: string | null | undefined) => cleanGtin(String(value ?? "")).replace(/^0+/, "");

const PAGE_QUERY = `query($id: ID!) {
  product(id: $id) {
    id title handle status
    variants(first: 80) { pageInfo { hasNextPage } nodes {
      id title sku barcode price
      priceLocked: metafield(namespace: "custom", key: "price_locked") { value }
      inventoryItem { id inventoryLevels(first: 5) { nodes { location { id name } quantities(names: ["available"]) { quantity } } } }
    } }
  }
}`;

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await shopifyGraphQL<T>(query, variables);
  if (res.errors?.length || !res.data) throw new Error(JSON.stringify(res.errors ?? "no data").slice(0, 400));
  return res.data;
}

async function write(root: string, query: string, variables: Record<string, unknown>): Promise<void> {
  const data = await gql<Record<string, { userErrors: Array<{ message: string }> }>>(query, variables);
  const errors = data[root]?.userErrors ?? [];
  if (errors.length) throw new Error(`${root}: ${errors.map((e) => e.message).join("; ").slice(0, 300)}`);
}

async function readPage(id: string) {
  return (await gql<{ product: any }>(PAGE_QUERY, { id })).product;
}

function toPageSizes(page: any): PageSize[] {
  return page.variants.nodes.map((v: any) => {
    const levels = v.inventoryItem.inventoryLevels.nodes.map((l: any) => ({
      online: l.location.id === ONLINE_LOCATION.id,
      quantity: Number(l.quantities[0]?.quantity ?? 0),
    }));
    return {
      id: v.id,
      title: v.title,
      barcode: barcodeKey(v.barcode),
      ours: levels.some((l: any) => !l.online && l.quantity > 0) || v.priceLocked?.value === "true",
      online: levels.find((l: any) => l.online)?.quantity ?? 0,
    };
  });
}

function toProductSizes(rows: DbSize[]): ProductSize[] {
  return rows.map((r) => ({
    size: String(r.size ?? ""),
    barcode: barcodeKey(r.gtin),
    inStock: Number(r.stock ?? 0) > 0,
    price: r.price,
  }));
}

/** Sizes of open orders: their page is left alone until the parcel is gone. */
async function sizesInOpenOrders(): Promise<Set<string>> {
  const ids = new Set<string>();
  let after: string | null = null;
  do {
    const data: any = await gql(
      `query($after: String) { orders(first: 100, after: $after, query: "status:open -fulfillment_status:fulfilled") {
        pageInfo { hasNextPage endCursor } nodes { lineItems(first: 20) { nodes { variant { id } } } } } }`,
      { after }
    );
    for (const order of data.orders.nodes) for (const line of order.lineItems.nodes) if (line.variant) ids.add(line.variant.id);
    after = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
  } while (after);
  return ids;
}

async function createdToday(): Promise<number> {
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const data = await gql<{ productVariantsCount: { count: number } }>(
    `query($q: String!) { productVariantsCount(query: $q, limit: null) { count } }`,
    { q: `created_at:>='${since}'` }
  );
  return data.productVariantsCount.count;
}

function run(command: string, args: string[], cwd: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", (err) => resolve({ code: 1, out: String(err) }));
  });
}

async function createOwnPage(slug: string, logFile: string) {
  const { out } = await run("python3", ["-W", "ignore", "create_own_page.py", slug], path.resolve("portable_product_upsert"));
  fs.writeFileSync(logFile, out);
  const last = out.trim().split("\n").reverse().find((line) => line.startsWith('{"ok"'));
  return (last ? JSON.parse(last) : { ok: false, reason: "no_answer" }) as
    | { ok: true; productId: string; created: number }
    | { ok: false; reason: string };
}

const SET_VARIANTS = `mutation($id: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $id, variants: $variants) { userErrors { field message } } }`;

async function split(entry: Entry, busy: ReadonlySet<string>): Promise<{ status: string; created?: number; detail?: string }> {
  const pageId = `gid://shopify/Product/${entry.page}`;
  const links = await prisma.$queryRawUnsafe<Array<{ id: string; page: string | null }>>(
    `SELECT id, "shopifyProductId" AS page FROM "ShopifySyncState" WHERE id = ANY($1::text[])`,
    [entry.keep, entry.move]
  );
  const pageOf = new Map(links.map((l) => [l.id, String(l.page ?? "").split("/").pop()]));
  if (pageOf.get(entry.move) !== entry.page) return { status: "already split" };
  if (pageOf.get(entry.keep) !== entry.page) return { status: "skipped", detail: "the kept product left the page" };

  const page = await readPage(pageId);
  if (!page || page.status !== "ACTIVE") return { status: "skipped", detail: "page not online" };
  if (page.variants.pageInfo.hasNextPage) return { status: "skipped", detail: "more than 80 sizes" };
  const rows = await prisma.$queryRawUnsafe<DbSize[]>(
    `SELECT s.id AS sid, v."sizeEu" AS size, v.gtin, v.ean, sv.stock, c.id AS cls, c."lastPushedPrice"::float AS price
       FROM "ShopifySyncState" s
       JOIN "KickDBProduct" k ON k."kickdbProductId" = s."kickdbProductId"
       JOIN "KickDBVariant" v ON v."productId" = k.id
       LEFT JOIN "SupplierVariant" sv ON sv."supplierVariantId" = 'stx_' || v."kickdbVariantId"
       LEFT JOIN "ChannelListingState" c ON c.channel::text = 'SHOPIFY' AND c."providerKey" = sv."providerKey"
      WHERE s.id = ANY($1::text[])`,
    [entry.keep, entry.move]
  );
  const kept = rows.filter((r) => r.sid === entry.keep);
  const moved = rows.filter((r) => r.sid === entry.move);
  const plan = planSplit(toPageSizes(page), toProductSizes(kept), toProductSizes(moved));
  if ("refused" in plan) return { status: "skipped", detail: plan.refused };
  const touched = [...plan.move, ...plan.rebarcode.map((r) => r.size)];
  if (touched.some((s) => busy.has(s.id))) return { status: "skipped", detail: "a size is in an open order" };
  const summary = `stay ${plan.staying}, leave ${plan.move.length}, barcode ${plan.rebarcode.length}, sold out ${plan.soldOut.length}`;
  if (!APPLY) return { status: "planned", created: moved.filter((r) => Number(r.stock ?? 0) > 0).length, detail: summary };

  // Left behind by a run cut off while making the page: a second attempt would make a second page.
  const started = path.join(DIR, `${entry.page}-started`);
  if (fs.existsSync(started)) return { status: "interrupted", detail: `a person must look, then delete ${started}` };

  const cls = await prisma.$queryRawUnsafe(
    `SELECT * FROM "ChannelListingState" WHERE id = ANY($1::text[])`,
    rows.map((r) => r.cls).filter(Boolean)
  );
  fs.writeFileSync(path.join(DIR, `${entry.page}-before.json`), JSON.stringify({ entry, page, links, cls }, null, 1));

  fs.writeFileSync(started, new Date().toISOString());
  const made = await createOwnPage(entry.slug, path.join(DIR, `${entry.page}-create.log`));
  if (!made.ok && made.reason !== "no_answer") fs.rmSync(started);
  if (!made.ok) return { status: made.reason === "limit" ? "limit" : "not created", detail: made.reason };
  fs.writeFileSync(path.join(DIR, `${entry.page}-new.txt`), made.productId);
  try {
    await finish(pageId, page, made.productId, entry, plan, kept, moved);
  } catch (err) {
    // The new page exists but the rest did not go through: stop here, a person must look.
    throw new Error(`HALF DONE ${entry.page} -> ${made.productId}: ${err instanceof Error ? err.message : err}`);
  }
  fs.rmSync(started);
  return { status: "split", created: made.created, detail: `${summary} -> ${made.productId}` };
}

async function finish(
  pageId: string,
  page: any,
  newId: string,
  entry: Entry,
  plan: SplitPlan,
  kept: DbSize[],
  moved: DbSize[]
): Promise<void> {
  if (plan.move.length) {
    await write(
      "productVariantsBulkDelete",
      `mutation($id: ID!, $ids: [ID!]!) { productVariantsBulkDelete(productId: $id, variantsIds: $ids) { userErrors { field message } } }`,
      { id: pageId, ids: plan.move.map((s) => s.id) }
    );
  }
  if (plan.rebarcode.length) {
    await write("productVariantsBulkUpdate", SET_VARIANTS, {
      id: pageId,
      variants: plan.rebarcode.map((r) => ({
        id: r.size.id,
        barcode: r.barcode,
        ...(r.price != null ? { price: r.price.toFixed(2) } : {}),
      })),
    });
  }
  if (plan.soldOut.length) {
    const itemOf = new Map<string, string>(page.variants.nodes.map((v: any) => [v.id, v.inventoryItem.id]));
    await write(
      "inventorySetQuantities",
      `mutation($input: InventorySetQuantitiesInput!, $key: String!) {
        inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { field message } } }`,
      {
        key: `split-shared-page-${entry.page}`,
        input: {
          name: "available",
          reason: "correction",
          quantities: plan.soldOut.map((s) => ({
            inventoryItemId: itemOf.get(s.id),
            locationId: ONLINE_LOCATION.id,
            quantity: 0,
            changeFromQuantity: null,
          })),
        },
      }
    );
  }

  // Barcodes the shared page still held when the new page was made.
  let created = await readPage(newId);
  const barcodeOfSize = new Map(moved.filter((r) => r.gtin).map((r) => [sizeKey(r.size), barcodeKey(r.gtin)]));
  const onNewPage = new Set(created.variants.nodes.map((v: any) => barcodeKey(v.barcode)).filter(Boolean));
  const stillHeld = new Set(
    toPageSizes(await readPage(pageId)).map((s) => s.barcode).filter(Boolean)
  );
  const missing = created.variants.nodes
    .filter((v: any) => !v.barcode)
    .map((v: any) => ({ id: v.id, barcode: barcodeOfSize.get(sizeKey(v.title)) ?? "" }))
    .filter((v: any) => v.barcode && !onNewPage.has(v.barcode) && !stillHeld.has(v.barcode));
  if (missing.length) {
    await write("productVariantsBulkUpdate", SET_VARIANTS, { id: newId, variants: missing });
    created = await readPage(newId);
  }

  const newSize = new Map<string, any>(created.variants.nodes.map((v: any) => [barcodeKey(v.barcode), v]));
  const sizeByBarcode = new Map(plan.rebarcode.filter((r) => r.barcode).map((r) => [r.barcode, r]));
  await prisma.$transaction(
    async (tx) => {
      const linked = await tx.$executeRawUnsafe(
        `UPDATE "ShopifySyncState" SET "shopifyProductId" = $2, "shopifyHandle" = $3, "syncStatus" = 'synced', "updatedAt" = now()
          WHERE id = $1 AND "shopifyProductId" LIKE '%' || $4`,
        entry.move,
        newId,
        created.handle,
        entry.page
      );
      if (linked !== 1) throw new Error("link changed meanwhile");
      for (const row of moved) {
        if (!row.cls) continue;
        const v = row.gtin ? newSize.get(barcodeKey(row.gtin)) : null;
        await tx.$executeRawUnsafe(
          `UPDATE "ChannelListingState" SET "externalProductId" = $2, "externalVariantId" = $3, "externalInventoryItemId" = $4,
                  "lastPushedPrice" = $5::numeric, "updatedAt" = now() WHERE id = $1`,
          row.cls,
          v ? newId : null,
          v?.id ?? null,
          v?.inventoryItem.id ?? null,
          v?.price ?? null
        );
      }
      for (const row of kept) {
        const back = row.cls && row.gtin ? sizeByBarcode.get(barcodeKey(row.gtin)) : null;
        if (!back) continue;
        await tx.$executeRawUnsafe(
          `UPDATE "ChannelListingState" SET "externalProductId" = $2, "externalVariantId" = $3, "updatedAt" = now() WHERE id = $1`,
          row.cls,
          pageId,
          back.size.id
        );
      }
    },
    { timeout: 60_000 }
  );

  // Price and express option of the shared page, against what it shows now.
  if (plan.rebarcode.length) {
    const priced = await run(
      "npx",
      ["tsx", "scripts/reprice-shopify-fast.ts", `--product=${entry.page}`, "--full-read", "--skip-fresh-hours=0", "--limit=1000", "--apply"],
      process.cwd()
    );
    if (priced.code !== 0) console.error(`${entry.page}: repricing failed, the nightly check will do it`);
  }
}

async function main() {
  const list = JSON.parse(fs.readFileSync(arg("list") ?? "", "utf8")) as Entry[];
  const only = arg("page");
  const entries = list.filter((e) => !only || e.page === only).slice(0, Number(arg("max-pages") ?? Infinity));
  fs.mkdirSync(DIR, { recursive: true });
  const [busy, before] = await Promise.all([sizesInOpenOrders(), createdToday()]);
  let room = MAX_NEW_SIZES_PER_DAY - before;
  console.log(JSON.stringify({ pages: entries.length, sizesInOpenOrders: busy.size, createdLast24h: before, room, apply: APPLY }));

  const counts: Record<string, number> = {};
  let stop = "";
  let failuresInARow = 0;
  let next = 0;
  const worker = async () => {
    while (next < entries.length && !stop) {
      const entry = entries[next];
      next += 1;
      // A shoe has about 15 sizes; keep that much room for the page being made.
      if (APPLY && room < 25) {
        stop = "daily room used";
        break;
      }
      let result: Awaited<ReturnType<typeof split>>;
      try {
        result = await split(entry, busy);
      } catch (err) {
        result = { status: "error", detail: String(err instanceof Error ? err.message : err).slice(0, 400) };
        if (result.detail?.startsWith("HALF DONE")) stop = "a page is half done";
      }
      if (APPLY) room -= result.created ?? 0;
      counts[result.status] = (counts[result.status] ?? 0) + 1;
      failuresInARow = ["error", "not created"].includes(result.status) ? failuresInARow + 1 : 0;
      if (result.status === "limit") stop = "Shopify's daily limit";
      else if (failuresInARow >= 5) stop = "5 failures in a row";
      if (result.status !== "already split") {
        const line = JSON.stringify({ at: new Date().toISOString(), page: entry.page, slug: entry.slug, ...result });
        console.log(line);
        if (APPLY) fs.appendFileSync(path.join(DIR, "journal.jsonl"), `${line}\n`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(arg("concurrency") ?? 2)) }, worker));
  console.log(JSON.stringify({ ...counts, stop: stop || "end of list", room }));
  if (counts.interrupted || stop === "a page is half done" || stop === "5 failures in a row") {
    if (APPLY) {
      await notifyNtfy({
        title: "Pages partagées : à regarder",
        message: `La séparation des pages s'est arrêtée : ${stop || "une page est restée à moitié faite"}. Aucune autre page n'est touchée.`,
        dedupeKey: "split-shared-pages-stopped",
      }).catch(() => undefined);
    }
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
