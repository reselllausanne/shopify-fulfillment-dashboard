/**
 * Make the Shopify pages of the warehouse barcodes Shopify lacks (lib/warehouseChannelStock/createMissing.ts), by hand.
 *
 *   npx tsx scripts/warehouse/shopify-create-missing.ts            # dry run: what would be made, nothing written
 *   npx tsx scripts/warehouse/shopify-create-missing.ts --live     # makes the pages (retry delays ignored)
 *   options: --groups=N (models, default 3) --gtin=123,456 (only these barcodes)
 */
import { prisma } from "@/app/lib/prisma";
import { runCreateMissing } from "@/lib/warehouseChannelStock/createMissing";

async function main() {
  const args = process.argv.slice(2);
  const arg = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const live = args.includes("--live");
  const r = await runCreateMissing({
    q: (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params),
    exec: (sql, params = []) => prisma.$executeRawUnsafe(sql, ...params),
    mode: live ? "live" : "dry",
    maxGroups: Number(arg("groups") ?? 3),
    onlyGtins: arg("gtin")?.split(",").filter(Boolean),
    force: true,
  });
  console.log(JSON.stringify({ mode: r.mode, ms: r.ms, missing: r.missing, due: r.due, groups: r.groupsTried, skipped: r.skipped ?? null }, null, 1));
  for (const o of r.outcomes) console.log(`${o.status.padEnd(10)} ${String(o.via ?? "").padEnd(12)} ${o.gtin}  ${o.name.slice(0, 50)}  →  ${o.detail}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
