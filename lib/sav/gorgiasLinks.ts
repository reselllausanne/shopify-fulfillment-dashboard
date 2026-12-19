import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { gorgiasReadCache, isGorgiasConfigured, searchTicketsByEmail } from "./gorgias";
import { normalizeOrderName } from "./orderFacts";
import type { SavTaskRow } from "./tasks";

/** A ticket on the app's Gorgias page: the team reads and answers it there, the page links on to Gorgias. */
export const savGorgiasTicketHref = (ticketId: number): string => `/sav/gorgias?ticket=${ticketId}`;

/**
 * The customer's e-mail for an order, from our own order tables (never guessed): Shopify from the matched lines
 * (OrderMatch), Galaxus and Decathlon from their order copies. Null when no table has it.
 */
export async function customerEmailForOrder(channel: string | null | undefined, orderRef: string | null | undefined): Promise<string | null> {
  const ref = String(orderRef ?? "").trim();
  if (!ref) return null;
  const ch = String(channel ?? "SHOPIFY").toUpperCase();
  const valid = (v: string | null | undefined) => {
    const e = String(v ?? "").trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
  };
  if (ch.startsWith("SHOPIFY")) {
    const alts = [...new Set([ref, normalizeOrderName(ref) ?? ref, ref.replace(/^#/, "")])];
    const m = await prisma.orderMatch.findFirst({ where: { shopifyOrderName: { in: alts }, shopifyCustomerEmail: { not: null } }, select: { shopifyCustomerEmail: true }, orderBy: { shopifyCreatedAt: "desc" } });
    return valid(m?.shopifyCustomerEmail);
  }
  if (ch.startsWith("GALAXUS")) {
    const o = await prisma.galaxusOrder.findFirst({ where: { OR: [{ orderNumber: ref }, { galaxusOrderId: ref }] }, select: { customerEmail: true, recipientEmail: true } });
    return valid(o?.customerEmail) ?? valid(o?.recipientEmail);
  }
  if (ch === "DECATHLON") {
    const o = await prisma.decathlonOrder.findFirst({ where: { OR: [{ orderNumber: ref }, { orderId: ref }] }, select: { customerEmail: true, recipientEmail: true } });
    return valid(o?.customerEmail) ?? valid(o?.recipientEmail);
  }
  return null;
}

/**
 * The customer's e-mail as the shop has it, for a Shopify order our tables do not link to a customer (orders served
 * from our own stock have no OrderMatch: 19 of 35 late orders on 2026-12-15). One read query; null when not found.
 */
export async function shopifyOrderEmail(orderName: string | null | undefined): Promise<string | null> {
  const name = normalizeOrderName(String(orderName ?? "").trim());
  if (!name) return null;
  const { data } = await shopifyGraphQL<{ orders: { nodes: { email: string | null }[] } }>(
    `query($q: String!) { orders(first: 1, query: $q) { nodes { email } } }`,
    { q: `name:${name}` },
    { estimatedQueryCost: 5, maxAttempts: 2 },
  );
  const e = String(data?.orders?.nodes?.[0]?.email ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/**
 * For each task, the Gorgias ticket of the order's customer when there is one, as a link to the app's Gorgias page:
 * `{ [taskId]: "/sav/gorgias?ticket=…" }`. Bounded (a few network calls at most, one search per distinct e-mail,
 * answered from the screens' memory for a minute); nothing when Gorgias is not configured; a failure on one customer
 * skips that task only.
 */
export async function gorgiasLinksForTasks(tasks: SavTaskRow[], opts: { max?: number } = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!isGorgiasConfigured()) return out;
  const max = Math.min(Math.max(opts.max ?? 10, 0), 30);
  const byEmail = new Map<string, Promise<string | null>>();
  let looked = 0;
  for (const t of tasks) {
    if (looked >= max) break;
    const email = await customerEmailForOrder(t.channel, t.orderRef ?? t.orderName).catch(() => null);
    if (!email) continue;
    if (!byEmail.has(email)) {
      looked++;
      byEmail.set(
        email,
        searchTicketsByEmail(email, { cache: gorgiasReadCache }).then((r) => (r.ok && r.data[0] ? savGorgiasTicketHref(r.data[0].id) : null))
      );
    }
    const url = await byEmail.get(email)!;
    if (url) out[t.id] = url;
  }
  return out;
}
