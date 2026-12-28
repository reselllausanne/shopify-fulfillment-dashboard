/**
 * One-off (owner 2026-12-27, "corriger les mauvais gtin"): move the proven barcodes of galaxus/gtin/provenSizeGtins.json
 * onto their size everywhere at once: our catalogue rows, the shop pages and the listing links. Imports apply the same
 * table from now on; this fixes what they wrote before.
 *
 * Order matters: price and stock jobs find a shop size by barcode, so the shop moves first, the database right after,
 * then the stored StockX data runs through the live import again to put price and stock on the right rows.
 * No size is removed or taken off sale: a size whose only code belonged to its neighbour is left without barcode.
 *
 * Dry run by default. ONLY=<urlKey,urlKey> limits it to some models. RECHECKED=1 (with ONLY) also moves a code the shop
 * marked as scanned: the scan proved the code, not the size, when our own list had it on the neighbour size. A backup of every row and shop size it touches is
 * written first (BACKUP_FILE, default /tmp/proven-gtins-backup-<time>.json).
 *   npx tsx scripts/galaxus/apply-proven-size-gtins.ts
 *   APPLY=1 npx tsx scripts/galaxus/apply-proven-size-gtins.ts
 */
import fs from "node:fs";
import { prisma } from "@/app/lib/prisma";
import { buildProviderKey } from "@/galaxus/supplier/providerKey";
import { reingestStoredStxProduct } from "@/galaxus/kickdb/reingestStored";
import { PROVEN_GTIN_BY_SIZE, PROVEN_SIZE_BY_GTIN } from "@/galaxus/gtin/officialGtins";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { standardGtin } from "@/shopify/restock/gtinNormalize";

const bare = (g: string | null | undefined) => String(g ?? "").replace(/\D/g, "").replace(/^0+/, "");
const forms = (b: string) => [b, b.padStart(12, "0"), b.padStart(13, "0"), b.padStart(14, "0")];

/** "EU 38 2/3" → 38.67. Null when it is not a plain shoe size. */
function euNumber(raw: string | null | undefined): number | null {
  const m = String(raw ?? "").replace(/EU/i, "").replace("⅓", " 1/3").replace("⅔", " 2/3").replace(",", ".").trim().match(/^(\d+(?:\.\d+)?)(?:\s+([12])\/3)?$/);
  if (!m) return null;
  return Math.round((Number(m[1]) + (m[2] ? Number(m[2]) / 3 : 0)) * 100) / 100;
}

async function inParallel<T>(items: T[], n: number, run: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: n }, async () => { for (let x = queue.shift(); x !== undefined; x = queue.shift()) await run(x); }));
}

type ShopVariant = { id: string; title: string; barcode: string | null; verified: { value: string } | null };
type ShopWrite = { id: string; barcode: string; metafields?: Array<{ namespace: string; key: string; type: string; value: string }> };
type ShopProduct = { id: string; handle: string; variants: { nodes: ShopVariant[] } };

