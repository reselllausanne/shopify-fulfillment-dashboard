/**
 * Shared guard for every live StockX purchase started outside the buyer supervisor
 * (admin route, host crons such as the 09:15 express and 10:00 cashflow-lag buys).
 *
 * Those paths never looked at the buyer's halt, the card alert or whether the supervisor is
 * mid-cycle, so a declined card or an operator halt stopped the supervisor only. The guard
 * reads the same runtime files the supervisor writes and refuses the purchase when:
 *  - `buyer.halt` exists (operator / spend-cap / card halt),
 *  - the card alert is active,
 *  - the night-buyer halt file exists,
 *  - the supervisor heartbeat is fresh (another Chrome on the StockX profiles), unless the
 *    caller is an admin who passed `force` (never a cron).
 * `STOCKX_LIVE_BUY_GUARD=0` disables it (escape hatch, not for routine use).
 */
import fs from "node:fs/promises";
import { readCardAlert, NIGHT_HALT_PATH } from "@/lib/stockxBuyer/cardAlert";
import { sumExternalSpendSince } from "@/lib/stockxBuyer/externalSpend";
import { STATUS_FILE, readHalt, readJson } from "@/lib/stockxBuyer/ledger";

export const SUPERVISOR_ALIVE_MS = 5 * 60_000;

export type LiveBuyGuardFacts = {
  halted: string | null;
  cardAlertActive: boolean;
  nightHalt: boolean;
  heartbeatAgeMs: number | null;
  /** Supervisor session spend + external (admin/cron) spend, and the session cap. */
  spentChf?: number | null;
  spendCapChf?: number | null;
  force: boolean;
};

export type LiveBuyGuardCode = "halted" | "card_alert" | "night_halt" | "spend_cap" | "buyer_running";

export type LiveBuyGuardResult =
  | { allowed: true }
  | { allowed: false; code: LiveBuyGuardCode; message: string };

/** Pure decision, tested without the file system. */
export function decideLiveBuyGuard(f: LiveBuyGuardFacts): LiveBuyGuardResult {
  if (f.halted) {
    return { allowed: false, code: "halted", message: `Buyer halted: ${f.halted}. Resume the buyer first (stockx-buyer.ts resume).` };
  }
  if (f.cardAlertActive) {
    return { allowed: false, code: "card_alert", message: "Card declined alert active: fund/unlock the card, then resume the buyer." };
  }
  if (f.nightHalt) {
    return { allowed: false, code: "night_halt", message: "Night buyer halt file present: resume the buyer first." };
  }
  const alive = f.heartbeatAgeMs != null && f.heartbeatAgeMs < SUPERVISOR_ALIVE_MS;
  // The cap is the card budget, not a supervisor detail: no force past it while a session runs.
  if (alive && f.spendCapChf != null && f.spentChf != null && f.spentChf >= f.spendCapChf) {
    return {
      allowed: false,
      code: "spend_cap",
      message: `Spend cap reached: ${Math.round(f.spentChf)} / ${Math.round(f.spendCapChf)} CHF this buyer session (supervisor + admin/cron purchases).`,
    };
  }
  if (alive && !f.force) {
    return {
      allowed: false,
      code: "buyer_running",
      message: `Buyer supervisor is running (heartbeat ${Math.round((f.heartbeatAgeMs ?? 0) / 1000)} s ago): let it buy, or pass force=true from the admin UI.`,
    };
  }
  return { allowed: true };
}

export async function readLiveBuyGuardFacts(opts: { force?: boolean } = {}): Promise<LiveBuyGuardFacts> {
  const [halted, card, nightHalt, st] = await Promise.all([
    readHalt(),
    readCardAlert(),
    fs.stat(NIGHT_HALT_PATH).then(() => true).catch(() => false),
    readJson<{ heartbeat?: string; startedAt?: string; spentChf?: number; spendCapChf?: number | null }>(STATUS_FILE, {}),
  ]);
  const hb = st.heartbeat ? Date.parse(String(st.heartbeat)) : NaN;
  const since = st.startedAt ? Date.parse(String(st.startedAt)) : NaN;
  const spendCapChf = typeof st.spendCapChf === "number" && Number.isFinite(st.spendCapChf) ? st.spendCapChf : null;
  let spentChf: number | null = null;
  if (spendCapChf != null) {
    const ext = Number.isFinite(since) ? await sumExternalSpendSince(since).catch(() => ({ totalChf: 0 })) : { totalChf: 0 };
    spentChf = (Number(st.spentChf) || 0) + ext.totalChf;
  }
  return {
    halted,
    cardAlertActive: Boolean(card?.active),
    nightHalt,
    heartbeatAgeMs: Number.isFinite(hb) ? Math.max(0, Date.now() - hb) : null,
    spentChf,
    spendCapChf,
    force: Boolean(opts.force),
  };
}

/** Call before any live Place Order outside the supervisor. */
export async function liveBuyGuard(opts: { force?: boolean } = {}): Promise<LiveBuyGuardResult> {
  if ((process.env.STOCKX_LIVE_BUY_GUARD ?? "1").trim() === "0") return { allowed: true };
  return decideLiveBuyGuard(await readLiveBuyGuardFacts(opts));
}
