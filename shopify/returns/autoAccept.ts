import {
  acceptRequestedShopifyReturn,
  listRequestedShopifyReturns,
  type RequestedShopifyReturn,
} from "@/shopify/returns/requestedReturns";

/**
 * Customer return requests made on the shop (Shopify status REQUESTED) are accepted by themselves, from inside
 * the background worker (scripts/workers/opsBackgroundWorker.ts): approve on Shopify, Swiss Post return label,
 * reverse delivery (Shopify e-mails the label to the customer), row in marketplace_returns. Same path as the
 * old « Accepter » button on /decathlon/returns, which stays as a fallback.
 *
 *   RETURNS_AUTO_ACCEPT=0                 switch it off (on by default)
 *   RETURNS_AUTO_ACCEPT_MAX_AGE_DAYS=30   older requests are left for a person (stale, likely forgotten)
 *   RETURNS_PUBLIC_BASE_URL               public origin Shopify fetches the label from (required)
 */

export const DEFAULT_MAX_AGE_DAYS = 30;
/** A request that failed this many times in this process is left alone until the next restart. */
export const MAX_ATTEMPTS = 3;

/** Pure: the requests to accept now. Not yet in our base, recent enough, not given up on. */
export function pickReturnsToAccept(
  requested: Pick<RequestedShopifyReturn, "returnId" | "createdAt" | "alreadyTracked" | "status">[],
  now: Date,
  maxAgeDays: number,
  attempts: ReadonlyMap<string, number>
): { accept: string[]; tooOld: string[] } {
  const accept: string[] = [];
  const tooOld: string[] = [];
  const oldest = now.getTime() - maxAgeDays * 86_400_000;
  for (const r of requested) {
    if (r.alreadyTracked || String(r.status).toUpperCase() !== "REQUESTED") continue;
    if ((attempts.get(r.returnId) ?? 0) >= MAX_ATTEMPTS) continue;
    const created = r.createdAt ? Date.parse(r.createdAt) : NaN;
    if (!Number.isFinite(created) || created < oldest) {
      tooOld.push(r.returnId);
      continue;
    }
    accept.push(r.returnId);
  }
  return { accept, tooOld };
}

export type AutoAcceptPass = { seen: number; accepted: string[]; failed: { returnId: string; error: string }[]; tooOld: string[] };

export async function runReturnsAutoAcceptPass(opts: {
  now?: Date;
  maxAgeDays?: number;
  publicBaseUrl: string;
  attempts: Map<string, number>;
}): Promise<AutoAcceptPass> {
  const now = opts.now ?? new Date();
  const { returns } = await listRequestedShopifyReturns({ limit: 25 });
  const { accept, tooOld } = pickReturnsToAccept(returns, now, opts.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS, opts.attempts);
  const accepted: string[] = [];
  const failed: { returnId: string; error: string }[] = [];
  for (const returnId of accept) {
    try {
      const r = await acceptRequestedShopifyReturn(returnId, { publicBaseUrl: opts.publicBaseUrl });
      accepted.push(r.name || returnId);
    } catch (error) {
      opts.attempts.set(returnId, (opts.attempts.get(returnId) ?? 0) + 1);
      failed.push({ returnId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { seen: returns.length, accepted, failed, tooOld };
}

export function startReturnsAutoAcceptLoop(): void {
  if (process.env.RETURNS_AUTO_ACCEPT === "0") {
    console.info("[returns-auto-accept] off (RETURNS_AUTO_ACCEPT=0)");
    return;
  }
  const publicBaseUrl = String(process.env.RETURNS_PUBLIC_BASE_URL || "").trim();
  if (!publicBaseUrl) {
    console.warn("[returns-auto-accept] off: RETURNS_PUBLIC_BASE_URL missing (Shopify needs it to fetch the label)");
    return;
  }
  const maxAgeDays = Math.max(Number(process.env.RETURNS_AUTO_ACCEPT_MAX_AGE_DAYS) || DEFAULT_MAX_AGE_DAYS, 1);
  const tickMs = 15 * 60_000;
  const attempts = new Map<string, number>();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const p = await runReturnsAutoAcceptPass({ publicBaseUrl, maxAgeDays, attempts });
      if (p.accepted.length || p.failed.length) {
        console.info("[returns-auto-accept] pass", {
          seen: p.seen,
          accepted: p.accepted,
          failed: p.failed,
          tooOld: p.tooOld.length,
        });
      }
    } catch (err) {
      console.error("[returns-auto-accept] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), tickMs).unref?.();
    }
  };
  console.info("[returns-auto-accept] loop start", { everyMin: 15, maxAgeDays });
  setTimeout(() => void tick(), 120_000).unref?.();
}
