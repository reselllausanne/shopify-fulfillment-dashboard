/**
 * Order page for a partner shop (/pro): he searches the shop catalogue and sends orders or price offers, which land
 * as Shopify DRAFT orders that Théo accepts by hand. Access = secret link (?k=PRO_ORDER_KEY), no account.
 */
import { createHash, timingSafeEqual } from "crypto";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { normalizeCatalogQuery } from "@/shopify/returns/shopCatalogSearch";

export const PRO_DISCOUNT_PERCENT = 10;
export const MAX_LINES = 50;

export function proPrice(unitPrice: number): number {
  return Math.round(unitPrice * (100 - PRO_DISCOUNT_PERCENT)) / 100;
}

const PAGE_SIZE = 48;
/** « Voir plus » after the best matches: the same search again, page by page from the newest (relevance cannot page). */
const ALL = "all";
/** A reference typed or pasted (FQ8138-001, 1201A019-108, M2002RDA), not a model name such as GT-2160. */
const REFERENCE = /^(?:[a-z0-9]{5,}-\d{3}|(?=.*\d)(?=.*[a-z])[a-z0-9]{7,})$/;

/** The whole shop (published, in stock). Every typed word must be in the title; Shopify query syntax is stripped. */
export function catalogQuery(typed: string): { query: string; searching: boolean } {
  const terms = normalizeCatalogQuery(typed)
    .replace(/[:()"'*\\<>=&|\/,+]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^-+|-+$/g, ""))
    .filter((t) => t && t !== "x")
    // A bare number stays exact, or « jordan 4 » would also bring every Jordan 40 to 49.
    .map((t) => (REFERENCE.test(t) ? `sku:${t}*` : /^\d{1,2}$/.test(t) ? `title:${t}` : `title:${t}*`));
  return { query: ["status:active", "published_status:published", "inventory_total:>0", ...terms].join(" "), searching: terms.length > 0 };
}

export async function searchProCatalog(typed: string, after: string | null) {
  const { query, searching } = catalogQuery(typed);
  const best = searching && !after;
  const res = await shopifyGraphQL<{
    products: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{ handle: string; title: string; featuredImage: { url: string } | null; priceRangeV2: { minVariantPrice: { amount: string } } }>;
    };
  }>(
    `query ProCatalog($query: String!, $after: String, $first: Int!, $sortKey: ProductSortKeys!, $reverse: Boolean!) {
      products(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
        pageInfo { hasNextPage endCursor }
        nodes { handle title featuredImage { url(transform: { maxWidth: 400 }) } priceRangeV2 { minVariantPrice { amount } } }
      }
    }`,
    { query, after: after === ALL ? null : after, first: PAGE_SIZE, sortKey: best ? "RELEVANCE" : "PUBLISHED_AT", reverse: !best },
    { bypassQueue: true, maxAttempts: 3 }
  );
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  const { nodes, pageInfo } = res.data.products;
  const next = best ? (nodes.length === PAGE_SIZE ? ALL : null) : pageInfo.hasNextPage ? pageInfo.endCursor : null;
  return {
    products: nodes.map((n) => ({ handle: n.handle, title: n.title, imageUrl: n.featuredImage?.url ?? null, price: Number(n.priceRangeV2.minVariantPrice.amount) })),
    next,
  };
}

/** False when PRO_ORDER_KEY is unset: the page is then closed to everyone. */
export function isProKey(provided: string | null): boolean {
  const expected = String(process.env.PRO_ORDER_KEY ?? "").trim();
  if (!expected || !provided) return false;
  const hash = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(hash(expected), hash(provided.trim()));
}

export type ProLine = { variantId: string; quantity: number; offer: number | null };
export type ProOrder = {
  customerName: string;
  phone: string;
  email: string;
  street: string;
  zip: string;
  city: string;
  note: string;
  lines: ProLine[];
};

export class ProOrderError extends Error {}

const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);

export function parseProOrder(body: any): ProOrder {
  const customerName = text(body?.customerName, 100);
  if (!customerName) throw new ProOrderError("Indiquez le nom du client.");
  const raw = Array.isArray(body?.lines) ? body.lines : [];
  if (!raw.length) throw new ProOrderError("Ajoutez au moins une paire.");
  const lines: ProLine[] = raw.map((l: any) => {
    const variantId = text(l?.variantId, 80);
    const quantity = Number(l?.quantity);
    const offer = l?.offer == null || l.offer === "" ? null : Number(l.offer);
    if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(variantId)) throw new ProOrderError("Article invalide.");
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new ProOrderError("Quantité invalide.");
    if (offer != null && !(offer > 0)) throw new ProOrderError("Prix proposé invalide.");
    return { variantId, quantity, offer };
  });
  if (lines.reduce((n, l) => n + l.quantity, 0) > MAX_LINES) throw new ProOrderError(`Maximum ${MAX_LINES} paires par envoi.`);
  return {
    customerName,
    phone: text(body?.phone, 40),
    email: text(body?.email, 120),
    street: text(body?.street, 120),
    zip: text(body?.zip, 12),
    city: text(body?.city, 60),
    note: text(body?.note, 500),
    lines,
  };
}

