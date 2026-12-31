import { createHash } from "node:crypto";
import { NOT_LUXE_COLLECTION } from "@/luxe/promos";

/**
 * The 10 % apology code of an automatic refund: one per pair, the same code whatever the number of tries (made
 * from the pair's id), single use, valid 6 months, on the whole shop but the Luxe pieces (luxe/promos.ts).
 */

export const APOLOGY_PERCENT = 10;
export const APOLOGY_VALID_DAYS = 183;

/** Pure: the code of a pair, e.g. EXCUSE-7K3QF9TA. No 0/O/1/I to read it without doubt. */
export function apologyCode(unitId: string): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = createHash("sha256").update(`unbuyable:${unitId}`).digest();
  let out = "";
  for (let i = 0; i < 8; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return `EXCUSE-${out}`;
}

type Gql = <T>(query: string, variables: Record<string, unknown>, options?: { estimatedQueryCost?: number; maxAttempts?: number }) => Promise<{ data?: T | null; errors?: { message: string }[] | null }>;

const CREATE = /* GraphQL */ `
mutation ApologyCode($d: DiscountCodeBasicInput!) {
  discountCodeBasicCreate(basicCodeDiscount: $d) {
    codeDiscountNode { id }
    userErrors { field message code }
  }
}`;

const FIND = /* GraphQL */ `
query ApologyCodeFind($code: String!) { codeDiscountNodeByCode(code: $code) { id } }`;

/** Pure: the discount the shop creates. */
export function apologyDiscountInput(code: string, orderName: string, now: Date) {
  return {
    title: `Excuses ${orderName} (paire introuvable)`,
    code,
    startsAt: now.toISOString(),
    endsAt: new Date(now.getTime() + APOLOGY_VALID_DAYS * 86_400_000).toISOString(),
    usageLimit: 1,
    appliesOncePerCustomer: true,
    context: { all: "ALL" },
    customerGets: { value: { percentage: APOLOGY_PERCENT / 100 }, items: { collections: { add: [NOT_LUXE_COLLECTION] } } },
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
  };
}

/** Creates the pair's code in the shop, or finds it when an earlier try already did. Throws when neither works. */
export async function ensureApologyCode(gql: Gql, unitId: string, orderName: string, now: Date = new Date()): Promise<string> {
  const code = apologyCode(unitId);
  const found = await gql<{ codeDiscountNodeByCode: { id: string } | null }>(FIND, { code }, { estimatedQueryCost: 5, maxAttempts: 2 });
  if (found.data?.codeDiscountNodeByCode?.id) return code;
  const r = await gql<{ discountCodeBasicCreate: { codeDiscountNode: { id: string } | null; userErrors: { message: string }[] } | null }>(
    CREATE,
    { d: apologyDiscountInput(code, orderName, now) },
    { estimatedQueryCost: 20, maxAttempts: 1 }
  );
  const errs = [...(r.errors ?? []), ...(r.data?.discountCodeBasicCreate?.userErrors ?? [])];
  if (r.data?.discountCodeBasicCreate?.codeDiscountNode?.id && errs.length === 0) return code;
  throw new Error(`code promo non créé : ${errs.map((e) => e.message).join(" ; ") || "réponse vide"}`);
}
