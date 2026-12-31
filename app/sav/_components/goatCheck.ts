import type { PurchaseCost } from "@/shopify/returns/exchangeOffer";

/** The size picked, read on GOAT. `unsure`: GOAT did not answer, it may be cheaper there. */
export type GoatCheck = { cost: PurchaseCost | null; unsure: boolean };

/**
 * GOAT for the one size picked, when StockX is far too dear or has none (worthGoat). Slow at times: asked three times
 * before saying the price is not sure. Never throws; `cost` stays the StockX one when nothing could be read.
 */
export async function checkGoat(variantId: string, paid: number | null, stockx: PurchaseCost | null, wait = 1500): Promise<GoatCheck> {
  let last = stockx;
  for (let tries = 0; tries < 3; tries++) {
    if (tries) await new Promise((r) => setTimeout(r, wait));
    try {
      const res = await fetch("/api/ops/returns/replacements", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ check: variantId, paid }) });
      const d = (await res.json()) as { ok?: boolean; cost?: PurchaseCost | null; goatDown?: boolean };
      if (!res.ok || d.ok === false) continue;
      if (!d.goatDown) return { cost: d.cost ?? null, unsure: false };
      last = d.cost ?? last;
    } catch {
      // Network: tried again, then said not sure.
    }
  }
  return { cost: last, unsure: true };
}
