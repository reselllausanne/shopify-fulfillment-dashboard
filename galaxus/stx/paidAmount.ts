import { stockxAllInChf } from "@/app/lib/stockxAllIn";

/**
 * StockX's buying list gives the ask for recent buys (a whole number of francs), without processing and
 * shipping. The amount really paid is only on the order page (payment.settledAmount). Recording the ask as
 * the cost overstated the margin (Oct. 2026: 247 Galaxus pairs, about 7'000 CHF).
 */
export type PaidAmountSource = "settled" | "list" | "estimated";
export type PaidAmount = { amount: number; currency: string | null; source: PaidAmountSource };

function positive(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** All-in totals carry centimes; a whole amount is the bare ask. */
export function isBareStockxAsk(amount: unknown): boolean {
  const n = positive(amount);
  return n != null && Number.isInteger(n);
}

/** Cost from the list alone: a bare CHF ask gets the measured fees, an all-in total stays as is. */
export function paidAmountFromList(amount: unknown, currency?: string | null): PaidAmount | null {
  const n = positive(amount);
  if (n == null) return null;
  const cur = String(currency ?? "").trim().toUpperCase() || null;
  if (isBareStockxAsk(n) && (cur == null || cur === "CHF")) {
    return { amount: stockxAllInChf(n), currency: cur, source: "estimated" };
  }
  return { amount: n, currency: cur, source: "list" };
}

type OrderDetails = { order?: any | null } | null | undefined;

/**
 * Amount really paid for a buy found in the list. Asks StockX for the order only when the list gives the bare
 * ask (one call per new link), then falls back on the estimate. Never throws.
 */
export async function resolvePaidAmount(
  node: {
    chainId?: string | null;
    orderId?: string | null;
    amount?: unknown;
    currencyCode?: string | null;
  },
  fetchDetails: ((params: { chainId: string; orderId: string }) => Promise<OrderDetails>) | null,
  timeoutMs = 15_000
): Promise<PaidAmount | null> {
  const fromList = paidAmountFromList(node.amount, node.currencyCode);
  if (fromList?.source === "list") return fromList;

  const chainId = String(node.chainId ?? "").trim();
  const orderId = String(node.orderId ?? "").trim();
  if (!fetchDetails || !chainId || !orderId) return fromList;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const details = await Promise.race([
      fetchDetails({ chainId, orderId }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    const settled = details?.order?.payment?.settledAmount;
    const amount = positive(settled?.value);
    if (amount != null) {
      return {
        amount,
        currency: String(settled?.currency ?? node.currencyCode ?? "").trim().toUpperCase() || null,
        source: "settled",
      };
    }
  } catch {
    // Blocked or rate-limited: keep the estimate, the linked-unit refresh writes the settled amount later.
  } finally {
    if (timer) clearTimeout(timer);
  }
  return fromList;
}
