import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { setInventoryQuantity } from "@/shopify/catalog/graphql";
import { LOCATIONS, ONLINE_LOCATION } from "@/shopify/inventory/locationConfig";
import { upsertLocationStockRow } from "@/shopify/inventory/locationMirror";
import { syncPhysicalInStockMetafieldForProduct } from "@/shopify/inventory/physicalInStockMetafield";
import { DELIVERY_48H_METAFIELD, ensureDelivery48hMetafieldDefinition } from "@/shopify/restock/bussignyDeliveryMetafield";
import { applyVariantSalePrice, findShopifyVariantByGtin, getInventoryAvailableAtLocation } from "@/shopify/restock/shopifyRestockInventory";
import type { ResolvedVariant, ShopifyChange, ShopifyWriter, ShownVariant } from "./shopify";

/**
 * The Shopify side of the warehouse mirror: the same helpers as the restock scan and the convergence job, so a
 * quantity, a flag or a price is written the one way this codebase writes it.
 */

export const STOCK_OWNER_METAFIELD = { namespace: "custom", key: "stock_owner" } as const;

const SET_METAFIELDS = /* GraphQL */ `
mutation WarehouseMirrorFlags($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    userErrors { field message }
  }
}
`;

const DELETE_METAFIELDS = /* GraphQL */ `
mutation WarehouseMirrorClearOwner($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    userErrors { field message }
  }
}
`;

const READ_SHOWN = /* GraphQL */ `
query WarehouseMirrorShown($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on ProductVariant {
      id
      price
      locked: metafield(namespace: "custom", key: "price_locked") { value }
      delivery48h: metafield(namespace: "custom", key: "delivery_48h") { value }
      owner: metafield(namespace: "custom", key: "stock_owner") { value }
      inventoryItem { inventoryLevels(first: 12) { nodes { location { id } quantities(names: ["available"]) { quantity } } } }
    }
  }
}
`;
type ShownNode = {
  id?: string;
  price: string | null;
  locked: { value: string | null } | null;
  delivery48h: { value: string | null } | null;
  owner: { value: string | null } | null;
  inventoryItem: { inventoryLevels: { nodes: { location: { id: string }; quantities: { quantity: number }[] }[] } } | null;
};

/** One variant as the shop shows it. */
export function shownOf(n: ShownNode, places: { bussigny: string; online: string | null }): ShownVariant {
  const yes = (m: { value: string | null } | null) => String(m?.value ?? "").toLowerCase() === "true";
  const levels = (n.inventoryItem?.inventoryLevels.nodes ?? []).map((l) => ({ id: l.location.id, n: Number(l.quantities[0]?.quantity ?? 0) }));
  return {
    price: n.price == null ? null : Number(n.price),
    priceLocked: yes(n.locked),
    delivery48h: yes(n.delivery48h),
    owner: n.owner?.value?.trim() || null,
    dropship: Math.max(0, levels.find((l) => l.id === places.online)?.n ?? 0),
    negativeAt: levels.filter((l) => l.id !== places.bussigny && l.n < 0).map((l) => l.id),
  };
}

export function bussignyLocation() {
  const loc = LOCATIONS.find((l) => l.name === "Warehouse Bussigny") ?? LOCATIONS[0];
  if (!loc) throw new Error("Warehouse Bussigny location unknown (shopify/inventory/locationConfig)");
  return loc;
}

