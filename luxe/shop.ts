/** The Luxe pieces in our Shopify: read them all, change the stock, the price and our mark on one. */
import crypto from "node:crypto";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import type { Check, Piece, Source, Step } from "./watch";

export const WEBSITE_STOCK = "gid://shopify/Location/72553660705";

const PIECES = /* GraphQL */ `
query LuxePieces($after: String, $location: ID!, $query: String!) {
  products(first: 60, after: $after, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id title status
      source: metafield(namespace: "luxe", key: "source") { value }
      check: metafield(namespace: "luxe", key: "check") { value }
      variants(first: 1) { nodes { id sku price inventoryItem { id inventoryLevel(locationId: $location) { quantities(names: ["available"]) { quantity } } } } }
    }
  }
}`;

const STOCK = /* GraphQL */ `
mutation LuxeStock($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { message } }
}`;
const MARK = /* GraphQL */ `mutation LuxeMark($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { message } } }`;
const UNMARK = /* GraphQL */ `mutation LuxeUnmark($m: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $m) { userErrors { message } } }`;
const PRICE = /* GraphQL */ `
mutation LuxePrice($id: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $id, variants: $variants) { userErrors { message } }
}`;

type Node = {
  id: string;
  title: string;
  status: string;
  source: { value: string } | null;
  check: { value: string } | null;
  variants: { nodes: Array<{ id: string; sku: string | null; price: string; inventoryItem: { id: string; inventoryLevel: { quantities: Array<{ quantity: number }> } | null } }> };
};

export async function luxePieces(query = "tag:luxe"): Promise<Piece[]> {
  const out: Piece[] = [];
  let after: string | null = null;
  do {
    const r: { data?: { products?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] } } | null; errors?: Array<{ message: string }> } = await shopifyGraphQL(PIECES, { after, location: WEBSITE_STOCK, query });
    if (r.errors?.length || !r.data?.products) throw new Error(`Shopify, pièces Luxe : ${r.errors?.map((e) => e.message).join("; ") || "réponse vide"}`);
    for (const p of r.data.products.nodes) {
      const v = p.variants.nodes[0];
      const stock = v?.inventoryItem.inventoryLevel?.quantities[0]?.quantity;
      if (!p.source || p.status === "ARCHIVED" || !v?.sku?.startsWith("LUX-") || stock == null) continue;
      out.push({ productId: p.id, itemId: v.inventoryItem.id, variantId: v.id, sku: v.sku, title: p.title, stock, priceChf: Number(v.price), source: JSON.parse(p.source.value) as Source, check: p.check ? (JSON.parse(p.check.value) as Check) : null });
    }
    after = r.data.products.pageInfo.hasNextPage ? r.data.products.pageInfo.endCursor : null;
  } while (after);
  return out;
}

async function send(what: string, field: string, query: string, variables: Record<string, unknown>): Promise<void> {
  const r = await shopifyGraphQL<Record<string, { userErrors: Array<{ message: string }> } | null>>(query, variables);
  const errors = [...(r.errors ?? []), ...(r.data?.[field]?.userErrors ?? [])];
  if (errors.length || !r.data?.[field]) throw new Error(`${what} : ${errors.map((e) => e.message).join("; ") || "réponse vide"}`);
}

/** The write goes through only if the stock is still what we read: a sale in between wins. */
const setStock = (p: Piece, quantity: number) =>
  send("stock", "inventorySetQuantities", STOCK, { key: crypto.randomUUID(), input: { name: "available", reason: "correction", quantities: [{ inventoryItemId: p.itemId, locationId: WEBSITE_STOCK, quantity, changeFromQuantity: p.stock }] } });
const metafield = (p: Piece, key: string, value: unknown) => send(key, "metafieldsSet", MARK, { m: [{ ownerId: p.productId, namespace: "luxe", key, type: "json", value: JSON.stringify(value) }] });
const unmark = (p: Piece) => send("marque", "metafieldsDelete", UNMARK, { m: [{ ownerId: p.productId, namespace: "luxe", key: "check" }] });

/**
 * Order matters when a call fails half way: stock 0 before the mark, the mark away before stock 1. The worst case is
 * then a piece that stays off sale, never one put back after we sold it.
 */
export async function applyStep(p: Piece, step: Step): Promise<void> {
  if ("take" in step) {
    await setStock(p, 0);
    await metafield(p, "check", { off: step.take, at: new Date().toISOString() } satisfies Check);
  } else if ("putBack" in step) {
    await unmark(p);
    await setStock(p, 1);
  } else if ("unmark" in step) await unmark(p);
  else {
    if (step.price !== p.priceChf) await send("prix", "productVariantsBulkUpdate", PRICE, { id: p.productId, variants: [{ id: p.variantId, price: step.price.toFixed(2) }] });
    await metafield(p, "source", { ...p.source, costEur: step.costEur, checkedAt: new Date().toISOString() } satisfies Source);
  }
}
