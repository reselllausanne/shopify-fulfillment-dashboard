/**
 * One cancel re-buy of one Shopify line runs at a time, whoever starts it.
 *
 * Three paths can re-buy a cancelled Shopify line: the ops-alerts cron (attemptCancelRebuy on a fresh alert),
 * the stale sweep (STOCKX_CANCEL_SWEEP, same function) and the supervisor rebuy queue (STOCKX_BUYER_REBUY).
 * They share no ledger, and a checkout takes minutes: two of them could both read "cancelled" and both pay.
 * The claim below is the shared lock. It is keyed like the supervisor ledger (`rebuyJobKey`: line + match +
 * the CANCELLED StockX number), so a second cancellation of the same line gets a fresh key.
 *
 * Storage: one StockxOrderAlert row (unique on scope + alertType + refKey, so the INSERT is the lock).
 *  - `inflight ...`: a checkout is running. Stale after REBUY_CLAIM_TTL_MS (crashed worker), then taken over.
 *  - `done ...`: the line was re-bought (or paid and not linked): never claimed again for this cancelled buy.
 * A checkout that bought nothing releases the claim at once, so the next path can try.
 */
import { prisma } from "@/app/lib/prisma";
import { jobKey } from "@/lib/stockxBuyer/policy";
import { rebuyJobKey } from "@/lib/stockxBuyer/rebuyWindow";
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/terminalStatus";
import { REBUY_BUSY_DETAIL, REBUY_UNAVAILABLE_DETAIL } from "@/lib/stockxBuyer/rebuyClaimDetail";

export { isRebuyClaimRefusal } from "@/lib/stockxBuyer/rebuyClaimDetail";

export const REBUY_CLAIM_TYPE = "REBUY_CLAIM";
/** A Place Order run lasts a few minutes; a claim older than this belongs to a dead worker. */
export const REBUY_CLAIM_TTL_MS = 45 * 60_000;

type ClaimMatch = {
  id: string;
  shopifyOrderName: string;
  shopifyLineItemId: string | null;
  stockxOrderNumber: string | null;
};

/** Same key as the supervisor queue job (`buildCancelRebuyJobs`). */
export function rebuyClaimKey(m: ClaimMatch): string {
  return rebuyJobKey(jobKey("shopify", { lineItemId: m.shopifyLineItemId, orderRef: m.shopifyOrderName }), m.id, m.stockxOrderNumber);
}

export type ClaimResult = "claimed" | "busy" | "error";

const where = (key: string) => ({ scope: "shopify", alertType: REBUY_CLAIM_TYPE, refKey: key });

export async function tryClaimRebuy(key: string, now = Date.now()): Promise<ClaimResult> {
  const detail = `inflight ${new Date(now).toISOString()}`;
  try {
    await prisma.stockxOrderAlert.create({ data: { ...where(key), detail, sentAt: new Date(now) } });
    return "claimed";
  } catch (e: any) {
    if (e?.code !== "P2002") {
      console.warn("[REBUY-CLAIM] claim failed (fail closed):", e?.message ?? e);
      return "error";
    }
  }
  try {
    const row = await prisma.stockxOrderAlert.findFirst({ where: where(key), select: { id: true, detail: true, sentAt: true } });
    if (!row) return "busy";
    const inflight = String(row.detail ?? "").startsWith("inflight");
    const stale = now - new Date(row.sentAt).getTime() > REBUY_CLAIM_TTL_MS;
    if (!inflight || !stale) return "busy";
    // Take over a dead claim; the compare-and-set on sentAt lets only ONE taker win.
    const taken = await prisma.stockxOrderAlert.updateMany({
      where: { id: row.id, sentAt: row.sentAt },
      data: { detail, sentAt: new Date(now) },
    });
    return taken.count === 1 ? "claimed" : "busy";
  } catch (e: any) {
    console.warn("[REBUY-CLAIM] takeover failed (fail closed):", e?.message ?? e);
    return "error";
  }
}

export async function releaseRebuyClaim(key: string): Promise<void> {
  await prisma.stockxOrderAlert.deleteMany({ where: { ...where(key), detail: { startsWith: "inflight" } } });
}

export async function markRebuyClaimDone(key: string, note: string): Promise<void> {
  await prisma.stockxOrderAlert.updateMany({ where: where(key), data: { detail: `done ${note}`.slice(0, 300) } });
}

/**
 * Run a cancel re-buy under the claim. No claim when the line has no cancelled buy to replace
 * (then the normal already-matched / first-buy rules apply, unchanged).
 */
export async function withRebuyClaim<T extends { kind: string; reason?: string | null }>(
  args: { orderName: string; lineItemId?: string | null },
  run: () => Promise<T>,
  refuse: (detail: string) => T
): Promise<T> {
  const lineItemId = String(args.lineItemId ?? "").trim();
  if (!lineItemId) return run();
  const match = await prisma.orderMatch
    .findUnique({
      where: { shopifyLineItemId: lineItemId },
      select: { id: true, shopifyOrderName: true, shopifyLineItemId: true, stockxOrderNumber: true, stockxStatus: true },
    })
    .catch(() => null);
  if (!match || !String(match.stockxOrderNumber ?? "").trim() || !isTerminalStockxBuyStatus(match.stockxStatus)) return run();
  const key = rebuyClaimKey(match);
  const claim = await tryClaimRebuy(key);
  if (claim !== "claimed") {
    console.warn(`[REBUY-CLAIM] ${args.orderName}: ${claim === "busy" ? "another re-buy is running or done" : "claim unavailable"} (${key})`);
    return refuse(`${claim === "busy" ? REBUY_BUSY_DETAIL : REBUY_UNAVAILABLE_DETAIL} ${key}`);
  }
  let keep: string | null = null;
  try {
    const res = await run();
    // Bought, or paid but not linked (link_fail): the money may be spent, never run this re-buy again.
    if (res.kind === "easy_buy") keep = "bought";
    else if (String(res.reason ?? "") === "link_fail") keep = "paid_link_fail";
    return res;
  } finally {
    await (keep ? markRebuyClaimDone(key, keep) : releaseRebuyClaim(key)).catch((e) =>
      console.warn("[REBUY-CLAIM] settle failed:", e?.message ?? e)
    );
  }
}
