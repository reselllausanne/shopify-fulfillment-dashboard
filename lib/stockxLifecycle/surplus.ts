/**
 * A StockX purchase that must not become a SECOND link of a sale that already has a live one.
 *
 * Typical case: buy A is late, then cancelled; the buyer re-buys B and links it; A finally ships anyway.
 * Linking A again would overwrite B (two pairs for one sale, one of them lost). The sale keeps B and A is
 * a SURPLUS pair: nothing is written, the caller gets a clear `surplus` result, and it is logged so ops can
 * put the pair in warehouse stock (or link it to another open sale: the auto-link sweeps pick unclaimed buys).
 *
 * No I/O except console.
 */
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/terminalStatus";

export type LinkLike = { stockxOrderNumber?: string | null; stockxStatus?: string | null } | null | undefined;

/**
 * The live StockX order number of an existing link, or null.
 * Live = a real StockX number (01-/03-...; manual / local refs are not StockX buys) whose status is not
 * cancelled / refunded. A blank or unknown status is live: never assume a buy is dead.
 */
export function liveStockxBuyOf(link: LinkLike): string | null {
  const num = String(link?.stockxOrderNumber ?? "").trim();
  if (!/^0\d/.test(num)) return null;
  return isTerminalStockxBuyStatus(link?.stockxStatus) ? null : num;
}

export type SurplusRefusal = { surplus: true; error: string };

/** Refusal for `incoming` when the sale already holds the live buy `live`. Logs once per call. */
export function surplusRefusal(args: {
  channel: "shopify" | "galaxus";
  saleRef: string;
  incoming: string;
  live: string;
}): SurplusRefusal {
  const error = `StockX ${args.incoming} is a surplus pair: ${args.saleRef} already has live buy ${args.live}`;
  console.warn(
    `[STOCKX][SURPLUS] channel=${args.channel} sale=${args.saleRef} surplus=${args.incoming} kept=${args.live} -> not linked, pair is extra stock`
  );
  return { surplus: true, error };
}
