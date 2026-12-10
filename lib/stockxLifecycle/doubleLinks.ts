/**
 * One StockX order must back ONE sale. When the same number sits on several sales (Shopify OrderMatch,
 * Galaxus match, Decathlon match), pick the link that really is the buyer's and mark the others "to buy".
 *
 * Pure: no I/O. The report script (`scripts/stockx-double-links-report.ts`) reads the three tables, calls
 * `findDoubleLinks`, and with --apply releases each loser through `markTerminal` (lib/stockxBuyer/refundWatch.ts),
 * the function the refund / cancel path uses, so the buyer sees the line again.
 */
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/terminalStatus";

export type DoubleLinkChannel = "shopify" | "galaxus" | "decathlon";

export type StockxLinkRow = {
  channel: DoubleLinkChannel;
  id: string;
  stockxOrderNumber: string;
  createdAt: Date;
  matchType: string | null;
  stockxStatus: string | null;
  /** Human reference of the sale line (order name / ref + line). */
  saleRef: string;
  /** Galaxus order REFERENCE (a StxPurchaseUnit stores the reference in its galaxusOrderId, not the DB id); null elsewhere. */
  galaxusOrderRef?: string | null;
  saleSku?: string | null;
  saleSize?: string | null;
  stockxSku?: string | null;
  stockxSize?: string | null;
};

/** Link types written by the buyer itself right after a purchase (it knows the exact line). */
const BUYER_MATCH_TYPES = new Set(["STOCKX_AUTO_CHECKOUT", "STOCKX_CANCEL_REBUY"]);

export function isBuyerLink(row: Pick<StockxLinkRow, "matchType">): boolean {
  return BUYER_MATCH_TYPES.has(String(row.matchType ?? "").trim().toUpperCase());
}

const norm = (v: string | null | undefined) =>
  String(v ?? "")
    .toLowerCase()
    .replace(/^eu\s*/, "")
    .replace(/[^a-z0-9.]+/g, "");

/** True when the buy's size and style match the sale line (a missing side does not contradict). */
export function isExactLine(row: StockxLinkRow): boolean {
  const sizeOk = !norm(row.saleSize) || !norm(row.stockxSize) || norm(row.saleSize) === norm(row.stockxSize);
  const skuOk = !norm(row.saleSku) || !norm(row.stockxSku) || norm(row.saleSku).startsWith(norm(row.stockxSku)) || norm(row.stockxSku).startsWith(norm(row.saleSku));
  return sizeOk && skuOk;
}

export type DoubleLinkGroup = {
  stockxOrderNumber: string;
  links: StockxLinkRow[];
  /** The link that keeps the buy. Null = no safe automatic choice. */
  winner: StockxLinkRow | null;
  /** Live links that lose and go back to "to buy". */
  losers: StockxLinkRow[];
  /** Links already cancelled / refunded: nothing to do. */
  alreadyReleased: StockxLinkRow[];
  /** "buyer": winner is the earliest exact-line link made by the buyer; "none": needs a human. */
  confidence: "buyer" | "none";
  reason: string;
};

const byCreated = (a: StockxLinkRow, b: StockxLinkRow) => a.createdAt.getTime() - b.createdAt.getTime();

export function proposeWinner(links: StockxLinkRow[]): Pick<DoubleLinkGroup, "winner" | "losers" | "alreadyReleased" | "confidence" | "reason"> {
  const live = links.filter((l) => !isTerminalStockxBuyStatus(l.stockxStatus));
  const alreadyReleased = links.filter((l) => isTerminalStockxBuyStatus(l.stockxStatus));
  if (live.length <= 1) {
    return { winner: live[0] ?? null, losers: [], alreadyReleased, confidence: "buyer", reason: "only one live link left" };
  }
  const buyer = live.filter((l) => isBuyerLink(l) && isExactLine(l)).sort(byCreated);
  if (!buyer.length) {
    return { winner: null, losers: [], alreadyReleased, confidence: "none", reason: "no buyer-made exact-line link: decide by hand" };
  }
  const winner = buyer[0]!;
  return {
    winner,
    losers: live.filter((l) => l !== winner),
    alreadyReleased,
    confidence: "buyer",
    reason: `earliest buyer-made exact-line link (${winner.channel} ${winner.saleRef})`,
  };
}

/** Group links by StockX number; keep numbers carried by more than one sale. Real StockX numbers only. */
export function findDoubleLinks(rows: StockxLinkRow[]): DoubleLinkGroup[] {
  const byNumber = new Map<string, StockxLinkRow[]>();
  for (const row of rows) {
    const num = String(row.stockxOrderNumber ?? "").trim().toUpperCase();
    if (!/^0\d/.test(num)) continue;
    const list = byNumber.get(num) ?? [];
    list.push(row);
    byNumber.set(num, list);
  }
  const out: DoubleLinkGroup[] = [];
  for (const [num, links] of byNumber) {
    if (links.length < 2) continue;
    out.push({ stockxOrderNumber: num, links: [...links].sort(byCreated), ...proposeWinner(links) });
  }
  return out.sort((a, b) => a.stockxOrderNumber.localeCompare(b.stockxOrderNumber));
}
