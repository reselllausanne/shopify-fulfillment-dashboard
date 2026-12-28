/**
 * One-off (owner 2026-12-28, "pourquoi tous les Pokémon sont faux"): StockX gives its lots ("… 4x Lot") the barcode of
 * a single box, so our single boxes landed on lot pages and Galaxus showed a lot under the single's product. Imports
 * refuse these codes from now on (carriesNoGtin); this takes away the ones written before.
 *
 * A lot stays on sale on the shop, without barcode. Its Galaxus and Decathlon links point at the single's code: they are
 * detached from the lot and their stock follows at the next feed.
 *
 * Dry run by default. A backup of every row and shop size it touches is written first (BACKUP_FILE).
 *   npx tsx scripts/galaxus/clear-lot-gtins.ts
 *   APPLY=1 BACKUP_FILE=… npx tsx scripts/galaxus/clear-lot-gtins.ts
 */
import fs from "node:fs";
import { prisma } from "@/app/lib/prisma";
import { carriesNoGtin, NO_GTIN_URLKEYS } from "@/galaxus/gtin/officialGtins";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { lotCountFromHandle } from "@/shopify/stx/lotHandle";

type ShopVariant = { id: string; barcode: string | null; product: { id: string; handle: string; title: string } };
const isLot = (slug: string | null | undefined) => carriesNoGtin(slug) && !NO_GTIN_URLKEYS.has(String(slug));

