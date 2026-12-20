/**
 * Creates a CHF 1 test product (2 sizes, tracked stock) and one paid + fulfilled test order on the live shop, to try
 * the public returns portal (/returns) and the SAV « Demandes à valider » panel end to end.
 *
 * - product: tag `test-retours`, not published on any sales channel (not visible on the storefront)
 * - order: created paid (manual transaction), tag `test-retours`, no e-mail sent to anybody
 *
 * Usage: [PAIRS=3] [PRODUCT_ID=gid://...] npx tsx scripts/create-returns-test-order.ts [email] [countryCode]
 * Clean up afterwards: cancel the order and archive the product (both carry the tag `test-retours`).
 */
import "dotenv/config";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

const EMAIL = process.argv[2] || "contact@resell-lausanne.ch";
const COUNTRY = (process.argv[3] || "CH").toUpperCase();
const TAG = "test-retours";
// Number of pairs (order lines, one per size) in the order: 1 to 3. Default 1.
const PAIRS = Math.min(3, Math.max(1, Number(process.env.PAIRS || 1)));
const SIZES = ["42", "43", "44"];

type UserError = { field?: string[] | null; message?: string | null };

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await shopifyGraphQL<T>(query, variables);
  if (res.errors?.length) throw new Error(`GraphQL: ${JSON.stringify(res.errors)}`);
  return res.data as T;
}

function assertNoErrors(label: string, errors: UserError[] | undefined | null) {
  if (errors?.length) throw new Error(`${label}: ${errors.map((e) => `${(e.field ?? []).join(".")} ${e.message}`).join("; ")}`);
}

