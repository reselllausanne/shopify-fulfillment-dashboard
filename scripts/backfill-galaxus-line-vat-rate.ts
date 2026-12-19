/**
 * Galaxus order lines stored with vatRate 0 while Galaxus gave the tax per unit: the rate is set from that amount,
 * as the import now does (galaxus/edi/vatRate.ts). Invoices are unchanged (they already derived the rate); credit
 * notes, invoice PDFs and screens read the stored rate. Théo's OK 2026-12-16.
 *
 * Writes only lines whose rate is still 0, and saves their ids first (to put them back: --restore=<file>).
 *
 * Usage:
 *   npx tsx scripts/backfill-galaxus-line-vat-rate.ts                 (dry run)
 *   npx tsx scripts/backfill-galaxus-line-vat-rate.ts --apply --backup=/path/backup.json
 *   npx tsx scripts/backfill-galaxus-line-vat-rate.ts --restore=/path/backup.json
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { prisma } from "@/app/lib/prisma";
import { galaxusLineVatRate } from "@/galaxus/edi/vatRate";

const APPLY = process.argv.includes("--apply");
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;

async function restore(file: string) {
  const ids = JSON.parse(readFileSync(file, "utf8")) as { ids: string[] };
  const res = await prisma.galaxusOrderLine.updateMany({ where: { id: { in: ids.ids } }, data: { vatRate: 0 } });
  console.log(`restored ${res.count} lines to 0`);
}

async function main() {
  const back = arg("restore");
  if (back) return restore(back);
  const lines = await prisma.galaxusOrderLine.findMany({ where: { vatRate: 0 }, select: { id: true, taxAmountPerUnit: true, unitNetPrice: true } });
  const byRate = new Map<string, string[]>();
  for (const l of lines) {
    const rate = galaxusLineVatRate(null, l.taxAmountPerUnit?.toString() ?? null, l.unitNetPrice?.toString() ?? null);
    if (rate === "0") continue;
    byRate.set(rate, [...(byRate.get(rate) ?? []), l.id]);
  }
  console.log(`lines at 0: ${lines.length}; to set: ${Array.from(byRate.entries()).map(([r, ids]) => `${r} % × ${ids.length}`).join(", ") || "none"}`);
  if (!APPLY) return console.log("dry run: nothing written (--apply to write)");
  const backup = arg("backup");
  if (!backup) throw new Error("--backup=<file> is required with --apply");
  writeFileSync(backup, JSON.stringify({ at: new Date().toISOString(), ids: Array.from(byRate.values()).flat() }));
  // Interactive transaction: the app's client is extended, so an array of its calls is refused by $transaction.
  const written = await prisma.$transaction(async (tx) => {
    let n = 0;
    for (const [rate, ids] of byRate.entries()) {
      for (let i = 0; i < ids.length; i += 1000) {
        n += (await tx.galaxusOrderLine.updateMany({ where: { id: { in: ids.slice(i, i + 1000) }, vatRate: 0 }, data: { vatRate: Number(rate) } })).count;
      }
    }
    return n;
  }, { timeout: 120_000 });
  console.log(`written: ${written} lines (backup ${backup})`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