async function main() {
  const kv = (
    await prisma.kickDBVariant.findMany({
      where: { product: { urlKey: { contains: "x-" }, OR: [{ urlKey: { contains: "x-lot" } }, { urlKey: { contains: "x-bundle" } }] } },
      select: { id: true, kickdbVariantId: true, gtin: true, ean: true, product: { select: { urlKey: true } } },
    })
  ).filter((v) => isLot(v.product?.urlKey));
  const svIds = kv.map((v) => `stx_${v.kickdbVariantId}`);
  const [sv, maps, listings] = await Promise.all([
    prisma.supplierVariant.findMany({ where: { supplierVariantId: { in: svIds }, OR: [{ gtin: { not: null } }, { providerKey: { not: null } }] }, select: { supplierVariantId: true, gtin: true, providerKey: true, stock: true } }),
    prisma.variantMapping.findMany({ where: { supplierVariantId: { in: svIds }, OR: [{ gtin: { not: null } }, { providerKey: { not: null } }] }, select: { id: true, supplierVariantId: true, gtin: true, providerKey: true, status: true } }),
    prisma.channelListingState.findMany({ where: { supplierVariantId: { in: svIds } } }),
  ]);
  const kvChanges = kv.filter((v) => v.gtin || v.ean);
  // Shop sizes linked to a lot, and only when the page itself is a lot.
  const ids = [...new Set(listings.filter((l) => l.channel === "SHOPIFY" && l.externalVariantId).map((l) => l.externalVariantId!))];
  const shop: ShopVariant[] = [];
  const chunks = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, i * 100 + 100));
  for (let i = 0; i < chunks.length; i += 3) {
    await Promise.all(chunks.slice(i, i + 3).map(async (part) => {
      const res = await shopifyGraphQL<{ nodes: Array<ShopVariant | null> }>(`query($ids:[ID!]!){nodes(ids:$ids){... on ProductVariant{id barcode product{id handle title}}}}`, { ids: part });
      if (!res.data?.nodes) throw new Error("shop read failed");
      shop.push(...res.data.nodes.filter((n): n is ShopVariant => Boolean(n?.id)));
    }));
  }
  const lotPage = (v: ShopVariant) => isLot(v.product.handle) || lotCountFromHandle(v.product.handle) > 1 || /\b\d+x (lot|bundle)\b/i.test(v.product.title);
  const lostKey = (id: string) => `STX_SV_${id.slice(4)}`;
  const taken = new Set((await prisma.channelListingState.findMany({ where: { channel: "SHOPIFY", providerKey: { in: svIds.map(lostKey) } }, select: { providerKey: true } })).map((l) => l.providerKey));
  const singlePage = new Set(shop.filter((v) => !lotPage(v)).map((v) => v.id));
  const rekey: typeof listings = [];
  const drop: typeof listings = [];
  for (const l of listings) {
    if (l.providerKey.startsWith("STX_SV_")) continue;
    if (l.channel !== "SHOPIFY") drop.push(l);
    // A lot linked to the single's page would price it: the link goes.
    else if (singlePage.has(l.externalVariantId ?? "") || taken.has(lostKey(l.supplierVariantId!))) drop.push(l);
    else { rekey.push(l); taken.add(lostKey(l.supplierVariantId!)); }
  }

  const shopClear = shop.filter((v) => v.barcode && lotPage(v));
  const single = shop.filter((v) => !lotPage(v));
  const own = await prisma.$queryRaw<Array<{ gtin: string; variantId: string; qty: number | null }>>`
    SELECT "gtin", "variantId", "qty" FROM "WarehouseShopifyListing" WHERE "variantId" = ANY(${shop.filter(lotPage).map((v) => v.id)}::text[])`;

  console.log(JSON.stringify({ lots: kv.length, catalogue: kvChanges.length, offers: sv.length, offersInStock: sv.filter((r) => r.stock > 0).length, mappings: maps.length, shopLinks: rekey.length, otherLinks: drop.length, shopRead: shop.length, shopBarcodesToClear: shopClear.length, lotsOnASinglePage: single.length, ownBoxesOnALot: own.filter((o) => (o.qty ?? 0) > 0).length }));
  if (process.env.VERBOSE === "1") for (const v of single) console.log("  single page kept:", v.product.title, v.barcode);
  if (process.env.APPLY !== "1") return console.log("dry run: nothing written (APPLY=1 to write)");

  const backup = process.env.BACKUP_FILE ?? `/tmp/lot-gtins-backup-${Date.now()}.json`;
  fs.writeFileSync(backup, JSON.stringify({ kv: kvChanges, sv, maps, rekey, drop, shop: shopClear, own }));
  console.log("backup", backup);

  // Shop first: price and stock jobs find a size by its barcode.
  let failed = 0;
  const queue = [...shopClear];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let v = queue.shift(); v; v = queue.shift()) {
      const res = await shopifyGraphQL<{ productVariantsBulkUpdate: { userErrors: Array<{ message: string }> } }>(
        `mutation($p:ID!,$v:[ProductVariantsBulkInput!]!){productVariantsBulkUpdate(productId:$p,variants:$v){userErrors{message}}}`,
        { p: v.product.id, v: [{ id: v.id, barcode: "" }] }
      );
      const errors = [...(res.errors ?? []), ...(res.data?.productVariantsBulkUpdate?.userErrors ?? [])];
      if (errors.length) { failed += 1; console.log("  refused", v.product.handle, JSON.stringify(errors).slice(0, 160)); }
    }
  }));
  console.log(`shop: ${shopClear.length - failed} cleared, ${failed} failed`);

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`UPDATE "KickDBVariant" SET "gtin" = NULL, "ean" = NULL, "updatedAt" = ${now} WHERE "id" = ANY(${kvChanges.map((v) => v.id)}::text[])`;
    await tx.$executeRaw`UPDATE "SupplierVariant" SET "gtin" = NULL, "providerKey" = NULL, "updatedAt" = ${now} WHERE "supplierVariantId" = ANY(${sv.map((r) => r.supplierVariantId)}::text[])`;
    await tx.$executeRaw`UPDATE "VariantMapping" SET "gtin" = NULL, "providerKey" = NULL, "status" = 'PENDING_GTIN', "updatedAt" = ${now} WHERE "id" = ANY(${maps.map((m) => m.id)}::text[])`;
    await tx.channelListingState.deleteMany({ where: { id: { in: drop.map((l) => l.id) } } });
    await tx.$executeRaw`UPDATE "ChannelListingState" SET "providerKey" = 'STX_SV_' || substr("supplierVariantId", 5), "gtin" = NULL, "updatedAt" = ${now} WHERE "id" = ANY(${rekey.map((l) => l.id)}::text[])`;
    await tx.$executeRaw`
      UPDATE "WarehouseShopifyListing" SET "variantId" = NULL, "productId" = NULL, "inventoryItemId" = NULL, "resolveError" = NULL, "resolvedAt" = NULL,
        "qty" = NULL, "priceChf" = NULL, "owner" = NULL, "delivery48h" = false, "updatedAt" = ${now}
      WHERE "variantId" = ANY(${own.map((o) => o.variantId)}::text[])`;
  }, { timeout: 180_000, maxWait: 30_000 });
  console.log("database written");
  if (failed) process.exitCode = 1;
}

main().then(() => process.exit(), (e) => { console.error("FAILED", e?.message ?? e); process.exit(1); });
