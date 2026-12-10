/**
 * The parcel watch by hand. The background worker runs it by itself at 08:30 and 15:30 on business days when
 * LOST_PARCEL_SCAN=1 (lib/lostParcel/loop.ts); this script is for looking at one pass.
 *
 *   npx tsx scripts/lost-parcel-alert.ts           dry run: reads our parcels and La Poste, writes nothing
 *   npx tsx scripts/lost-parcel-alert.ts --write   also opens / refreshes / closes the SAV tasks, pushes new alerts
 *   --max=50  at most 50 carrier reads    --days=14  parcels sent in the last 14 days    --threshold=2
 *
 * On the VPS: docker compose exec -T worker-ops-background npx tsx scripts/lost-parcel-alert.ts
 * Never writes to a customer, a shop or the carrier.
 */
import { prisma } from "@/app/lib/prisma";
import { runLostParcelPass, type ScanConfig, type ScanEvent } from "@/lib/lostParcel/scan";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const num = (name: string) => {
  const n = Number(arg(name));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

const WRITE = process.argv.includes("--write");
const UNREADABLE_LINES = 15;

async function main() {
  const cfg: Partial<ScanConfig> = {};
  if (num("max")) cfg.maxReads = num("max");
  if (num("days")) cfg.windowDays = num("days");
  if (num("threshold")) cfg.threshold = num("threshold");
  let unreadable = 0;
  const log = (e: ScanEvent) => {
    const p = e.parcel;
    if (e.outcome === "UNREADABLE" && ++unreadable > UNREADABLE_LINES) return;
    const why = e.outcome === "UNREADABLE" ? (e.read && !e.read.ok ? e.read.message : "non demandé (même refus sur tous les colis)") : `${e.days ?? "?"} j ouvrés sans scan${e.task ? `, tâche ${e.task}` : ""}`;
    console.log([p.channel.padEnd(17), p.orderName.padEnd(12), p.trackingNumber.padEnd(22), `parti ${p.shippedAt.toISOString().slice(0, 10)}`, e.outcome.padEnd(10), why].join(" "));
  };
  console.log(WRITE ? "[lost-parcel] pass WITH writes (SAV tasks, push)" : "[lost-parcel] dry run: nothing is written (add --write to open the SAV tasks)");
  const summary = await runLostParcelPass({ dryRun: !WRITE, log, cfg });
  if (unreadable > UNREADABLE_LINES) console.log(`… ${unreadable - UNREADABLE_LINES} other unreadable parcel(s) not listed`);
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
