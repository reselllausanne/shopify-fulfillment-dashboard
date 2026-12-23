/**
 * The 48 h flag sweep (lib/warehouseChannelStock/stale48h.ts) by hand; the warehouse loop runs it every 6 hours.
 *
 *   npx tsx scripts/warehouse/sweep-stale-48h.ts          # dry run: what would change
 *   npx tsx scripts/warehouse/sweep-stale-48h.ts --live   # writes the flags
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import { sweepStale48h } from "@/lib/warehouseChannelStock/stale48h";
import { realStale48hShop } from "@/lib/warehouseChannelStock/shopifyWriter";

async function main() {
  const live = process.argv.includes("--live");
  const r = await sweepStale48h({ q: (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params), shop: realStale48hShop(), live });
  console.log(JSON.stringify({ mode: r.mode, products: r.products, cleared: r.cleared, added: r.added, applied: r.applied, refused: r.refused, errors: r.errors }, null, 1));
  for (const w of r.writes) console.log(`${w.value ? "+" : "-"} ${w.key.padEnd(18)} ${w.ownerId}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
