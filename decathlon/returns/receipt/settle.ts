import { prisma } from "@/app/lib/prisma";
import type { buildDecathlonOrdersClient } from "@/decathlon/mirakl/ordersClient";
import { closeReturnTasksForFile } from "@/lib/sav/tasks";
import { openTaskForInspectedFile } from "@/shopify/returns/opsReturnFlow";
import { MARKETPLACE_RETURN_PLATFORM_DECATHLON, isReturnAutomationDryRun } from "./config";
import { PARTLY_REFUNDED, confirmMarketplaceReturn, isInsufficientBalanceError, type ProcessReturnResult } from "./process";
import { canSettleDecathlonReturn } from "./settleRule";

/** A refund Decathlon refused is tried again after this long, as often as needed. */
export const SETTLE_RETRY_MS = 30 * 60_000;
/** Still refused after this long: customer service gets a task, the retries go on. */
const TELL_SAV_MS = 24 * 3_600_000;

/** Why it is not refunded yet, in words for customer service. */
export function settleFailureWords(message: string): string {
  if (isInsufficientBalanceError(message)) return "Solde Decathlon trop bas : le remboursement repart tout seul dès qu'il suffit.";
  if (message.includes(PARTLY_REFUNDED)) return "Ligne déjà remboursée en partie : décider du reste sur le portail Decathlon.";
  return "Decathlon refuse le remboursement automatique : à faire sur le portail Decathlon.";
}

/**
 * Every Decathlon return checked « ok » whose refund has not gone through yet, oldest first. Called every few minutes
 * by the worker (decathlon/stock/loop.ts): the first try comes right after the desk, the next ones every 30 minutes.
 */
export async function settleInspectedDecathlonReturns(input: { client?: ReturnType<typeof buildDecathlonOrdersClient>; now?: Date } = {}): Promise<ProcessReturnResult[]> {
  if (isReturnAutomationDryRun()) return [];
  const now = (input.now ?? new Date()).getTime();
  const rows = await prisma.marketplaceReturn.findMany({
    where: { platform: MARKETPLACE_RETURN_PLATFORM_DECATHLON, localStatus: { in: ["inspected", "processing"] } },
    orderBy: { receivedAt: "asc" },
  });
  const out: ProcessReturnResult[] = [];
  for (const row of rows) {
    if (!canSettleDecathlonReturn(row)) continue;
    const log = Array.isArray(row.auditLogJson) ? (row.auditLogJson as any[]) : [];
    const last = log.at(-1);
    if (row.failureMessage && last?.ok === false && now - new Date(last.at).getTime() < SETTLE_RETRY_MS) continue;
    const r = await confirmMarketplaceReturn({ id: row.id, client: input.client, statusOnFailure: "inspected" });
    out.push(r);
    if (r.ok) {
      await closeReturnTasksForFile(row.id, "Remboursé automatiquement chez Decathlon après le contrôle de la paire.", "Decathlon").catch(() => 0);
      continue;
    }
    if (r.localStatus === "processing") continue;
    console.warn("[DECATHLON][RETURN] refund not through", row.externalOrderId, r.message);
    const since = row.receivedAt ? now - row.receivedAt.getTime() : 0;
    if (since > TELL_SAV_MS || r.message.includes(PARTLY_REFUNDED)) {
      const raw = (row.rawJson as any) || {};
      const pairs = Array.isArray(raw.warehousePairs) ? raw.warehousePairs : [];
      await openTaskForInspectedFile(row, raw, { ...raw.opsInspection, note: settleFailureWords(r.message) }, pairs);
    }
  }
  return out;
}
