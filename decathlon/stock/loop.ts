import { prisma } from "@/app/lib/prisma";
import type { Query } from "@/lib/warehouseChannelStock/load";
import type { Exec } from "@/lib/warehouseChannelStock/mirror";
import { runDecathlonOrdersPoll } from "@/decathlon/orders/pollOrders";
import { settleInspectedDecathlonReturns } from "@/decathlon/returns/receipt/settle";
import { syncMarketplaceReturns } from "@/decathlon/returns/receipt/sync";
import { checkDecathlonPayout } from "@/decathlon/payout/check";
import { readTransactionLog, realDecathlonOfferApi } from "./api";
import { DECATHLON_PASS_MS, DECATHLON_PAYOUT_MS, DECATHLON_RETURNS_MS, DECATHLON_TRUTH_MS, decathlonMirrorMode } from "./config";
import { runDecathlonStockPass } from "./run";

/**
 * Decathlon from inside the background worker, one thing after the other so that they never disagree:
 *   every 5 min    the new and changed orders are read, then the stock and prices pushed; the returns the desk
 *                  checked « ok » are refunded (a refused refund is tried again every 30 min)
 *   every 30 min   the announced returns are read
 *   every hour     the live offers are read back
 *   every 6 h      Decathlon's transaction log is recomputed: every sale must bring what the price promised
 * Replaces the Decathlon crons paused on 2026-12-07 (orders, returns). Off unless WAREHOUSE_DECATHLON_MIRROR is set.
 */
const q: Query = (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params);
const exec: Exec = (sql, params = []) => prisma.$executeRawUnsafe(sql, ...params);
const words = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** Mirakl's clock and ours may differ, and a pass may fail: the window always covers more than the last hours. */
const ORDER_WINDOW_MS = 24 * 3_600_000;

export function startDecathlonLoop(): void {
  const mode = decathlonMirrorMode();
  if (mode === "off") {
    console.info("[decathlon] off (WAREHOUSE_DECATHLON_MIRROR unset)");
    return;
  }
  const api = realDecathlonOfferApi();
  let readBackAt = 0;
  let returnsAt = 0;
  let payoutAt = 0;
  // After a stop longer than the window (worker down, first start): one wide read first.
  let since = new Date(Date.now() - 30 * 24 * 3_600_000);

  const tick = async () => {
    try {
      const started = Date.now();
      const orders = await runDecathlonOrdersPoll({ updatedSince: since, limit: 100, includeReturns: false });
      // Without the orders a pair just sold there would be offered again: no push on a failed read.
      if (!orders.ok) throw new Error(`commandes illisibles : ${orders.error}`);
      since = new Date(started - ORDER_WINDOW_MS);

      const readBack = Date.now() - readBackAt > DECATHLON_TRUTH_MS;
      const r = await runDecathlonStockPass({ q, exec, api, readBack });
      if (readBack && !r.error && r.readBack) readBackAt = Date.now();
      // New offers: read back at the next pass, a hidden page is then replaced by the other page of the barcode.
      if (r.created > 0) readBackAt = 0;
      const line = { mode: r.mode, orders: orders.fetched, offers: r.offers, pairs: r.pairs, written: r.written, created: r.created, refused: r.refused.length, foreignRemoved: r.foreignRemoved, inactive: r.inactive.length };
      if (r.error || r.skipped) console.error("[decathlon] stock pass", { ...line, problem: r.error ?? r.skipped });
      else console.info("[decathlon] stock pass", line);
    } catch (err) {
      console.error("[decathlon] pass failed", words(err));
    }
    if (Date.now() - returnsAt > DECATHLON_RETURNS_MS) {
      returnsAt = Date.now();
      try {
        const s = await syncMarketplaceReturns();
        console.info("[decathlon] returns", { ok: s.ok, upserted: s.upserted, reconciled: s.reconciledClosed, noAmount: s.skippedNoAmount, errors: s.ok ? undefined : s.errors });
      } catch (err) {
        console.error("[decathlon] returns failed", words(err));
      }
    }
    if (mode === "live") {
      try {
        for (const r of await settleInspectedDecathlonReturns()) console.info("[decathlon] return refund", { id: r.id, ok: r.ok, message: r.message.slice(0, 200) });
      } catch (err) {
        console.error("[decathlon] return refunds failed", words(err));
      }
    }
    if (Date.now() - payoutAt > DECATHLON_PAYOUT_MS) {
      try {
        const p = await checkDecathlonPayout({ q, exec, transactions: readTransactionLog });
        payoutAt = Date.now();
        console.info("[decathlon] payout", { balance: p.balanceChf, last30: p.last30, problems: p.problems.map((x) => `${x.kind} ${x.ref ?? ""} ${x.chf}`) });
      } catch (err) {
        console.error("[decathlon] payout check failed", words(err));
      }
    }
    setTimeout(() => void tick(), DECATHLON_PASS_MS).unref?.();
  };
  console.info("[decathlon] loop start", { mode });
  // After the first warehouse count of this process (its own first pass is at 45 s).
  setTimeout(() => void tick(), 120_000).unref?.();
}