export type ProVariant = { title: string; price: number; available: boolean };

/**
 * Draft input. The shop sells at the site price (or at the price it proposes for its customer) and keeps
 * PRO_DISCOUNT_PERCENT: the draft totals what it owes us. One Shopify line per pair, so a fixed discount is
 * unambiguously per pair. Prices come from Shopify, never from the browser. The customer's email stays in the note
 * only: on the draft it would let Shopify write to the shop's customer with the shop's purchase price.
 */
export function buildDraftInput(order: ProOrder, variants: Map<string, ProVariant>) {
  const offers: string[] = [];
  let sale = 0;
  let due = 0;
  const lineItems = order.lines.flatMap((line) => {
    const v = variants.get(line.variantId);
    if (!v || !v.available) throw new ProOrderError(`Plus disponible : ${v?.title ?? "un article"}. Retirez-le et renvoyez.`);
    const offer = line.offer != null && line.offer < v.price ? line.offer : null;
    if (offer != null) offers.push(`${line.quantity}× ${v.title} : propose CHF ${offer} au client (site CHF ${v.price})`);
    sale += (offer ?? v.price) * line.quantity;
    due += proPrice(offer ?? v.price) * line.quantity;
    const appliedDiscount =
      offer != null
        ? { title: "Prix proposé, part shop déduite", valueType: "FIXED_AMOUNT", value: Math.round((v.price - proPrice(offer)) * 100) / 100 }
        : { title: `Part shop ${PRO_DISCOUNT_PERCENT} %`, valueType: "PERCENTAGE", value: PRO_DISCOUNT_PERCENT };
    return Array.from({ length: line.quantity }, () => ({ variantId: line.variantId, quantity: 1, appliedDiscount }));
  });
  const note = [
    offers.length ? "OFFRE DE PRIX À VALIDER" : "COMMANDE SHOP (à valider)",
    `Client : ${order.customerName}`,
    order.phone && `Tél : ${order.phone}`,
    order.email && `E-mail : ${order.email}`,
    (order.street || order.city) && `Adresse : ${[order.street, `${order.zip} ${order.city}`.trim()].filter(Boolean).join(", ")}`,
    order.note && `Remarque : ${order.note}`,
    ...offers,
    `Prix client CHF ${sale.toFixed(2)} · part shop CHF ${(sale - due).toFixed(2)} · à nous CHF ${due.toFixed(2)}`,
  ]
    .filter(Boolean)
    .join("\n");
  const [firstName, ...rest] = order.customerName.split(/\s+/);
  return {
    note,
    tags: offers.length ? ["pro-shop", "offre"] : ["pro-shop"],
    lineItems,
    ...(order.street && order.city
      ? {
          shippingAddress: {
            firstName,
            lastName: rest.join(" ") || firstName,
            address1: order.street,
            zip: order.zip,
            city: order.city,
            countryCode: "CH",
            phone: order.phone || undefined,
          },
        }
      : {}),
  };
}

export async function createProDraft(order: ProOrder): Promise<string> {
  const ids = [...new Set(order.lines.map((l) => l.variantId))];
  const found = await shopifyGraphQL<{
    nodes: Array<{ id: string; displayName: string; price: string; availableForSale: boolean; product: { status: string } } | null>;
  }>(`query ProVariants($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id displayName price availableForSale product { status } } } }`, { ids });
  if (found.errors?.length) throw new Error(found.errors.map((e) => e.message).join("; "));
  const variants = new Map<string, ProVariant>();
  for (const n of found.data.nodes) {
    if (n?.id) variants.set(n.id, { title: n.displayName, price: Number(n.price), available: n.availableForSale && n.product.status === "ACTIVE" });
  }
  const created = await shopifyGraphQL<{
    draftOrderCreate: { draftOrder: { name: string } | null; userErrors: Array<{ message: string }> } | null;
  }>(`mutation ProDraft($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { name } userErrors { message } } }`, {
    input: buildDraftInput(order, variants),
  });
  const name = created.data?.draftOrderCreate?.draftOrder?.name;
  if (name) return name;
  throw new Error(
    [...(created.errors ?? []), ...(created.data?.draftOrderCreate?.userErrors ?? [])].map((e) => e.message).join("; ") || "draftOrderCreate failed"
  );
}
