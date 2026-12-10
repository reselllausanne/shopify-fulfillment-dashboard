/**
 * StockX order numbers linked to MORE THAN ONE sale (Shopify OrderMatch, Galaxus match, Decathlon match).
 *
 * READ-ONLY by default: prints every such number with, for each link, its channel, created time, match type,
 * StockX status, and the proposed winner = the earliest link made by the buyer for that exact line
 * (match type STOCKX_AUTO_CHECKOUT / STOCKX_CANCEL_REBUY, size and style agreeing with the sale line).
 * The other live links lose: their line goes back to "to buy". When no buyer-made exact-line link exists the
 * group is flagged "decide by hand" and is never touched.
 *
 * --apply  releases each loser with `markTerminal` (lib/stockxBuyer/refundWatch.ts), the same function the
 *          cancel / refund path uses to free a link, restricted to that ONE row. A Galaxus loser also closes its
 *          own purchase unit (never the winner's). Idempotent: a released link is skipped on the next run.
 *          Decathlon has no release function: its loser gets the same terminal status by a direct update.
 *
 * Usage (read the report first; --apply only after a human checked it):
 *   DATABASE_URL="$DIRECT_URL" TZ=UTC npx tsx scripts/stockx-double-links-report.ts
 *   TZ=UTC npx tsx scripts/stockx-double-links-report.ts --apply
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import { markTerminal } from "@/lib/stockxBuyer/refundWatch";
import { stockxStatusNotTerminalWhere } from "@/lib/stockxBuyer/terminalStatus";
import { aliveUnitsOfBuysWhere, terminalUnitReason } from "@/lib/stockxBuyer/terminalUnits";
import { findDoubleLinks, isBuyerLink, isExactLine, type StockxLinkRow } from "@/lib/stockxLifecycle/doubleLinks";

const APPLY = process.argv.includes("--apply");
const RELEASED_STATUS = "CANCELLED" as const;

async function loadLinks(): Promise<StockxLinkRow[]> {
  const prismaAny = prisma as any;
  const real = { stockxOrderNumber: { startsWith: "0" } };
  const [shopify, galaxus, decathlon] = await Promise.all([
    prisma.orderMatch.findMany({
      where: real,
      select: {
        id: true,
        stockxOrderNumber: true,
        createdAt: true,
        matchType: true,
        stockxStatus: true,
        shopifyOrderName: true,
        shopifyLineItemId: true,
        shopifySku: true,
        shopifySizeEU: true,
        stockxSkuKey: true,
        stockxSizeEU: true,
      },
    }),
    prismaAny.galaxusStockxMatch.findMany({
      where: real,
      select: {
        id: true,
        stockxOrderNumber: true,
        createdAt: true,
        matchType: true,
        stockxStatus: true,
        galaxusOrderRef: true,
        galaxusLineNumber: true,
        unitIndex: true,
        galaxusSupplierSku: true,
        galaxusSize: true,
        stockxSkuKey: true,
        stockxSizeEU: true,
      },
    }),
    prismaAny.decathlonStockxMatch.findMany({
      where: real,
      select: {
        id: true,
        stockxOrderNumber: true,
        createdAt: true,
        matchType: true,
        stockxStatus: true,
        decathlonOrderId: true,
        decathlonLineNumber: true,
        decathlonSupplierSku: true,
        decathlonSize: true,
        stockxSkuKey: true,
        stockxSizeEU: true,
      },
    }),
  ]);
  const out: StockxLinkRow[] = [];
  for (const r of shopify) {
    out.push({
      channel: "shopify",
      id: r.id,
      stockxOrderNumber: r.stockxOrderNumber,
      createdAt: r.createdAt,
      matchType: r.matchType,
      stockxStatus: r.stockxStatus,
      saleRef: `${r.shopifyOrderName} line ${r.shopifyLineItemId}`,
      saleSku: r.shopifySku,
      saleSize: r.shopifySizeEU,
      stockxSku: r.stockxSkuKey,
      stockxSize: r.stockxSizeEU,
    });
  }
  for (const r of galaxus) {
    out.push({
      channel: "galaxus",
      id: r.id,
      stockxOrderNumber: r.stockxOrderNumber,
      createdAt: r.createdAt,
      matchType: r.matchType,
      stockxStatus: r.stockxStatus,
      saleRef: `${r.galaxusOrderRef ?? "?"} line ${r.galaxusLineNumber ?? "?"} unit ${r.unitIndex ?? 0}`,
      galaxusOrderRef: r.galaxusOrderRef ?? null,
      saleSku: r.galaxusSupplierSku,
      saleSize: r.galaxusSize,
      stockxSku: r.stockxSkuKey,
      stockxSize: r.stockxSizeEU,
    });
  }
  for (const r of decathlon) {
    out.push({
      channel: "decathlon",
      id: r.id,
      stockxOrderNumber: r.stockxOrderNumber,
      createdAt: r.createdAt,
      matchType: r.matchType,
      stockxStatus: r.stockxStatus,
      saleRef: `${r.decathlonOrderId} line ${r.decathlonLineNumber ?? "?"}`,
      saleSku: r.decathlonSupplierSku,
      saleSize: r.decathlonSize,
      stockxSku: r.stockxSkuKey,
      stockxSize: r.stockxSizeEU,
    });
  }
  return out;
}

/** Release ONE losing link (never every link of the number). */
async function releaseLoser(loser: StockxLinkRow): Promise<string> {
  if (loser.channel === "decathlon") {
    const res = await (prisma as any).decathlonStockxMatch.updateMany({
      where: { id: loser.id, AND: [stockxStatusNotTerminalWhere({ nullable: true })] },
      data: { stockxStatus: RELEASED_STATUS, updatedAt: new Date() },
    });
    return `decathlon released rows=${res.count}`;
  }
  await markTerminal(
    {
      source: loser.channel,
      orderRef: loser.saleRef,
      product: "",
      size: loser.saleSize ?? null,
      stockxOrderNumber: loser.stockxOrderNumber,
      stockxStatus: loser.stockxStatus,
      manual: false,
    },
    RELEASED_STATUS,
    { rowId: loser.id }
  );
  let units = 0;
  if (loser.channel === "galaxus" && loser.galaxusOrderRef) {
    // The unit is keyed by the StockX buy and stores the Galaxus order REFERENCE: close it only when it belongs to
    // the LOSING order (never the winner's).
    const where = aliveUnitsOfBuysWhere({ stockxOrderNumbers: [loser.stockxOrderNumber] });
    if (where) {
      const res = await (prisma as any).stxPurchaseUnit.updateMany({
        where: { ...where, galaxusOrderId: loser.galaxusOrderRef },
        data: { cancelledAt: new Date(), cancelledReason: terminalUnitReason("double_link_released") },
      });
      units = Number(res?.count ?? 0);
    }
  }
  return `${loser.channel} released, units closed=${units}`;
}

