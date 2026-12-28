import type { Query } from "@/lib/warehouseChannelStock/load";
import type { Exec } from "@/lib/warehouseChannelStock/mirror";
import { DECATHLON_REOPENED_AT } from "@/decathlon/stock/config";
import { buildPayoutLedger, payoutProblems, payoutSummary, type MiraklTransaction, type PayoutProblem, type ReturnFact, type ShipFact } from "./ledger";

export type PayoutReport = {
  at: string;
  balanceChf: number;
  lastTransfer: { at: string; chf: number } | null;
  last30: ReturnType<typeof payoutSummary>;
  problems: PayoutProblem[];
};

const RETURNS_SQL = `
  SELECT "externalOrderId" AS "orderId", "externalOrderLineId" AS "lineId", 
         coalesce("rawJson"->'opsInspection'->>'at', to_char("receivedAt", 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) AS "checkedAt",
         coalesce(("rawJson"->'opsInspection'->>'restocked')::boolean, false) AS "checkedOk", "localStatus" = 'completed' AS "completed"
  FROM "marketplace_returns" WHERE "platform" = 'decathlon'`;

const SHIPPED_SQL = `
  SELECT l."orderLineId" AS "lineId", coalesce(l."rawJson"->>'shipped_date', l."rawJson"->>'received_date') IS NOT NULL AS "shipped"
  FROM "DecathlonOrderLine" l JOIN "DecathlonOrder" o ON o."id" = l."orderId" WHERE o."orderDate" >= $1::text::timestamp`;

const SAVE_SQL = `
  INSERT INTO "WarehouseChannelStockMeta" ("id", "lastRunAt", "lastOkAt", "lastError", "report", "updatedAt")
  VALUES ('decathlon-payout', (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), NULL, $1::jsonb, (now() AT TIME ZONE 'UTC'))
  ON CONFLICT ("id") DO UPDATE SET "lastRunAt" = excluded."lastRunAt", "lastOkAt" = excluded."lastOkAt", "lastError" = NULL, "report" = excluded."report", "updatedAt" = excluded."updatedAt"`;

/** Reads the whole transaction log (a few thousand lines), checks every sale since the reopening, keeps the result. */
export async function checkDecathlonPayout(deps: { q: Query; exec: Exec; transactions: () => Promise<MiraklTransaction[]>; now?: Date; since?: string }): Promise<PayoutReport> {
  const now = deps.now ?? new Date();
  const since = deps.since ?? DECATHLON_REOPENED_AT;
  const [log, returns, shipments] = await Promise.all([deps.transactions(), deps.q<ReturnFact>(RETURNS_SQL), deps.q<ShipFact>(SHIPPED_SQL, [since])]);
  const ledger = buildPayoutLedger(log);
  const report: PayoutReport = {
    at: now.toISOString(),
    balanceChf: ledger.balanceChf,
    lastTransfer: ledger.transfers[0] ?? null,
    last30: payoutSummary(ledger, now),
    problems: payoutProblems({ ledger, returns, shipments, since, now }).slice(0, 50),
  };
  await deps.exec(SAVE_SQL, [JSON.stringify(report)]);
  return report;
}