async function main() {
  const only = String(process.env.ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const rechecked = process.env.RECHECKED === "1" && only.length > 0;
  const first = await prisma.kickDBVariant.findMany({
    where: { kickdbVariantId: { in: [...PROVEN_GTIN_BY_SIZE.keys()] }, ...(only.length ? { product: { urlKey: { in: only } } } : {}) },
    select: { kickdbVariantId: true, productId: true },
  });
  const codes = new Map(first.map((v) => [bare(PROVEN_GTIN_BY_SIZE.get(v.kickdbVariantId)), v.kickdbVariantId]));
  const allForms = [...codes.keys()].flatMap(forms);
  const productIds = [...new Set(first.map((v) => v.productId))];

  // Catalogue sizes: every size of the models, plus any other size holding one of the codes.
  const kv = await prisma.kickDBVariant.findMany({
    where: { OR: [{ productId: { in: productIds } }, { gtin: { in: allForms } }, { ean: { in: allForms } }] },
    select: { id: true, kickdbVariantId: true, productId: true, sizeEu: true, gtin: true, ean: true, product: { select: { urlKey: true, kickdbProductId: true } } },
  });
  const target = (sizeId: string, gtin: string | null): string | null => {
    const own = PROVEN_GTIN_BY_SIZE.get(sizeId);
    if (own && codes.has(bare(own))) return bare(gtin) === bare(own) ? gtin : own;
    return gtin && codes.has(bare(gtin)) ? null : gtin;
  };
  const kvChanges = kv
    .map((v) => ({ id: v.id, gtin: target(v.kickdbVariantId, v.gtin), ean: v.ean && (codes.has(bare(v.ean)) || codes.has(bare(PROVEN_GTIN_BY_SIZE.get(v.kickdbVariantId)))) ? null : v.ean, was: v }))
    .filter((c) => c.gtin !== c.was.gtin || c.ean !== c.was.ean);

  // StockX offers: a row belongs to the size named by its id.
  const kvBySv = new Map(kv.map((v) => [`stx_${v.kickdbVariantId}`, v]));
  const sv = await prisma.supplierVariant.findMany({
    where: { supplierVariantId: { startsWith: "stx_" }, OR: [{ supplierVariantId: { in: [...kvBySv.keys()] } }, { gtin: { in: allForms } }] },
    select: { supplierVariantId: true, gtin: true, providerKey: true, sizeRaw: true, stock: true, manualLock: true },
  });
  const svChanges = sv
    .map((r) => { const gtin = target(r.supplierVariantId.slice(4), r.gtin); return { id: r.supplierVariantId, gtin, providerKey: gtin ? buildProviderKey(gtin, r.supplierVariantId) : null, was: r }; })
    .filter((c) => c.gtin !== c.was.gtin);
  const svIds = sv.map((r) => r.supplierVariantId);
  const maps = await prisma.variantMapping.findMany({ where: { supplierVariantId: { in: svIds } }, select: { id: true, supplierVariantId: true, kickdbVariantId: true, gtin: true, providerKey: true, status: true } });

  // Shop pages, found through the listing links.
  const listings = await prisma.channelListingState.findMany({ where: { OR: [{ supplierVariantId: { in: svIds } }, { providerKey: { in: [...allForms.map((g) => `STX_${g}`), ...svIds.map((id) => `STX_SV_${id.slice(4)}`)] } }] } });
  const modelsOfPage = new Map<string, Map<string, number>>();
  for (const l of listings) {
    const model = l.supplierVariantId ? kvBySv.get(l.supplierVariantId)?.productId : null;
    if (l.channel !== "SHOPIFY" || !l.externalProductId || !model) continue;
    const seen = modelsOfPage.get(l.externalProductId) ?? new Map<string, number>();
    seen.set(model, (seen.get(model) ?? 0) + 1);
    modelsOfPage.set(l.externalProductId, seen);
  }
  const pageIds = [...modelsOfPage.keys()];
  const pages: ShopProduct[] = [];
  await inParallel(Array.from({ length: Math.ceil(pageIds.length / 5) }, (_, i) => pageIds.slice(i * 5, i * 5 + 5)), 3, async (ids) => {
    const res = await shopifyGraphQL<{ nodes: Array<ShopProduct | null> }>(
      `query($ids:[ID!]!){nodes(ids:$ids){... on Product{id handle variants(first:100){nodes{id title barcode verified:metafield(namespace:"custom",key:"barcode_verified"){value}}}}}}`,
      { ids }
    );
    if (!res.data?.nodes) throw new Error(`shop read failed: ${JSON.stringify(res.errors ?? null).slice(0, 200)}`);
    pages.push(...res.data.nodes.filter((p): p is ShopProduct => Boolean(p?.id)));
  });

  const shopChanges: Array<{ page: ShopProduct; variants: ShopWrite[]; was: Array<{ id: string; barcode: string | null }> }> = [];
  const shopVariantOfSv = new Map<string, { variantId: string; productId: string }>();
  const holders = new Map<string, string>();
  const count = { set: 0, cleared: 0, scannedKept: 0, unknownSize: 0, twice: 0 };
  for (const page of pages) {
    const ranked = [...(modelsOfPage.get(page.id) ?? [])].sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((n, r) => n + r[1], 0);
    const model = ranked[0] && ranked[0][1] >= total * 0.8 ? ranked[0][0] : null;
    const bySize = new Map<number, string[]>();
    for (const v of kv) {
      const n = v.productId === model ? euNumber(v.sizeEu) : null;
      if (n !== null) bySize.set(n, [...(bySize.get(n) ?? []), v.kickdbVariantId]);
    }
    const variants: ShopWrite[] = [];
    const was: Array<{ id: string; barcode: string | null }> = [];
    for (const v of page.variants.nodes) {
      const hit = bySize.get(euNumber(v.title.split(" / ")[0]) ?? -1) ?? [];
      const sizeId = hit.length === 1 ? hit[0] : null;
      if (!sizeId) count.unknownSize += 1;
      else shopVariantOfSv.set(`stx_${sizeId}`, { variantId: v.id, productId: page.id });
      const to = target(sizeId ?? "", v.barcode || null);
      const b = bare(to);
      if (bare(v.barcode) !== b) {
        // Scanned on the box of a real pair at the warehouse: stronger than any list.
        const scanned = v.verified?.value === "true";
        if (scanned && !rechecked) { count.scannedKept += 1; continue; }
        if (b) count.set += 1;
        else count.cleared += 1;
        variants.push({ id: v.id, barcode: to ? standardGtin(to) ?? to : "", ...(scanned ? { metafields: [{ namespace: "custom", key: "barcode_verified", type: "boolean", value: "false" }] } : {}) });
        was.push({ id: v.id, barcode: v.barcode });
      }
      if (b && codes.has(b)) {
        if (holders.has(b)) count.twice += 1;
        holders.set(b, v.id);
      }
    }
    if (variants.length) shopChanges.push({ page, variants, was });
  }

  // Listing links. Shop rows describe a size: one row per size, under its new code, price unknown so that the price job
  // reads the page again. Galaxus and Decathlon rows describe an offer (its code): they follow the code to its size.
  const newKeyOfSv = new Map(sv.map((r) => [r.supplierVariantId, { gtin: r.gtin, providerKey: r.providerKey ?? `STX_SV_${r.supplierVariantId.slice(4)}` }]));
  for (const c of svChanges) newKeyOfSv.set(c.id, { gtin: c.gtin, providerKey: c.providerKey ?? `STX_SV_${c.id.slice(4)}` });
  const changedSv = new Set(svChanges.map((c) => c.id));
  const relinked = new Set(listings.filter((l) => l.channel === "SHOPIFY" && l.supplierVariantId && l.externalVariantId && shopVariantOfSv.has(l.supplierVariantId) && shopVariantOfSv.get(l.supplierVariantId)!.variantId !== l.externalVariantId).map((l) => l.supplierVariantId!));
  const shopRows = new Map<string, typeof listings>();
  for (const l of listings) {
    if (l.channel !== "SHOPIFY" || !l.supplierVariantId || !(changedSv.has(l.supplierVariantId) || relinked.has(l.supplierVariantId))) continue;
    shopRows.set(l.supplierVariantId, [...(shopRows.get(l.supplierVariantId) ?? []), l]);
  }
  const keep: Array<{ id: string; providerKey: string; gtin: string | null; variantId: string | null; productId: string | null }> = [];
  const drop: string[] = [];
  for (const [id, rows] of shopRows) {
    rows.sort((a, b) => Number(b.status === "ACTIVE") - Number(a.status === "ACTIVE") || (b.lastSyncedAt?.getTime() ?? 0) - (a.lastSyncedAt?.getTime() ?? 0));
    const key = newKeyOfSv.get(id)!;
    const shop = shopVariantOfSv.get(id);
    keep.push({ id: rows[0].id, providerKey: key.providerKey, gtin: key.gtin, variantId: shop?.variantId ?? rows[0].externalVariantId, productId: shop?.productId ?? rows[0].externalProductId });
    drop.push(...rows.slice(1).map((r) => r.id));
  }
  // A shop row left under a code that now belongs to another size (its own size was unknown) would block the new key.
  const keptIds = new Set(keep.map((k) => k.id));
  const newKeys = new Set(keep.map((k) => k.providerKey));
  drop.push(...listings.filter((l) => l.channel === "SHOPIFY" && !keptIds.has(l.id) && !drop.includes(l.id) && newKeys.has(l.providerKey)).map((l) => l.id));
  const offers = listings
    .filter((l) => l.channel !== "SHOPIFY" && l.providerKey.startsWith("STX_") && codes.has(bare(l.providerKey.slice(4))))
    .map((l) => ({ id: l.id, from: l.supplierVariantId, to: `stx_${codes.get(bare(l.providerKey.slice(4)))}` }))
    .filter((o) => o.from !== o.to && svIds.includes(o.to));

  const lost = svChanges.filter((c) => !c.gtin && c.was.stock > 0).length;
  const gained = svChanges.filter((c) => c.gtin && !c.was.gtin && c.was.stock > 0).length;
  console.log(JSON.stringify({ models: productIds.length, codes: codes.size, catalogueSizes: kvChanges.length, stockxOffers: svChanges.length, lockedOffers: svChanges.filter((c) => c.was.manualLock).length, inStockWithoutCode: lost, inStockNewCode: gained, pages: pages.length, pagesToChange: shopChanges.length, shop: count, shopRows: keep.length, shopRowsDropped: drop.length, offerRows: offers.length }));
  if (process.env.VERBOSE === "1") {
    for (const c of svChanges) console.log(`  ${kvBySv.get(c.id)?.product?.urlKey ?? "?"} EU ${kvBySv.get(c.id)?.sizeEu ?? c.was.sizeRaw}: ${c.was.gtin ?? "∅"} → ${c.gtin ?? "∅"} (stock ${c.was.stock})`);
  }
  if (count.twice) throw new Error("a barcode would sit on two shop sizes: nothing written");
  if (process.env.APPLY !== "1") return console.log("dry run: nothing written (APPLY=1 to write)");

  const backup = process.env.BACKUP_FILE ?? `/tmp/proven-gtins-backup-${Date.now()}.json`;
  const touched = new Set([...svChanges.map((c) => c.id), ...kvChanges.map((c) => `stx_${c.was.kickdbVariantId}`)]);
  fs.writeFileSync(backup, JSON.stringify({ kv: kvChanges.map((c) => c.was), sv: svChanges.map((c) => c.was), maps: maps.filter((m) => touched.has(m.supplierVariantId!)), listings: listings.filter((l) => keptIds.has(l.id) || drop.includes(l.id) || offers.some((o) => o.id === l.id)), shop: shopChanges.map((c) => ({ productId: c.page.id, variants: c.was })) }));
  console.log("backup", backup);

  const failed: string[] = [];
  await inParallel(shopChanges, 4, async (c) => {
    const res = await shopifyGraphQL<{ productVariantsBulkUpdate: { userErrors: Array<{ message: string }> } }>(
      `mutation($productId:ID!,$variants:[ProductVariantsBulkInput!]!){productVariantsBulkUpdate(productId:$productId,variants:$variants){userErrors{message}}}`,
      { productId: c.page.id, variants: c.variants }
    );
    const errors = [...(res.errors ?? []), ...(res.data?.productVariantsBulkUpdate?.userErrors ?? [])] as Array<{ message?: string }>;
    if (errors.length) failed.push(`${c.page.handle}: ${errors.map((e) => e.message).join("; ").slice(0, 160)}`);
  });
  console.log(`shop: ${shopChanges.length - failed.length} pages written, ${failed.length} failed`);
  for (const f of failed) console.log("  ", f);

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const ids = svChanges.map((c) => c.id);
    // Cleared first: a barcode moving between two sizes never meets the (providerKey, gtin) unique key twice.
    await tx.$executeRaw`UPDATE "SupplierVariant" SET "gtin" = NULL, "providerKey" = NULL WHERE "supplierVariantId" = ANY(${ids}::text[])`;
    const set = svChanges.filter((c) => c.gtin);
    await tx.$executeRaw`
      UPDATE "SupplierVariant" s SET "gtin" = v.gtin, "providerKey" = v.pk, "updatedAt" = ${now}
      FROM unnest(${set.map((c) => c.id)}::text[], ${set.map((c) => c.gtin!)}::text[], ${set.map((c) => c.providerKey ?? "")}::text[]) AS v(id, gtin, pk)
      WHERE s."supplierVariantId" = v.id`;
    await tx.$executeRaw`
      UPDATE "VariantMapping" m SET "gtin" = NULLIF(v.gtin, ''), "providerKey" = NULLIF(v.pk, ''), "updatedAt" = ${now},
        "status" = CASE WHEN v.gtin = '' THEN 'PENDING_GTIN' WHEN m."status" IN ('PENDING_GTIN', 'NOT_FOUND') THEN 'SUPPLIER_GTIN' ELSE m."status" END
      FROM unnest(${ids}::text[], ${svChanges.map((c) => c.gtin ?? "")}::text[], ${svChanges.map((c) => c.providerKey ?? "")}::text[]) AS v(id, gtin, pk)
      WHERE m."supplierVariantId" = v.id`;
    const own = sv.filter((r) => kvBySv.has(r.supplierVariantId));
    await tx.$executeRaw`
      UPDATE "VariantMapping" m SET "kickdbVariantId" = v.kv, "updatedAt" = ${now}
      FROM unnest(${own.map((r) => r.supplierVariantId)}::text[], ${own.map((r) => kvBySv.get(r.supplierVariantId)!.id)}::text[]) AS v(id, kv)
      WHERE m."supplierVariantId" = v.id AND m."kickdbVariantId" IS DISTINCT FROM v.kv`;
    await tx.$executeRaw`
      UPDATE "KickDBVariant" k SET "gtin" = NULLIF(v.gtin, ''), "ean" = NULLIF(v.ean, ''), "updatedAt" = ${now}
      FROM unnest(${kvChanges.map((c) => c.id)}::text[], ${kvChanges.map((c) => c.gtin ?? "")}::text[], ${kvChanges.map((c) => c.ean ?? "")}::text[]) AS v(id, gtin, ean)
      WHERE k."id" = v.id`;
    await tx.channelListingState.deleteMany({ where: { id: { in: drop } } });
    await tx.$executeRaw`UPDATE "ChannelListingState" SET "providerKey" = 'MOVING_' || "id" WHERE "id" = ANY(${keep.map((k) => k.id)}::text[])`;
    await tx.$executeRaw`
      UPDATE "ChannelListingState" c SET "providerKey" = v.pk, "gtin" = NULLIF(v.gtin, ''), "externalVariantId" = NULLIF(v.vid, ''), "externalProductId" = NULLIF(v.pid, ''),
        "externalInventoryItemId" = CASE WHEN c."externalVariantId" IS DISTINCT FROM NULLIF(v.vid, '') THEN NULL ELSE c."externalInventoryItemId" END,
        "lastPushedPrice" = NULL, "updatedAt" = ${now}
      FROM unnest(${keep.map((k) => k.id)}::text[], ${keep.map((k) => k.providerKey)}::text[], ${keep.map((k) => k.gtin ?? "")}::text[], ${keep.map((k) => k.variantId ?? "")}::text[], ${keep.map((k) => k.productId ?? "")}::text[]) AS v(id, pk, gtin, vid, pid)
      WHERE c."id" = v.id`;
    await tx.$executeRaw`
      UPDATE "ChannelListingState" c SET "supplierVariantId" = v.sv, "updatedAt" = ${now}
      FROM unnest(${offers.map((o) => o.id)}::text[], ${offers.map((o) => o.to)}::text[]) AS v(id, sv) WHERE c."id" = v.id`;
    // Our own pairs: the warehouse mirror remembers the shop size of each barcode. Forgotten here, it asks the shop again
    // and moves the pair (Hoka 28.12: the 38 2/3 stayed on sale as a 38, 48 h, after its barcode had moved).
    const moved = shopChanges.flatMap((c) => c.variants.map((v) => v.id));
    await tx.$executeRaw`
      UPDATE "WarehouseShopifyListing" SET "variantId" = NULL, "productId" = NULL, "inventoryItemId" = NULL, "resolveError" = NULL, "resolvedAt" = NULL,
        "qty" = NULL, "priceChf" = NULL, "owner" = NULL, "delivery48h" = false, "updatedAt" = ${now}
      WHERE "variantId" = ANY(${moved}::text[]) AND "gtinKey" = ANY(${[...codes].map(bare)}::text[])`;
  }, { timeout: 180_000, maxWait: 30_000 });
  console.log("database written");

  if (process.env.REIMPORT === "0") return;
  let redone = 0;
  await inParallel([...new Set(kv.filter((v) => productIds.includes(v.productId)).map((v) => v.product!.kickdbProductId))], 4, async (id) => {
    const res = await reingestStoredStxProduct(id);
    if (res.ok) redone += 1;
    else console.log("re-import failed", id, res.error);
  });
  console.log(`re-imported ${redone}/${productIds.length} models`);
  if (failed.length) process.exitCode = 1;
}

main().then(() => process.exit(), (e) => { console.error("FAILED", e?.message ?? e); process.exit(1); });
