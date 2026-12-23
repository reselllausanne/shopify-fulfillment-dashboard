/**
 * Warehouse pages outside fashion / collectibles back to draft (lib/warehouseChannelStock/retireOffSite.ts) by hand;
 * the creator loop runs it after each creation pass.
 *
 *   npx tsx scripts/warehouse/retire-off-site.ts          # dry run: which pages
 *   npx tsx scripts/warehouse/retire-off-site.ts --live   # puts them back to draft
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import { retireOffSitePages } from "@/lib/warehouseChannelStock/retireOffSite";
import { realRetireShop } from "@/lib/warehouseChannelStock/shopifyWriter";

async function main() {
  const live = process.argv.includes("--live");
  const r = await retireOffSitePages({ q: (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params), shop: realRetireShop(), live });
  console.log(JSON.stringify({ mode: live ? "live" : "dry", checked: r.checked, drafted: r.drafted, refused: r.refused }, null, 1));
  for (const p of r.offSite) console.log(`- ${p.title}  (${p.why})  ${p.id}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
