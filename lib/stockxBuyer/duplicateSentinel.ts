/**
 * Duplicate-buy sentinel. Night 2026-12-10/11 the buyer paid 25 StockX orders linked to nothing
 * (8× the same Saucony EU 45 for #8099) and nobody saw it for 4 hours.
 *
 * Every few minutes the StockX buying list is read and compared with what is linked (DB links,
 * ledger numbers, numbers written in a hold note). Two or more unlinked orders of the same
 * product and size since the session start = the buyer is paying twice → halt. A single unlinked
 * order is only logged: a manual buy or a link still in progress must not stop the run.
 * An unreadable list never halts (and never proves anything).
 */
import { prisma } from "@/app/lib/prisma";
import { fetchRecentStockxBuyingOrders, type StockxBuyingNode } from "@/galaxus/stx/stockxClient";
import { readGalaxusStockxToken } from "@/lib/stockxGalaxusAuth";
import { listStockxAccountTokens } from "@/lib/stockxToken";

export const SENTINEL_EVERY_MS = Number(process.env.STOCKX_BUYER_SENTINEL_EVERY_MS || 10 * 60_000);
/** A fresh buy gets linked within seconds; give slow links (Gmail proof, heal) this long. */
export const SENTINEL_MIN_AGE_MS = 15 * 60_000;
const ORDER_NUMBER_RE = /\b0[13]-[A-Z0-9]{10}\b/g;

export type SentinelNode = Pick<StockxBuyingNode, "orderNumber" | "purchaseDate" | "creationDate" | "localizedSizeTitle" | "amount"> & {
  productVariant?: { product?: { title?: string | null; name?: string | null } | null } | null;
};

export type DuplicateGroup = { product: string; size: string; orderNumbers: string[]; chf: number };

function productOf(n: SentinelNode): string {
  return String(n.productVariant?.product?.title ?? n.productVariant?.product?.name ?? "").trim();
}

/** Pure: unlinked orders in [sinceMs, nowMs - minAgeMs], grouped by product+size, groups of 2+. */
export function findDuplicateOrphans(
  nodes: SentinelNode[],
  known: ReadonlySet<string>,
  opts: { sinceMs: number; nowMs: number; minAgeMs?: number }
): { orphans: number; groups: DuplicateGroup[] } {
  const until = opts.nowMs - (opts.minAgeMs ?? SENTINEL_MIN_AGE_MS);
  const by = new Map<string, DuplicateGroup>();
  const seen = new Set<string>();
  let orphans = 0;
  for (const n of nodes) {
    const num = String(n.orderNumber ?? "").trim();
    if (!num || seen.has(num) || known.has(num)) continue;
    seen.add(num);
    const at = Date.parse(String(n.purchaseDate ?? n.creationDate ?? ""));
    if (!Number.isFinite(at) || at < opts.sinceMs || at > until) continue;
    orphans += 1;
    const product = productOf(n);
    const size = String(n.localizedSizeTitle ?? "").trim();
    const k = `${product.toLowerCase()}|${size.toLowerCase()}`;
    const g = by.get(k) ?? { product, size, orderNumbers: [], chf: 0 };
    g.orderNumbers.push(num);
    g.chf += Number(n.amount) || 0;
    by.set(k, g);
  }
  return { orphans, groups: [...by.values()].filter((g) => g.orderNumbers.length >= 2) };
}

/** Order numbers found anywhere in ledger states (number, reason, detail: hold notes count). */
export function knownNumbersFromStates(states: Iterable<{ stockxOrderNumber?: string | null; reason?: string | null; detail?: string | null }>): Set<string> {
  const out = new Set<string>();
  for (const s of states) {
    if (s.stockxOrderNumber) out.add(s.stockxOrderNumber.trim());
    for (const m of `${s.reason ?? ""} ${s.detail ?? ""}`.match(ORDER_NUMBER_RE) ?? []) out.add(m);
  }
  return out;
}

async function readBuyingList(): Promise<SentinelNode[] | null> {
  const tokens = new Set<string>();
  const g = await readGalaxusStockxToken().catch(() => null);
  if (g) tokens.add(g);
  for (const t of await listStockxAccountTokens().catch(() => [])) tokens.add(t.token);
  if (!tokens.size) return null;
  const out: SentinelNode[] = [];
  let read = false;
  for (const token of tokens) {
    try {
      out.push(...((await fetchRecentStockxBuyingOrders(token, { state: "PENDING", first: 100, maxPages: 2 })) as SentinelNode[]));
      read = true;
    } catch {
      /* one account unreadable: the others still count */
    }
  }
  return read && out.length ? out : null;
}

async function linkedInDb(nums: string[]): Promise<Set<string>> {
  if (!nums.length) return new Set();
  const [gx, shop] = await Promise.all([
    (prisma as any).galaxusStockxMatch.findMany({ where: { stockxOrderNumber: { in: nums } }, select: { stockxOrderNumber: true } }).catch(() => null),
    (prisma as any).orderMatch.findMany({ where: { stockxOrderNumber: { in: nums } }, select: { stockxOrderNumber: true } }).catch(() => null),
  ]);
  // A DB read error must not turn linked orders into "orphans".
  if (gx == null || shop == null) throw new Error("link_lookup_failed");
  return new Set([...gx, ...shop].map((r: { stockxOrderNumber: string | null }) => String(r.stockxOrderNumber ?? "").trim()));
}

/** null = could not check (no halt). Otherwise the orphan count and the duplicate groups. */
export async function checkDuplicateOrphans(
  ledgerKnown: ReadonlySet<string>,
  sinceMs: number,
  nowMs = Date.now()
): Promise<{ orphans: number; groups: DuplicateGroup[] } | null> {
  const nodes = await readBuyingList();
  if (!nodes) return null;
  const nums = [...new Set(nodes.map((n) => String(n.orderNumber ?? "").trim()).filter(Boolean))].filter((n) => !ledgerKnown.has(n));
  let db: Set<string>;
  try {
    db = await linkedInDb(nums);
  } catch {
    return null;
  }
  const known = new Set([...ledgerKnown, ...db]);
  return findDuplicateOrphans(nodes, known, { sinceMs, nowMs });
}
