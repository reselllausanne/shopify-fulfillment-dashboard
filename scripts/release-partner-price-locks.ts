/**
 * Release the partner price locks Theo no longer wants (2026-12-07): JMoney Kicks
 * (`jmoney-kicks:price-lock…`, 100 lines / 375 manual units) and Golden
 * (`gld-source…`, 2 lines / 253 manual units). "On peut quasiment tout jeter et on
 * recréera par la suite."
 *
 * For each locked row: clear manualLock / manualPrice / manualStock (stock → 0 when the
 * StockX data is older than the sync window), keep the old note as history, re-ingest the
 * stored StockX product so live price/stock come back, converge Shopify for the GTIN and
 * queue Galaxus stock + price pushes.
 *
 * Run on VPS (dry-run by default):
 *   docker compose exec -T web npx tsx scripts/release-partner-price-locks.ts
 *   docker compose exec -T web npx tsx scripts/release-partner-price-locks.ts --family=jmoney --write
 *   docker compose exec -T web npx tsx scripts/release-partner-price-locks.ts --family=gld --write
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import { resolveAppOriginForPartnerJobs } from "@/app/lib/partnerJobOrigin";
import { startFeedPushAsync } from "@/galaxus/ops/feedPipelineCore";
import { reingestStoredStxProductForSupplierVariant } from "@/galaxus/kickdb/reingestStored";
import { convergeVariant } from "@/shopify/inventory/convergence";
import { buildLiquidationReleaseData } from "@/shopify/inventory/staleLiquidationLocks";

export const PARTNER_LOCK_FAMILIES = {
  jmoney: { notePrefix: "jmoney-kicks:", label: "JMoney Kicks" },
  gld: { notePrefix: "gld-source", label: "Golden" },
} as const;
export type PartnerLockFamily = keyof typeof PARTNER_LOCK_FAMILIES;

export function parseArgs(argv: string[]): { write: boolean; families: PartnerLockFamily[]; limit: number | null } {
  const write = argv.includes("--write");
  const famArg = argv.find((a) => a.startsWith("--family="))?.slice("--family=".length) ?? "all";
  const families: PartnerLockFamily[] =
    famArg === "all"
      ? (Object.keys(PARTNER_LOCK_FAMILIES) as PartnerLockFamily[])
      : famArg.split(",").filter((f): f is PartnerLockFamily => f in PARTNER_LOCK_FAMILIES);
  const limitArg = argv.find((a) => a.startsWith("--limit="))?.slice("--limit=".length);
  const limit = limitArg ? Math.max(1, Number(limitArg) || 0) || null : null;
  return { write, families, limit };
}

export function releaseNote(family: PartnerLockFamily, oldNote: string | null, now: Date): string {
  const day = now.toISOString().slice(0, 10);
  const was = String(oldNote ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${family}:released ${day} (was: ${was})`;
}

async function main() {
  const { write, families, limit } = parseArgs(process.argv.slice(2));
  if (families.length === 0) throw new Error("no family selected (--family=jmoney|gld|all)");
  const now = new Date();
  const origin = resolveAppOriginForPartnerJobs(null) ?? "http://127.0.0.1:3000";
  const touchedGtins = new Set<string>();
  const summary: Record<string, { rows: number; manualUnits: number; released: number; reingestFailed: number; zeroed: number }> = {};

  for (const family of families) {
    const { notePrefix, label } = PARTNER_LOCK_FAMILIES[family];
    const rows = await prisma.supplierVariant.findMany({
      where: { manualLock: true, manualNote: { startsWith: notePrefix } },
      select: {
        id: true,
        supplierVariantId: true,
        supplierProductName: true,
        sizeRaw: true,
        gtin: true,
        manualNote: true,
        manualPrice: true,
        manualStock: true,
        lastSyncAt: true,
        stock: true,
        price: true,
      },
      orderBy: { supplierVariantId: "asc" },
      ...(limit ? { take: limit } : {}),
    });
    const s = { rows: rows.length, manualUnits: 0, released: 0, reingestFailed: 0, zeroed: 0 };
    summary[family] = s;
    console.info(`[release-locks] ${label}: ${rows.length} locked rows (${write ? "WRITE" : "dry-run"})`);

    for (const row of rows) {
      s.manualUnits += row.manualStock ?? 0;
      const data = buildLiquidationReleaseData({
        lastSyncAt: row.lastSyncAt,
        note: releaseNote(family, row.manualNote, now),
        now,
      });
      const zeroed = "stock" in data;
      if (zeroed) s.zeroed += 1;
      console.info(
        `  ${write ? "release" : "would release"} ${row.supplierVariantId} | ${row.supplierProductName ?? "?"} ${row.sizeRaw ?? ""} | gtin=${row.gtin ?? "-"} | manual=${row.manualPrice ?? "-"}x${row.manualStock ?? 0} | live=${row.price ?? "-"}x${row.stock}${zeroed ? " | stale→stock0" : ""}`
      );
      if (!write) continue;
      await prisma.supplierVariant.update({ where: { id: row.id }, data });
      s.released += 1;
      if (row.supplierVariantId.startsWith("stx_")) {
        const restored = await reingestStoredStxProductForSupplierVariant(row.supplierVariantId);
        if (!restored.ok) {
          s.reingestFailed += 1;
          console.warn(`  reingest failed ${row.supplierVariantId}: ${restored.error}`);
        }
      }
      if (row.gtin) touchedGtins.add(row.gtin);
    }
  }

  console.info("[release-locks] summary", JSON.stringify(summary));
  if (!write || touchedGtins.size === 0) return;

  for (const gtin of touchedGtins) {
    try {
      const res = await convergeVariant(gtin, { afterWebSale: true });
      console.info(`  converge ${gtin} desired=${res.desired} changes=${res.changes.join(" | ") || "-"}`);
    } catch (err: any) {
      console.error(`  converge ${gtin} failed: ${err?.message ?? err}`);
    }
  }
  const stockPush = await startFeedPushAsync({ origin, scope: "stock", triggerSource: "manual-pricing" });
  const pricePush = await startFeedPushAsync({ origin, scope: "price", triggerSource: "manual-pricing" });
  console.info("[release-locks] feed push", JSON.stringify({ stockPush, pricePush }));
}

main()
  .catch((error) => {
    console.error("[release-locks] fatal", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