async function main() {
  const loc = await gql<{ locations: { nodes: Array<{ id: string; name: string; isActive: boolean }> } }>(
    `{ locations(first: 10) { nodes { id name isActive } } }`
  );
  const location = loc.locations.nodes.find((l) => l.isActive);
  if (!location) throw new Error("No active location");
  console.log("location", location.name, location.id);

  // Re-runnable: reuse the test product when it already exists.
  const existing = await gql<{
    products: Array<any> | {
      nodes: Array<{ id: string; handle: string; variants: { nodes: Array<{ id: string; title: string; inventoryItem: { id: string } }> } }>;
    };
  }>(
    process.env.PRODUCT_ID
      ? `{ products: nodes(ids: ["${process.env.PRODUCT_ID}"]) { ... on Product { id handle variants(first: 5) { nodes { id title inventoryItem { id } } } } } }`
      : `{ products(first: 1, query: "tag:${TAG} status:active") { nodes { id handle variants(first: 5) { nodes { id title inventoryItem { id } } } } } }`
  );
  const existingProduct = Array.isArray(existing.products) ? existing.products[0] : existing.products.nodes[0];
  const created = existingProduct
    ? { productCreate: { product: existingProduct, userErrors: [] as UserError[] } }
    : await gql<{
    productCreate: {
      product?: {
        id: string;
        handle: string;
        variants: { nodes: Array<{ id: string; title: string; inventoryItem: { id: string } }> };
      } | null;
      userErrors: UserError[];
    };
  }>(
    `mutation($product: ProductCreateInput!) {
      productCreate(product: $product) {
        product { id handle variants(first: 5) { nodes { id title inventoryItem { id } } } }
        userErrors { field message }
      }
    }`,
    {
      product: {
        title: "TEST RETOURS - ne pas acheter",
        vendor: "Resell Lausanne",
        productType: "Test",
        status: "ACTIVE",
        tags: [TAG],
        productOptions: [{ name: "Taille", values: SIZES.map((name) => ({ name })) }],
      },
    }
  );
  assertNoErrors("productCreate", created.productCreate.userErrors);
  const product = created.productCreate.product!;
  console.log("product", product.id, product.handle, product.variants.nodes.map((v) => v.title));

  // productCreate with options makes the first value only; add the missing sizes.
  let variants = product.variants.nodes;
  const missing = SIZES.filter((size) => !variants.some((v) => v.title === size));
  if (missing.length) {
    const added = await gql<{
      productVariantsBulkCreate: {
        productVariants?: Array<{ id: string; title: string; inventoryItem: { id: string } }> | null;
        userErrors: UserError[];
      };
    }>(
      `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkCreate(productId: $productId, variants: $variants) {
          productVariants { id title inventoryItem { id } }
          userErrors { field message }
        }
      }`,
      {
        productId: product.id,
        variants: missing.map((size) => ({ optionValues: [{ optionName: "Taille", name: size }], price: "1.00" })),
      }
    );
    assertNoErrors("productVariantsBulkCreate", added.productVariantsBulkCreate.userErrors);
    variants = [...variants, ...(added.productVariantsBulkCreate.productVariants ?? [])];
  }

  // Price 1.00, SKU, tracked.
  const updated = await gql<{ productVariantsBulkUpdate: { userErrors: UserError[] } }>(
    `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        userErrors { field message }
      }
    }`,
    {
      productId: product.id,
      variants: variants.map((v) => ({
        id: v.id,
        price: "1.00",
        inventoryItem: { sku: `TEST-RETOURS-${v.title}`, tracked: true },
      })),
    }
  );
  assertNoErrors("productVariantsBulkUpdate", updated.productVariantsBulkUpdate.userErrors);

  for (const v of variants) {
    const activated = await gql<{ inventoryActivate: { userErrors: UserError[] } }>(
      `mutation($itemId: ID!, $locationId: ID!) {
        inventoryActivate(inventoryItemId: $itemId, locationId: $locationId) @idempotent(key: "${crypto.randomUUID()}") { userErrors { field message } }
      }`,
      { itemId: v.inventoryItem.id, locationId: location.id }
    );
    // Already active at the location is fine.
    if (activated.inventoryActivate.userErrors.length) console.log("inventoryActivate", activated.inventoryActivate.userErrors);
  }
  const stock = await gql<{ inventorySetQuantities: { userErrors: UserError[] } }>(
    `mutation($input: InventorySetQuantitiesInput!) {
      inventorySetQuantities(input: $input) @idempotent(key: "${crypto.randomUUID()}") { userErrors { field message } }
    }`,
    {
      input: {
        name: "available",
        reason: "correction",
        quantities: variants.map((v) => ({ inventoryItemId: v.inventoryItem.id, locationId: location.id, quantity: 5, changeFromQuantity: null })),
      },
    }
  );
  assertNoErrors("inventorySetQuantities", stock.inventorySetQuantities.userErrors);

  const pubs = await gql<{ product: { resourcePublicationsCount: { count: number } } }>(
    `query($id: ID!) { product(id: $id) { resourcePublicationsCount { count } } }`,
    { id: product.id }
  );
  console.log("published on channels:", pubs.product.resourcePublicationsCount.count);

  const orderedVariants = SIZES.slice(0, PAIRS).map((size) => variants.find((v) => v.title === size)!);
  // orderCreate (write_orders): the app has no draft-order scope. Paid by a manual transaction, no e-mail.
  const placed = await gql<{
    orderCreate: { order?: { id: string; name: string } | null; userErrors: UserError[] };
  }>(
    `mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
      orderCreate(order: $order, options: $options) { order { id name } userErrors { field message } }
    }`,
    {
      order: {
        email: EMAIL,
        currency: "CHF",
        // Like real web orders (TTC prices). Without it Shopify adds VAT on top of exchange lines.
        taxesIncluded: true,
        tags: [TAG],
        note: "Commande de test du portail retours. A annuler apres les essais.",
        lineItems: orderedVariants.map((v) => ({ variantId: v.id, quantity: 1 })),
        financialStatus: "PAID",
        transactions: [
          { kind: "SALE", status: "SUCCESS", gateway: "manual", amountSet: { shopMoney: { amount: String(PAIRS) + ".00", currencyCode: "CHF" } } },
        ],
        shippingAddress: {
          firstName: "Test",
          lastName: "Retours",
          address1: "Rue de Test 1",
          city: COUNTRY === "CH" ? "Lausanne" : "Paris",
          zip: COUNTRY === "CH" ? "1003" : "75001",
          countryCode: COUNTRY,
        },
      },
      options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: "DECREMENT_IGNORING_POLICY" },
    }
  );
  assertNoErrors("orderCreate", placed.orderCreate.userErrors);
  const order = placed.orderCreate.order!;
  console.log("order", order.name, order.id);

  // Fulfil it (no e-mail), then mark delivered so the SAV file shows a delivery date.
  await new Promise((r) => setTimeout(r, 3000));
  const fos = await gql<{ order: { fulfillmentOrders: { nodes: Array<{ id: string; status: string }> } } }>(
    `query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 5) { nodes { id status } } } }`,
    { id: order.id }
  );
  const fo = fos.order.fulfillmentOrders.nodes[0];
  if (!fo) throw new Error("No fulfillment order on the test order");
  const ful = await gql<{
    fulfillmentCreate: { fulfillment?: { id: string } | null; userErrors: UserError[] };
  }>(
    `mutation($fulfillment: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $fulfillment) { fulfillment { id } userErrors { field message } }
    }`,
    { fulfillment: { notifyCustomer: false, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id }] } }
  );
  assertNoErrors("fulfillmentCreate", ful.fulfillmentCreate.userErrors);
  const fulfillmentId = ful.fulfillmentCreate.fulfillment!.id;
  try {
    const ev = await gql<{ fulfillmentEventCreate: { userErrors: UserError[] } }>(
      `mutation($e: FulfillmentEventInput!) {
        fulfillmentEventCreate(fulfillmentEvent: $e) { userErrors { field message } }
      }`,
      { e: { fulfillmentId, status: "DELIVERED" } }
    );
    if (ev.fulfillmentEventCreate.userErrors.length) console.log("delivered event", ev.fulfillmentEventCreate.userErrors);
  } catch (e) {
    console.log("delivered event skipped:", e instanceof Error ? e.message : e);
  }

  console.log("\nTEST ORDER READY");
  console.log("  order number:", order.name);
  console.log("  e-mail:      ", EMAIL);
  console.log(`  pairs:        ${orderedVariants.map((v) => v.title).join(", ")} (sizes ${SIZES.join("/")}, stock 5 each, CHF 1.00 each)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