async function setFlags(variantId: string, flags: { delivery48h: boolean; priceLocked: boolean; owner: string | null }): Promise<void> {
  await ensureDelivery48hMetafieldDefinition();
  const metafields: Record<string, string>[] = [
    { ownerId: variantId, namespace: DELIVERY_48H_METAFIELD.namespace, key: DELIVERY_48H_METAFIELD.key, type: "boolean", value: flags.delivery48h ? "true" : "false" },
    { ownerId: variantId, namespace: "custom", key: "price_locked", type: "boolean", value: flags.priceLocked ? "true" : "false" },
  ];
  if (flags.owner) metafields.push({ ownerId: variantId, namespace: STOCK_OWNER_METAFIELD.namespace, key: STOCK_OWNER_METAFIELD.key, type: "single_line_text_field", value: flags.owner });
  const { errors, data } = await shopifyGraphQL<{ metafieldsSet: { userErrors: { message: string }[] } }>(SET_METAFIELDS, { metafields });
  if (errors?.length) throw new Error(errors.map((e) => e.message).join("; "));
  const ue = data?.metafieldsSet?.userErrors ?? [];
  if (ue.length) throw new Error(ue.map((e) => e.message).join("; "));
  if (!flags.owner) {
    // No pair here any more: the owner goes, instead of naming a depositor on an empty size.
    const del = await shopifyGraphQL<{ metafieldsDelete: { userErrors: { message: string }[] } }>(DELETE_METAFIELDS, {
      metafields: [{ ownerId: variantId, namespace: STOCK_OWNER_METAFIELD.namespace, key: STOCK_OWNER_METAFIELD.key }],
    });
    const dErrors = (del.data?.metafieldsDelete?.userErrors ?? []).map((e) => e.message).filter((m) => !/not found|does not exist|couldn't find/i.test(m));
    if (dErrors.length) throw new Error(dErrors.join("; "));
  }
}

export function realShopifyWriter(): ShopifyWriter {
  const bussigny = bussignyLocation();
  return {
    async resolveVariant(gtin): Promise<ResolvedVariant | { error: "NOT_ON_SHOPIFY" | "AMBIGUOUS" }> {
      const found = await findShopifyVariantByGtin(gtin);
      if (!found.match) return { error: "NOT_ON_SHOPIFY" };
      if (found.ambiguous) return { error: "AMBIGUOUS" };
      if (!found.match.inventoryItemId) return { error: "NOT_ON_SHOPIFY" };
      return { variantId: found.match.variantId, productId: found.match.productId, inventoryItemId: found.match.inventoryItemId };
    },

    async apply(c: ShopifyChange): Promise<void> {
      const { target: t, variant: v } = c;
      const qty = Math.max(0, t.qty);
      // 1. The shelf count, as an absolute: the warehouse is the only source of this location.
      await setInventoryQuantity({ inventoryItemId: v.inventoryItemId, locationId: bussigny.id, quantity: qty });
      await upsertLocationStockRow(bussigny, { shopifyVariantId: v.variantId, inventoryItemId: v.inventoryItemId, sku: null, gtin: t.gtin, available: qty }).catch(() => undefined);
      // 2. A pair here: the dropship pool (Chemin) must not sell the same size at the StockX price.
      if (qty > 0 && ONLINE_LOCATION?.id) {
        const online = (await getInventoryAvailableAtLocation({ inventoryItemId: v.inventoryItemId, locationId: ONLINE_LOCATION.id })) ?? 0;
        if (online > 0) {
          await setInventoryQuantity({ inventoryItemId: v.inventoryItemId, locationId: ONLINE_LOCATION.id, quantity: 0 });
          await upsertLocationStockRow(ONLINE_LOCATION, { shopifyVariantId: v.variantId, inventoryItemId: v.inventoryItemId, sku: null, gtin: t.gtin, available: 0 }).catch(() => undefined);
        }
      }
      // 3. The flags: 48 h while a pair is here; the price lock while that pair carries a validated price; the owner.
      const locked = qty > 0 && t.priceChf != null;
      await setFlags(v.variantId, { delivery48h: qty > 0, priceLocked: locked, owner: qty > 0 ? t.owner : null });
      // 4. The pair's own price. Without one, the repricer's StockX price stands (and comes back once the pair is gone).
      if (c.setPrice && t.priceChf != null && v.productId) {
        await applyVariantSalePrice({ productId: v.productId, variantId: v.variantId, salePrice: t.priceChf, compareAtPrice: null });
      }
    },

    async syncProducts(productIds: string[]): Promise<void> {
      for (const id of productIds) await syncPhysicalInStockMetafieldForProduct(id);
    },

    async readVariants(variantIds) {
      const out = new Map<string, ShownVariant>();
      for (let i = 0; i < variantIds.length; i += 50) {
        const r = await shopifyGraphQL<{ nodes: (ShownNode | null)[] }>(READ_SHOWN, { ids: variantIds.slice(i, i + 50) });
        gqlErrors(r);
        for (const n of r.data?.nodes ?? []) if (n?.id) out.set(n.id, shownOf(n, { bussigny: bussigny.id, online: ONLINE_LOCATION?.id ?? null }));
      }
      return out;
    },

    async clearNegative(inventoryItemId, locationIds) {
      for (const locationId of locationIds) await setInventoryQuantity({ inventoryItemId, locationId, quantity: 0 });
    },

    async zeroBussigny(v): Promise<void> {
      await setInventoryQuantity({ inventoryItemId: v.inventoryItemId, locationId: bussigny.id, quantity: 0 });
      await upsertLocationStockRow(bussigny, { shopifyVariantId: v.variantId, inventoryItemId: v.inventoryItemId, sku: null, gtin: null, available: 0 }).catch(() => undefined);
      await setFlags(v.variantId, { delivery48h: false, priceLocked: false, owner: null });
    },
  };
}

const COLLECTION_PRODUCT_IDS = /* GraphQL */ `
query Stale48hCollection($handle: String!, $after: String) {
  collectionByHandle(handle: $handle) {
    products(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } }
  }
}
`;

const PRODUCT_48H_FLAGS = /* GraphQL */ `
query Stale48hProduct($id: ID!) {
  product(id: $id) {
    status
    physicalInStock: metafield(namespace: "custom", key: "physical_in_stock") { value }
    variants(first: 100) { nodes { id delivery48h: metafield(namespace: "custom", key: "delivery_48h") { value } } }
  }
}
`;

/** Shopify side of the 48 h sweep (./stale48h.ts). */
export function realStale48hShop(): import("./stale48h").Stale48hShop {
  return {
    async collectionProductIds(handle) {
      const ids: string[] = [];
      let after: string | null = null;
      for (let page = 0; page < 20; page++) {
        const r: { data?: { collectionByHandle: { products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { id: string }[] } } | null }; errors?: { message: string }[] } =
          await shopifyGraphQL(COLLECTION_PRODUCT_IDS, { handle, after });
        if (r.errors?.length) throw new Error(r.errors.map((e) => e.message).join("; "));
        const products = r.data?.collectionByHandle?.products;
        if (!products) break;
        ids.push(...products.nodes.map((n) => n.id));
        if (!products.pageInfo.hasNextPage) break;
        after = products.pageInfo.endCursor;
      }
      return ids;
    },
    async readProduct(id) {
      const r = await shopifyGraphQL<{
        product: { status: string; physicalInStock: { value: string | null } | null; variants: { nodes: { id: string; delivery48h: { value: string | null } | null }[] } } | null;
      }>(PRODUCT_48H_FLAGS, { id });
      if (r.errors?.length) throw new Error(r.errors.map((e) => e.message).join("; "));
      const p = r.data?.product;
      if (!p) return null;
      return {
        status: p.status,
        physicalInStock: String(p.physicalInStock?.value ?? "").toLowerCase() === "true",
        variants: p.variants.nodes.map((v) => ({ id: v.id, delivery48h: String(v.delivery48h?.value ?? "").toLowerCase() === "true" })),
      };
    },
    async setFlags(writes) {
      await ensureDelivery48hMetafieldDefinition();
      let ok = 0;
      const errors: string[] = [];
      for (let i = 0; i < writes.length; i += 25) {
        const slice = writes.slice(i, i + 25);
        const metafields = slice.map((w) => ({ ownerId: w.ownerId, namespace: "custom", key: w.key, type: "boolean", value: w.value ? "true" : "false" }));
        const { errors: e, data } = await shopifyGraphQL<{ metafieldsSet: { userErrors: { message: string }[] } }>(SET_METAFIELDS, { metafields });
        const msgs = [...(e ?? []).map((x) => x.message), ...(data?.metafieldsSet?.userErrors ?? []).map((x) => x.message)];
        if (msgs.length) errors.push(msgs.join("; "));
        else ok += slice.length;
      }
      return { ok, errors };
    },
  };
}

