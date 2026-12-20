/**
 * The unbuyable-pair refund by hand (lib/unbuyableRefund). The background worker runs it every 30 minutes in the
 * daytime (on unless UNBUYABLE_REFUND=off); this script shows what the next pass does.
 *
 *   npx tsx scripts/unbuyable-refund-pass.ts           dry run: reads the order book, writes nothing (no journal line either)
 *   npx tsx scripts/unbuyable-refund-pass.ts --journal dry run, and leaves its line in the job log
 *   --after-days=5   days between the "looking for another seller" mail and the refund
 *   --search         also pays for up to 3 new searches in the shops of the world (else only those of the last 48 h)
 *
 * On the VPS: docker compose exec -T worker-ops-background npx tsx scripts/unbuyable-refund-pass.ts
 * This script never refunds and never writes to a customer, whatever UNBUYABLE_REFUND says.
 */
import { prisma } from "@/app/lib/prisma";
import { configFromEnv } from "@/lib/unbuyableRefund/decide";
import { liveDeps, runPass, runUnbuyablePass } from "@/lib/unbuyableRefund/scan";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

async function main() {
  const cfg = { ...configFromEnv(), mode: "dry" as const };
  const after = Number(arg("after-days"));
  if (Number.isFinite(after) && after > 0) cfg.afterDays = after;
  const report = process.argv.includes("--journal") ? await runUnbuyablePass({ cfg }) : await runPass(
        {
          ...liveDeps(),
          // The script only shows: it reads stored searches (paid ones with --search), and never notifies the phone.
          alertFound: async () => undefined,
          elsewhere: async (c, allowPaid) => liveDeps().elsewhere!(c, allowPaid && process.argv.includes("--search")),
        },
        cfg
      );
  const show = (title: string, rows: { order: string; pair: string; text: string }[]) => {
    console.log(`\n${title} (${rows.length})`);
    for (const r of rows) console.log(`  ${r.order.padEnd(7)} ${r.pair.slice(0, 52).padEnd(52)} ${r.text}`);
  };
  console.log(`Paires annulées chez le fournisseur : ${report.considered} · délai ${cfg.afterDays} j · ${report.skipped} hors règle`);
  show("Le prochain passage agirait", report.wouldAct);
  show("En attente", report.waiting);
  show("Pour une personne", report.people);
  show("Erreurs", report.errors);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
