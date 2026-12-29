/** The two random samples of the price guard. Read-only; about 15 short queries and 4 Shopify reads. */
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import type { Offer } from "./watch";

const GALAXUS_ROWS = 6_000;
const SHOP_ROWS = 600;
const chunk = <T>(a: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

async function ownStock(): Promise<Set<string>> {
  const rows = await prisma.warehouseChannelStock.findMany({ where: { onHand: { gt: 0 } }, select: { gtinKey: true } });
  return new Set(rows.map((r) => r.gtinKey.replace(/^0+/, "")));
}

/** Prices of the last Galaxus file, StockX articles on sale, our own stock left out. */
export async function galaxusSample(): Promise<Offer[]> {
  const offers = await prisma.$queryRawUnsafe<Array<{ k: string; px: number }>>(
    `SELECT "providerKey" AS k, ("rowJson"->>'PurchasePriceExclVat_CHF')::float AS px
     FROM "GalaxusFeedOfferSnapshot" TABLESAMPLE SYSTEM (2) WHERE "providerKey" LIKE 'STX_%' LIMIT ${GALAXUS_ROWS}`
  );
  const own = await ownStock();
  const out: Offer[] = [];
  for (const part of chunk(offers, 2_000)) {
    const keys = part.map((o) => o.k);
    const [stock, cost] = await Promise.all([
      prisma.$queryRawUnsafe<Array<{ k: string }>>(`SELECT "providerKey" AS k FROM "GalaxusFeedStockSnapshot" WHERE "providerKey" = ANY($1::text[]) AND "rowJson"->>'QuantityOnStock' ~ '^[1-9]'`, keys),
      prisma.$queryRawUnsafe<Array<{ k: string; price: number; name: string | null; size: string | null }>>(
        `SELECT "providerKey" AS k, price::float AS price, "supplierProductName" AS name, "sizeRaw" AS size FROM "SupplierVariant"
         WHERE "providerKey" = ANY($1::text[]) AND "supplierVariantId" LIKE 'stx_%' AND "manualLock" IS DISTINCT FROM TRUE`,
        keys
      ),
    ]);
    const onSale = new Set(stock.map((r) => r.k));
    const costOf = new Map(cost.map((r) => [r.k, r]));
    for (const o of part) {
      const c = costOf.get(o.k);
      if (!c || !onSale.has(o.k) || own.has(o.k.slice(4).replace(/^0+/, ""))) continue;
      out.push({ key: o.k, name: c.name ?? o.k, size: c.size, sell: o.px, cost: c.price, channel: "GALAXUS" });
    }
  }
  return out;
}

type ShopNode = { id: string; price: string; availableForSale: boolean; metafield: { value: string } | null; product: { status: string } };

/** Live prices of the shop, sizes on sale and not locked by hand, our own stock left out. */
export async function shopSample(): Promise<Offer[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ ev: string; gtin: string | null; cost: number; name: string | null; size: string | null }>>(
    `SELECT cls."externalVariantId" AS ev, sv.gtin, COALESCE(sv."standardBuyPrice", sv.price)::float AS cost, sv."supplierProductName" AS name, sv."sizeRaw" AS size
     FROM "SupplierVariant" sv TABLESAMPLE SYSTEM (1)
     JOIN "ChannelListingState" cls ON cls.channel = 'SHOPIFY' AND cls."supplierVariantId" = sv."supplierVariantId"
     WHERE sv."supplierVariantId" LIKE 'stx_%' AND sv.stock > 0 AND cls."externalVariantId" IS NOT NULL AND sv."manualLock" IS DISTINCT FROM TRUE
     ORDER BY random() LIMIT ${SHOP_ROWS}`
  );
  const own = await ownStock();
  const gid = (id: string) => (id.startsWith("gid://") ? id : `gid://shopify/ProductVariant/${id}`);
  const live = new Map<string, ShopNode>();
  for (const part of chunk(rows, 150)) {
    const r = await shopifyGraphQL<{ nodes: Array<ShopNode | null> }>(
      `query($ids:[ID!]!){nodes(ids:$ids){... on ProductVariant{id price availableForSale metafield(namespace:"custom",key:"price_locked"){value} product{status}}}}`,
      { ids: part.map((x) => gid(x.ev)) }
    );
    for (const n of r.data?.nodes ?? []) if (n?.id) live.set(n.id, n);
  }
  const out: Offer[] = [];
  for (const r of rows) {
    const v = live.get(gid(r.ev));
    if (!v || v.product.status !== "ACTIVE" || !v.availableForSale || v.metafield?.value === "true" || own.has(String(r.gtin ?? "").replace(/^0+/, ""))) continue;
    out.push({ key: r.ev, name: r.name ?? r.ev, size: r.size, sell: Number(v.price), cost: r.cost, channel: "SHOPIFY" });
  }
  return out;
}
