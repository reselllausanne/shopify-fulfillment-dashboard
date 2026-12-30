/** The pages of pages.ts, read for real: ~10 short queries, 20 Shopify reads, 40 StockX reads. Read-only. */
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { fetchPcktProductSnapshot } from "@/pckt/fetch";
import { ONLINE_LOCATION } from "@/shopify/inventory/locationConfig";
import { isAdminOnlyShopifyVariant } from "@/shopify/protection/adminOnlyProducts";
import { cleanGtin } from "@/shopify/restock/gtinNormalize";
import { computeStxSellPrices } from "@/shopify/stx/syncShopifyStxPrices";
import { addUp, checkPage, type PageCheck, type ShopExactness, type ShopSize, type StockxSize } from "./pages";

const PAGES = 400;
const PAGES_AGAINST_STOCKX = 40;
const chunk = <T>(a: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const code = (x: string | null | undefined) => cleanGtin(String(x ?? "")).replace(/^0+/, "");
const gid = (id: string) => (id.startsWith("gid://") ? id : `gid://shopify/Product/${id}`);

type PageRow = { page: string; id: string; product: string; slug: string | null };
type SizeRow = {
  id: string; variantId: string; sizeEu: string | null; sizeUs: string | null; codes: string[]; supplierVariantId: string; providerKey: string | null;
  stock: number | null; lock: boolean | null; ageMin: number | null; price: number | null; standardBuyPrice: number | null; expressBuyPrice: number | null;
  deliveryType: string | null; supplierProductName: string | null; supplierBrand: string | null;
};
type Node = {
  id: string; handle: string; status: string;
  variants: { nodes: Array<{ id: string; title: string; barcode: string | null; price: string; inventoryQuantity: number | null; usSize: { value: string | null } | null; lock: { value: string } | null; own: { value: string } | null; inventoryItem: { inventoryLevel: { quantities: Array<{ quantity: number }> } | null } | null }> };
};

/** Sizes of our base that no longer say what StockX says: sold out there, on sale here, or another lowest price (4 %). */
async function readLate(pages: PageRow[]): Promise<ShopExactness["readLate"]> {
  const out = { checked: 0, wrong: 0 };
  const held = await prisma.$queryRawUnsafe<Array<{ product: string; id: string; ask: number | null }>>(
    `SELECT p."kickdbProductId" AS product, v->>'id' AS id,
            (SELECT min((r->>'price')::float) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v->'prices') = 'array' THEN v->'prices' ELSE '[]'::jsonb END) r
              WHERE (r->>'price')::float > 0 AND COALESCE(r->>'source', '') <> 'goat') AS ask
       FROM "KickDBProduct" p, jsonb_array_elements(p."rawJson"->'variants') v
      WHERE p.id = ANY($1::text[]) AND jsonb_typeof(p."rawJson"->'variants') = 'array'`,
    pages.map((p) => p.id)
  );
  const mine = new Map(held.map((h) => [h.id, h.ask]));
  for (const part of chunk(pages, 5)) {
    const now = await Promise.all(part.map((p) => fetchPcktProductSnapshot(p.product).catch(() => null)));
    for (const s of now) {
      for (const size of s?.sizes ?? []) {
        if (!mine.has(size.variantId)) continue;
        const asks = size.lanes.map((l) => l.lowestAsk ?? 0).filter((x) => x > 0);
        const theirs = asks.length ? Math.min(...asks) : null;
        const ours = mine.get(size.variantId) ?? null;
        if (theirs == null && ours == null) continue;
        out.checked += 1;
        if (theirs == null || ours == null || Math.abs(theirs - ours) / theirs > 0.04) out.wrong += 1;
      }
    }
  }
  return out;
}

export async function shopExactness(pages = PAGES): Promise<ShopExactness> {
  const drawn = await prisma.$queryRawUnsafe<PageRow[]>(
    `SELECT s."shopifyProductId" AS page, p.id, p."kickdbProductId" AS product, p."urlKey" AS slug
       FROM "KickDBProduct" p TABLESAMPLE SYSTEM (1)
       JOIN "ShopifySyncState" s ON s."kickdbProductId" = p."kickdbProductId"
      WHERE s."syncStatus" = 'synced' AND s."shopifyProductId" IS NOT NULL
      ORDER BY random() LIMIT ${Math.max(1, Math.floor(pages))}`
  );
  // A page of two StockX products is judged on its own by sharedPages.ts: half of its sizes would look wrong here.
  const shared = new Set(
    (await prisma.$queryRawUnsafe<Array<{ page: string }>>(
      `SELECT "shopifyProductId" AS page FROM "ShopifySyncState" WHERE "shopifyProductId" = ANY($1::text[]) AND "syncStatus" = 'synced' GROUP BY 1 HAVING count(*) > 1`,
      drawn.map((p) => p.page)
    )).map((r) => r.page)
  );
  const rows = drawn.filter((p) => !shared.has(p.page));

  const sizes = new Map<string, SizeRow[]>();
  for (const part of chunk(rows, 150)) {
    const found = await prisma.$queryRawUnsafe<SizeRow[]>(
      `SELECT kv."productId" AS id, kv."kickdbVariantId" AS "variantId", kv."sizeEu", COALESCE(kv."sizeUs", sv."sizeRaw") AS "sizeUs", ARRAY_REMOVE(ARRAY[kv.gtin, kv.ean, sv.gtin], NULL) AS codes,
              'stx_' || kv."kickdbVariantId" AS "supplierVariantId", sv."providerKey", sv.stock, sv."manualLock" AS lock, sv."deliveryType",
              sv.price::float AS price, sv."standardBuyPrice"::float AS "standardBuyPrice", sv."expressBuyPrice"::float AS "expressBuyPrice",
              sv."supplierProductName", sv."supplierBrand", (EXTRACT(epoch FROM (now() AT TIME ZONE 'UTC') - sv."updatedAt") / 60)::float AS "ageMin"
         FROM "KickDBVariant" kv LEFT JOIN "SupplierVariant" sv ON sv."supplierVariantId" = 'stx_' || kv."kickdbVariantId"
        WHERE kv."productId" = ANY($1::text[])`,
      part.map((p) => p.id)
    );
    for (const r of found) sizes.set(r.id, [...(sizes.get(r.id) ?? []), r]);
  }

  const checks: PageCheck[] = [];
  for (const part of chunk(rows, 20)) {
    const live = await shopifyGraphQL<{ nodes: Array<Node | null> }>(
      `query($ids:[ID!]!,$loc:ID!){nodes(ids:$ids){... on Product{id handle status variants(first:100){nodes{id title barcode price inventoryQuantity
        usSize:metafield(namespace:"custom",key:"us_size"){value} lock:metafield(namespace:"custom",key:"price_locked"){value} own:metafield(namespace:"custom",key:"delivery_48h"){value}
        inventoryItem{inventoryLevel(locationId:$loc){quantities(names:["available"]){quantity}}}}}}}}`,
      { ids: part.map((p) => gid(p.page)), loc: ONLINE_LOCATION.id }
    );
    const nodes = new Map((live.data?.nodes ?? []).filter((n): n is Node => Boolean(n?.id)).map((n) => [n.id, n]));
    const variantIds = [...nodes.values()].flatMap((n) => n.variants.nodes.map((v) => v.id));
    const linked = new Map(
      (await prisma.$queryRawUnsafe<Array<{ v: string; s: string }>>(
        `SELECT "externalVariantId" AS v, "supplierVariantId" AS s FROM "ChannelListingState" WHERE channel = 'SHOPIFY' AND "externalVariantId" = ANY($1::text[]) AND "supplierVariantId" LIKE 'stx_%'`,
        variantIds
      )).map((r) => [r.v, r.s])
    );
    for (const p of part) {
      const n = nodes.get(gid(p.page));
      if (!n || n.status !== "ACTIVE") continue;
      const shop: ShopSize[] = n.variants.nodes.map((v) => {
        const online = v.inventoryItem?.inventoryLevel?.quantities?.[0]?.quantity ?? 0;
        const ours = v.lock?.value === "true" || v.own?.value === "true" || isAdminOnlyShopifyVariant(v.id, n.id) || (v.inventoryQuantity ?? 0) > Math.max(online, 0);
        return { id: v.id, title: v.title, barcode: code(v.barcode) || null, price: Number(v.price), onSale: online > 0, ours, usSize: v.usSize };
      });
      const stockx: StockxSize[] = (sizes.get(p.id) ?? []).map((r) => ({
        id: r.supplierVariantId,
        gtins: r.codes.map(code).filter(Boolean),
        sizeEu: r.sizeEu,
        sizeUs: r.sizeUs,
        stock: r.stock ?? 0,
        price: (r.stock ?? 0) > 0 ? computeStxSellPrices({ stxRow: r, productHandle: p.slug }).normalSell ?? null : null,
        locked: r.lock === true,
        ageMin: r.ageMin ?? 1e9,
      }));
      if (stockx.length) checks.push(checkPage(n.handle, shop, stockx, linked));
    }
  }
  return addUp(checks, await readLate(rows.slice(0, PAGES_AGAINST_STOCKX)));
}
