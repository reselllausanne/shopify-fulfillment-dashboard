/**
 * Terminal StockX buys that our side still shows as "bought, waiting for tracking".
 *
 * Reports (dry run, the default):
 *   1. Galaxus matches whose StockX status is terminal (contains CANCEL / REFUND) while their
 *      StxPurchaseUnit is still alive (cancelledAt null).
 *   2. Galaxus matches with a NULL status on an open order (DB_RECONCILE links): the AWB backfill
 *      refreshes them from now on, this only counts them.
 *   3. Shopify matches with a blank status on an open order (OrderMatch.stockxStatus is NOT NULL).
 *
 * `--apply` closes the units of (1) only: StxPurchaseUnit.cancelledAt + cancelledReason. It does not
 * change any match status and makes no channel (Shopify / Galaxus / StockX) call.
 *
 * Usage:
 *   npx tsx scripts/stockx-terminal-backfill.ts            # dry run
 *   npx tsx scripts/stockx-terminal-backfill.ts --apply    # close the alive units
 *   npx tsx scripts/stockx-terminal-backfill.ts --days=90  # Shopify look-back (default 60)
 *
 * Run it on a direct (5432) connection, not through the transaction pooler.
 */
import { prisma } from "@/app/lib/prisma";
import { stockxStatusTerminalWhere } from "@/lib/stockxBuyer/terminalStatus";
import { aliveUnitsOfBuysWhere, closeStxUnitsForTerminalBuys } from "@/lib/stockxBuyer/terminalUnits";

const SHOW = 20;

type TerminalMatch = {
  id: string;
  galaxusOrderRef: string | null;
  stockxOrderNumber: string;
  stockxOrderId: string | null;
  stockxStatus: string | null;
};

function arg(name: string): string | null {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  return hit.includes("=") ? hit.split("=").slice(1).join("=") : "1";
}

const p = prisma as any;

async function main() {
  const apply = arg("apply") === "1";
  const days = Math.min(Math.max(Number(arg("days") ?? 60) || 60, 1), 365);
  console.log(`[terminal-backfill] mode=${apply ? "APPLY (units only)" : "DRY-RUN"} days=${days}`);

  // 1. Terminal matches whose unit is still alive.
  const terminal: TerminalMatch[] = await p.galaxusStockxMatch.findMany({
    where: { stockxOrderNumber: { not: "" }, ...stockxStatusTerminalWhere() },
    select: { id: true, galaxusOrderRef: true, stockxOrderNumber: true, stockxOrderId: true, stockxStatus: true },
  });
  const unitWhere = aliveUnitsOfBuysWhere({
    stockxOrderNumbers: terminal.map((m) => m.stockxOrderNumber),
    stockxOrderIds: terminal.map((m) => m.stockxOrderId),
  });
  const aliveUnits: Array<{ id: string; galaxusOrderId: string; stockxOrderId: string | null; stockxOrderNumber: string | null }> =
    unitWhere
      ? await p.stxPurchaseUnit.findMany({
          where: unitWhere,
          select: { id: true, galaxusOrderId: true, stockxOrderId: true, stockxOrderNumber: true },
        })
      : [];
  const byNumber = new Map(terminal.map((m) => [m.stockxOrderNumber.toUpperCase(), m]));
  const byId = new Map(terminal.filter((m) => m.stockxOrderId).map((m) => [String(m.stockxOrderId), m]));
  const matchOfUnit = (u: (typeof aliveUnits)[number]) =>
    (u.stockxOrderId ? byId.get(u.stockxOrderId) : undefined) ?? byNumber.get(String(u.stockxOrderNumber ?? "").toUpperCase());
  console.log(`[terminal-backfill] galaxus terminal matches=${terminal.length} alive units=${aliveUnits.length}`);
  for (const u of aliveUnits.slice(0, SHOW)) {
    const m = matchOfUnit(u);
    console.log(
      `  unit=${u.id} galaxusOrder=${u.galaxusOrderId} order=${m?.galaxusOrderRef ?? "?"} stockx=${m?.stockxOrderNumber ?? u.stockxOrderNumber} status=${m?.stockxStatus}`
    );
  }
  if (aliveUnits.length > SHOW) console.log(`  ... +${aliveUnits.length - SHOW} more`);

  // 2. Galaxus NULL status on an open order.
  const nullWhere = { stockxStatus: null, order: { cancelledAt: null, archivedAt: null } };
  const nullGalaxus = await p.galaxusStockxMatch.count({ where: nullWhere });
  const nullGalaxusSample: Array<{ galaxusOrderRef: string | null; stockxOrderNumber: string; matchType: string | null }> =
    await p.galaxusStockxMatch.findMany({
      where: nullWhere,
      select: { galaxusOrderRef: true, stockxOrderNumber: true, matchType: true },
      orderBy: { updatedAt: "asc" },
      take: SHOW,
    });
  console.log(`[terminal-backfill] galaxus NULL status on open orders=${nullGalaxus} (refreshed by the AWB backfill)`);
  for (const m of nullGalaxusSample) {
    console.log(`  order=${m.galaxusOrderRef ?? "?"} stockx=${m.stockxOrderNumber} matchType=${m.matchType ?? "?"}`);
  }

  // 3. Shopify blank status on an open order (the column is NOT NULL, so blank is the nearest case).
  const since = new Date(Date.now() - days * 24 * 3_600_000);
  const blank: Array<{ shopifyOrderId: string; shopifyOrderName: string; stockxOrderNumber: string }> =
    await prisma.orderMatch.findMany({
      where: { stockxStatus: "", stockxOrderNumber: { not: "" }, shopifyCreatedAt: { gte: since } },
      select: { shopifyOrderId: true, shopifyOrderName: true, stockxOrderNumber: true },
    });
  const fulfilled = new Set(
    blank.length
      ? (
          await prisma.shopifyFulfillmentRecord.findMany({
            where: { shopifyOrderId: { in: [...new Set(blank.map((b) => b.shopifyOrderId))] } },
            select: { shopifyOrderId: true },
          })
        ).map((f) => f.shopifyOrderId)
      : []
  );
  const blankOpen = blank.filter((b) => !fulfilled.has(b.shopifyOrderId));
  console.log(`[terminal-backfill] shopify blank status on open orders=${blankOpen.length}`);
  for (const b of blankOpen.slice(0, SHOW)) console.log(`  order=${b.shopifyOrderName} stockx=${b.stockxOrderNumber}`);

  if (!apply) {
    console.log("[terminal-backfill] dry run: nothing written. Re-run with --apply to close the alive units.");
    return;
  }

  // Apply: units only, one call per distinct terminal status so cancelledReason stays truthful.
  const statuses = [...new Set(terminal.map((m) => String(m.stockxStatus ?? "").trim()).filter(Boolean))];
  let closed = 0;
  for (const status of statuses) {
    const rows = terminal.filter((m) => String(m.stockxStatus ?? "").trim() === status);
    closed += await closeStxUnitsForTerminalBuys({
      status,
      stockxOrderNumbers: rows.map((m) => m.stockxOrderNumber),
      stockxOrderIds: rows.map((m) => m.stockxOrderId),
    });
  }
  console.log(`[terminal-backfill] units closed=${closed} (expected ${aliveUnits.length})`);
}

main()
  .catch((err) => {
    console.error("[terminal-backfill] failed:", err?.message ?? err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