const line = (l: StockxLinkRow, tag: string) =>
  `  ${tag.padEnd(8)} ${l.channel.padEnd(9)} created=${l.createdAt.toISOString()} type=${String(l.matchType ?? "-").padEnd(22)} status=${String(l.stockxStatus ?? "NULL").padEnd(18)} buyer=${isBuyerLink(l) ? "yes" : "no "} exact=${isExactLine(l) ? "yes" : "no "} ${l.saleRef}`;

async function main() {
  const groups = findDoubleLinks(await loadLinks());
  console.log(`[double-links] ${groups.length} StockX order(s) on more than one sale  mode=${APPLY ? "APPLY" : "read-only"}`);
  let toRelease = 0;
  let released = 0;
  for (const g of groups) {
    console.log(`\n${g.stockxOrderNumber}  -> ${g.winner ? `keep ${g.winner.channel} ${g.winner.saleRef}` : "NO AUTOMATIC WINNER"} (${g.reason})`);
    for (const l of g.links) {
      const tag = l === g.winner || (g.winner && l.id === g.winner.id && l.channel === g.winner.channel)
        ? "WINNER"
        : g.alreadyReleased.some((r) => r.id === l.id && r.channel === l.channel)
          ? "released"
          : g.losers.some((r) => r.id === l.id && r.channel === l.channel)
            ? "TO BUY"
            : "review";
      console.log(line(l, tag));
    }
    if (g.confidence !== "buyer") continue;
    toRelease += g.losers.length;
    if (!APPLY) continue;
    for (const loser of g.losers) {
      const res = await releaseLoser(loser);
      released += 1;
      console.log(`  -> ${loser.channel} ${loser.saleRef}: ${res}`);
    }
  }
  console.log(`\n[double-links] losers to release=${toRelease}${APPLY ? ` released=${released}` : " (read-only: nothing written, add --apply to release)"}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("[double-links] fatal", e);
    process.exit(1);
  });
