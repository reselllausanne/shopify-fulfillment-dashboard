/**
 * No promo code on Luxe pieces (Théo, 29.12). Shopify cannot exclude a product from a code, so a code « on the whole
 * shop » is moved to the collection « hors-luxe » (every product without the tag `luxe`, not published): same discount
 * on everything else. New codes (Judge.me, SMS, by hand) are caught within the hour.
 * A fixed amount from 50 CHF up is money given back to a customer (« Retours400 »), not a promo: left alone.
 */
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

export const NOT_LUXE_COLLECTION = "gid://shopify/Collection/691564773762";
export const CREDIT_FROM_CHF = 50;

type Value = { percentage?: number; amount?: { amount: string } };
export type CodeDiscount = { id: string; title: string; wholeShop: boolean; value: Value };

/** Pure: does this code have to leave the Luxe pieces out? */
export function mustLeaveLuxeOut(d: CodeDiscount): boolean {
  if (!d.wholeShop) return false;
  if (d.value.percentage != null) return true;
  return d.value.amount != null && Number(d.value.amount.amount) < CREDIT_FROM_CHF;
}

const LIST = /* GraphQL */ `
query LuxePromos($after: String) {
  codeDiscountNodes(first: 50, after: $after, query: "status:active") {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      codeDiscount {
        ... on DiscountCodeBasic {
          title
          customerGets { items { __typename } value { ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount } } } }
        }
      }
    }
  }
}`;
const MOVE = /* GraphQL */ `
mutation LuxePromoMove($id: ID!, $d: DiscountCodeBasicInput!) {
  discountCodeBasicUpdate(id: $id, basicCodeDiscount: $d) { codeDiscountNode { id } userErrors { message } }
}`;

type Page = { codeDiscountNodes: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ id: string; codeDiscount: { title?: string; customerGets?: { items: { __typename: string }; value: Value } } }> } };

export async function wholeShopPromos(): Promise<CodeDiscount[]> {
  const out: CodeDiscount[] = [];
  let after: string | null = null;
  do {
    const r: { data?: Page | null; errors?: Array<{ message: string }> } = await shopifyGraphQL<Page>(LIST, { after });
    if (r.errors?.length || !r.data) throw new Error(`codes promo : ${r.errors?.map((e) => e.message).join("; ") || "réponse vide"}`);
    for (const n of r.data.codeDiscountNodes.nodes) {
      const g = n.codeDiscount.customerGets;
      if (g) out.push({ id: n.id, title: n.codeDiscount.title ?? "", wholeShop: g.items.__typename === "AllDiscountItems", value: g.value });
    }
    after = r.data.codeDiscountNodes.pageInfo.hasNextPage ? r.data.codeDiscountNodes.pageInfo.endCursor : null;
  } while (after);
  return out.filter(mustLeaveLuxeOut);
}

export async function leaveLuxeOut(d: Pick<CodeDiscount, "id" | "title">): Promise<void> {
  const r = await shopifyGraphQL<{ discountCodeBasicUpdate: { userErrors: Array<{ message: string }> } | null }>(MOVE, { id: d.id, d: { customerGets: { items: { collections: { add: [NOT_LUXE_COLLECTION] } } } } });
  const errors = [...(r.errors ?? []), ...(r.data?.discountCodeBasicUpdate?.userErrors ?? [])];
  if (errors.length) throw new Error(`code ${d.title} : ${errors.map((e) => e.message).join("; ")}`);
}
