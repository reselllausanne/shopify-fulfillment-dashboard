/**
 * Overnight Galaxus → StockX buyer. Kill switch: delete .data/night-buyer.on
 * Halt (needs a human): .data/night-buyer.halt exists. Report: .data/night-buyer-report.md
 *
 *   NIGHT_BUYER_SINCE=2026-10-22 NIGHT_BUYER_UNTIL=2026-11-05 NIGHT_BUYER_SKIP_ORDERS=208510767 npx tsx scripts/galaxus-night-buyer.ts
 *   NIGHT_BUYER_DRY=1  → lane check only, no Place Order
 *
 * Started by docker-entrypoint.sh when .data/night-buyer.on exists, restarted on crash.
 */
import "dotenv/config";
import fs from "node:fs/promises";
import { prisma } from "@/app/lib/prisma";
import {
  HALT_FILE,
  autoHealHalt,
  ON_FILE,
  acquireSingleInstanceLock,
  releaseLock,
  buildNightQueue,
  closeSession,
  loadState,
  pairKey,
  processPair,
  reconcileInflight,
  saveState,
  stateBlocks,
  writeReport,
  type SurplusPass,
} from "@/lib/stockxAutoCheckout/galaxusNightBuyer";

const exists = (f: string) => fs.stat(f).then(() => true).catch(() => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const since = new Date(`${process.env.NIGHT_BUYER_SINCE || "2026-10-22"}T00:00:00+02:00`);
  // Inclusive calendar day: UNTIL=2026-11-05 → orderDate < 2026-11-06 Zurich.
  const untilRaw = (process.env.NIGHT_BUYER_UNTIL || "").trim();
  const until = untilRaw
    ? new Date(`${untilRaw}T00:00:00+02:00`)
    : null;
  const untilExclusive = until
    ? new Date(until.getTime() + 24 * 3600_000)
    : null;
  const skipOrders = new Set(
    (process.env.NIGHT_BUYER_SKIP_ORDERS || "208510767")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  if (!(await acquireSingleInstanceLock())) {
    console.warn("[NIGHT-BUYER] another worker is alive (lock) — exit");
    process.exit(0);
  }
  console.warn(`[NIGHT-BUYER] start since=${since.toISOString()} until=${untilExclusive?.toISOString() ?? "none"} skip=${[...skipOrders].join(",")}`);
  await reconcileInflight();

  while (await exists(ON_FILE)) {
    if (await exists(HALT_FILE)) {
      console.error(`[NIGHT-BUYER] halted — trying auto-heal, else remove ${HALT_FILE} after fixing`);
      if (await autoHealHalt().catch(() => false)) continue;
      await sleep(60_000);
      continue;
    }
    const state = await loadState();
    const queue = await buildNightQueue({ since, until: untilExclusive, skipOrders });
    const todo = queue.filter((p) => !stateBlocks(state[pairKey(p)], Date.now()));
    console.warn(`[NIGHT-BUYER] queue=${queue.length} todo=${todo.length} (oldest first)`);
    if (!todo.length) {
      await writeReport(state);
      await sleep(120_000);
      continue;
    }
    const surplusPass: SurplusPass = { count: 0 }; // one sweep of the queue = one pass
    for (const pair of todo) {
      if (!(await exists(ON_FILE)) || (await exists(HALT_FILE))) break;
      await processPair(pair, state, { surplusPass });
      await saveState(state);
      await writeReport(state);
      await sleep(2_500);
    }
  }
  console.warn("[NIGHT-BUYER] stopped (night-buyer.on removed)");
  await closeSession();
  await releaseLock();
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error("[NIGHT-BUYER] crash", e);
  await closeSession().catch(() => undefined);
  await releaseLock().catch(() => undefined);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
