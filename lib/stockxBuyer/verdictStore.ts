/**
 * `BuyerLineVerdict`: one DB row per buyer decision, the single source the ops console reads
 * to say *why* a line is not bought and at *what live price* (docs/OPS-CONSOLE-SPEC.md §0.10 B).
 *
 * The buyer's own journal stays in `.data/stockx-buyer/` (ledger, night state); this is a
 * write-only mirror for humans. Rows are appended, never updated. Every call is best-effort:
 * a DB hiccup must never stop a purchase, so nothing here throws.
 *
 * Sources:
 * - `live_gate`   refused before any browser (pckt live totals per lane, CH/CHF)
 * - `checkout`    result of the page (bought / verdict / retry), Shopify and Galaxus
 * - `rebuy_sweep` a cancelled StockX buy the sweep will not rebuy, with the reason
 * - `queue_skip`  a line that never becomes a job today (no size, no slug, not StockX…)
 *
 * `queue_skip` and `rebuy_sweep` are re-evaluated every cycle for every open order, so they
 * are deduped in memory per (lineKey, reason) for 24 h; a restart writes one duplicate at most.
 */
import { prisma } from "@/app/lib/prisma";
import type { LiveLaneTotals } from "@/lib/stockxAutoCheckout/liveQuote";

export type VerdictChannel = "shopify" | "galaxus_dd" | "galaxus_wh";
export type VerdictSource = "live_gate" | "checkout" | "rebuy_sweep" | "queue_skip" | "manual";

export type VerdictInput = {
  channel: VerdictChannel;
  orderRef: string;
  lineKey: string;
  unitIndex?: number;
  status: string;
  reason?: string | null;
  detail?: string | null;
  express?: boolean;
  title?: string | null;
  sellChf?: number | null;
  liveLanes?: LiveLaneTotals | null;
  cheapestChf?: number | null;
  chosenLane?: string | null;
  pageTotalChf?: number | null;
  stockxOrderNumber?: string | null;
  source: VerdictSource;
};

const DEDUPE_MS = 24 * 3_600_000;
const DEDUPE_SOURCES: ReadonlySet<VerdictSource> = new Set(["queue_skip", "rebuy_sweep"]);
const recent = new Map<string, number>();

/** Pure: should this (lineKey, status, reason) be written again now? Exported for tests. */
export function shouldWriteVerdict(
  input: Pick<VerdictInput, "source" | "lineKey" | "status" | "reason">,
  now: number,
  seen: Map<string, number> = recent
): boolean {
  if (!DEDUPE_SOURCES.has(input.source)) return true;
  const k = `${input.lineKey}|${input.status}|${input.reason ?? ""}`;
  const last = seen.get(k);
  if (last != null && now - last < DEDUPE_MS) return false;
  seen.set(k, now);
  if (seen.size > 5000) {
    for (const [key, at] of seen) {
      if (now - at >= DEDUPE_MS) seen.delete(key);
    }
  }
  return true;
}

export function cheapestLane(lanes: LiveLaneTotals | null | undefined): { lane: string; chf: number } | null {
  if (!lanes) return null;
  let best: { lane: string; chf: number } | null = null;
  for (const [lane, chf] of Object.entries(lanes)) {
    if (typeof chf !== "number" || !Number.isFinite(chf)) continue;
    if (!best || chf < best.chf) best = { lane, chf };
  }
  return best;
}

function num(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

/** Append one verdict. Never throws; returns false when skipped or failed. */
export async function recordVerdict(input: VerdictInput, opts?: { dryRun?: boolean; now?: number }): Promise<boolean> {
  if (opts?.dryRun) return false;
  const now = opts?.now ?? Date.now();
  if (!shouldWriteVerdict(input, now)) return false;
  const best = cheapestLane(input.liveLanes);
  try {
    await prisma.buyerLineVerdict.create({
      data: {
        channel: input.channel,
        orderRef: String(input.orderRef ?? "?").slice(0, 64),
        lineKey: String(input.lineKey).slice(0, 200),
        unitIndex: input.unitIndex ?? 0,
        status: String(input.status).slice(0, 40),
        reason: input.reason ? String(input.reason).slice(0, 120) : null,
        detail: input.detail ? String(input.detail).slice(0, 500) : null,
        express: Boolean(input.express),
        title: input.title ? String(input.title).slice(0, 200) : null,
        sellChf: num(input.sellChf),
        liveLanes: input.liveLanes ? (input.liveLanes as Record<string, number>) : undefined,
        cheapestChf: num(input.cheapestChf ?? best?.chf ?? null),
        chosenLane: input.chosenLane ?? null,
        pageTotalChf: num(input.pageTotalChf),
        stockxOrderNumber: input.stockxOrderNumber ?? null,
        source: input.source,
        decidedAt: new Date(now),
      },
    });
    return true;
  } catch (e) {
    console.warn(`[STOCKX-BUYER] verdict write failed (${input.source} ${input.lineKey}): ${String((e as Error)?.message || e).slice(0, 160)}`);
    return false;
  }
}

/** Galaxus order delivery type → verdict channel. */
export function galaxusChannel(deliveryType: string | null | undefined): VerdictChannel {
  return String(deliveryType ?? "").toLowerCase() === "warehouse_delivery" ? "galaxus_wh" : "galaxus_dd";
}