const PIN_COLLECTION = /* GraphQL */ `
query Pin48hCollection($handle: String!) { collectionByHandle(handle: $handle) { id sortOrder } }
`;
const PIN_ORDERED_IDS = /* GraphQL */ `
query Pin48hOrdered($id: ID!, $after: String) {
  collection(id: $id) {
    products(first: 250, after: $after, sortKey: COLLECTION_DEFAULT) { pageInfo { hasNextPage endCursor } nodes { id } }
  }
}
`;
const PIN_SET_MANUAL = /* GraphQL */ `
mutation Pin48hManual($input: CollectionInput!) { collectionUpdate(input: $input) { userErrors { message } } }
`;
const PIN_REORDER = /* GraphQL */ `
mutation Pin48hReorder($id: ID!, $moves: [MoveInput!]!) {
  collectionReorderProducts(id: $id, moves: $moves) { job { id done } userErrors { message } }
}
`;
const PIN_JOB = /* GraphQL */ `query Pin48hJob($id: ID!) { job(id: $id) { done } }`;

function gqlErrors(r: { errors?: { message: string }[] }, userErrors?: { message: string }[]): void {
  const msgs = [...(r.errors ?? []), ...(userErrors ?? [])].map((e) => e.message);
  if (msgs.length) throw new Error(msgs.join("; "));
}

