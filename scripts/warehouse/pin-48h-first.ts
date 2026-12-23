/**
 * Shelf pairs first in the express collection (lib/warehouseChannelStock/pin48hFirst.ts) by hand; the warehouse loop
 * runs it every 6 hours after the 48 h flag sweep.
 *
 *   npx tsx scripts/warehouse/pin-48h-first.ts          # dry run: how many moves
 *   npx tsx scripts/warehouse/pin-48h-first.ts --live   # switches to manual order if needed and moves
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import { pin48hFirst } from "@/lib/warehouseChannelStock/pin48hFirst";
import { realPin48hShop } from "@/lib/warehouseChannelStock/shopifyWriter";

async function main() {
  const live = process.argv.includes("--live");
  const r = await pin48hFirst({ q: (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params), shop: realPin48hShop(), live });
  console.log(JSON.stringify({ mode: live ? "live" : "dry", collections: r }, null, 1));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
