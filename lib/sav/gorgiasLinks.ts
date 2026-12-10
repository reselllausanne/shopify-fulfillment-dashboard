import { prisma } from "@/app/lib/prisma";
import { isGorgiasConfigured, searchTicketsByEmail } from "./gorgias";
import { normalizeOrderName } from "./orderFacts";
import type { SavTaskRow } from "./tasks";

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
 * For each task, the Gorgias ticket of the order's customer when there is one: `{ [taskId]: url }`. Bounded
 * (a few network calls at most, one per distinct e-mail); nothing when Gorgias is not configured; a failure
 * on one customer skips that task only.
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
        searchTicketsByEmail(email).then((r) => (r.ok && r.data[0] ? r.data[0].url : null))
      );
    }
    const url = await byEmail.get(email)!;
    if (url) out[t.id] = url;
  }
  return out;
}