/** Shopify side of the « 48 h first » order (./pin48hFirst.ts). */
export function realPin48hShop(): import("./pin48hFirst").Pin48hShop {
  return {
    async collection(handle) {
      const r = await shopifyGraphQL<{ collectionByHandle: { id: string; sortOrder: string } | null }>(PIN_COLLECTION, { handle });
      gqlErrors(r);
      return r.data?.collectionByHandle ?? null;
    },
    async orderedProductIds(id) {
      const ids: string[] = [];
      let after: string | null = null;
      for (let page = 0; page < 100; page++) {
        const r: { data?: { collection: { products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { id: string }[] } } | null }; errors?: { message: string }[] } =
          await shopifyGraphQL(PIN_ORDERED_IDS, { id, after });
        gqlErrors(r);
        const products = r.data?.collection?.products;
        if (!products) break;
        ids.push(...products.nodes.map((n) => n.id));
        if (!products.pageInfo.hasNextPage) break;
        after = products.pageInfo.endCursor;
      }
      return ids;
    },
    async setManualSort(id) {
      const r = await shopifyGraphQL<{ collectionUpdate: { userErrors: { message: string }[] } }>(PIN_SET_MANUAL, { input: { id, sortOrder: "MANUAL" } });
      gqlErrors(r, r.data?.collectionUpdate?.userErrors);
    },
    async reorder(id, moves) {
      for (let i = 0; i < moves.length; i += 250) {
        const slice = moves.slice(i, i + 250).map((m) => ({ id: m.id, newPosition: String(m.newPosition) }));
        const r = await shopifyGraphQL<{ collectionReorderProducts: { job: { id: string; done: boolean } | null; userErrors: { message: string }[] } }>(PIN_REORDER, { id, moves: slice });
        gqlErrors(r, r.data?.collectionReorderProducts?.userErrors);
        const job = r.data?.collectionReorderProducts?.job;
        // Positions of the next slice assume this one is applied: wait for the job (at most ~2 minutes).
        for (let t = 0; job && !job.done && t < 60; t++) {
          await new Promise((res) => setTimeout(res, 2000));
          const j = await shopifyGraphQL<{ job: { done: boolean } | null }>(PIN_JOB, { id: job.id });
          if (j.data?.job?.done) break;
        }
      }
    },
  };
}

const RETIRE_READ = /* GraphQL */ `
query RetireOffSiteRead($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id title vendor productType status } } }
`;
const RETIRE_DRAFT = /* GraphQL */ `
mutation RetireOffSiteDraft($product: ProductUpdateInput!) { productUpdate(product: $product) { userErrors { message } } }
`;

/** Shopify side of ./retireOffSite.ts. */
export function realRetireShop(): import("./retireOffSite").RetireShop {
  return {
    async readProducts(ids) {
      const r = await shopifyGraphQL<{ nodes: Array<{ id: string; title: string; vendor: string; productType: string; status: string } | null> }>(RETIRE_READ, { ids });
      gqlErrors(r);
      return (r.data?.nodes ?? []).filter((n): n is NonNullable<typeof n> => Boolean(n && n.id));
    },
    async setDraft(id) {
      const r = await shopifyGraphQL<{ productUpdate: { userErrors: { message: string }[] } }>(RETIRE_DRAFT, { product: { id, status: "DRAFT" } });
      gqlErrors(r, r.data?.productUpdate?.userErrors);
    },
  };
}
