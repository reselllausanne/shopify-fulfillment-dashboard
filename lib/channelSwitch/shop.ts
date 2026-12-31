import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import type { PageFacts } from "./products";

/** The pages of the site, as Shopify says them now, and the one thing this module changes there: draft or active. */
export type ChannelShop = {
  readPages(ids: string[]): Promise<(PageFacts & { title: string; vendor: string; productType: string })[]>;
  setStatus(id: string, status: "ACTIVE" | "DRAFT"): Promise<void>;
};

const READ = /* GraphQL */ `
query ChannelSwitchPages($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id title vendor productType status onlineStoreUrl } } }
`;
const SET = /* GraphQL */ `
mutation ChannelSwitchStatus($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id status } userErrors { message } } }
`;

const fail = (errors: { message: string }[] | undefined) => {
  if (errors?.length) throw new Error(`Shopify : ${errors.map((e) => e.message).join("; ")}`);
};

export function realChannelShop(): ChannelShop {
  return {
    async readPages(ids) {
      const out: Awaited<ReturnType<ChannelShop["readPages"]>> = [];
      for (let i = 0; i < ids.length; i += 100) {
        const r = await shopifyGraphQL<{ nodes: ({ id?: string; title: string; vendor: string; productType: string; status: string; onlineStoreUrl: string | null } | null)[] }>(READ, { ids: ids.slice(i, i + 100) });
        fail(r.errors);
        for (const n of r.data?.nodes ?? []) if (n?.id) out.push({ id: n.id, title: n.title, vendor: n.vendor, productType: n.productType, status: n.status, url: n.onlineStoreUrl });
      }
      return out;
    },
    async setStatus(id, status) {
      const r = await shopifyGraphQL<{ productUpdate: { product: { status: string } | null; userErrors: { message: string }[] } }>(SET, { product: { id, status } });
      fail(r.errors);
      fail(r.data?.productUpdate?.userErrors);
      if (r.data?.productUpdate?.product?.status !== status) throw new Error("Shopify n'a pas changé l'état de la page.");
    },
  };
}
