/**
 * The SAV tickets pass by hand (lib/sav/gorgiasSync.ts). The background worker runs it every 10 minutes when
 * SAV_GORGIAS_TICKETS=1; this script is for looking at one pass first.
 *
 *   npx tsx scripts/sav/gorgias-sync.ts            dry run: reads our tables and Gorgias, writes nothing
 *   npx tsx scripts/sav/gorgias-sync.ts --apply    opens the tickets, closes the tasks, writes the notes
 *   --max=5                                        at most 5 new tickets in this pass (default 15)
 *
 * On the VPS: docker compose exec -T worker-ops-background npx tsx scripts/sav/gorgias-sync.ts
 */
import { prisma } from "@/app/lib/prisma";
import { runSavGorgiasPass } from "@/lib/sav/gorgiasSync";

const apply = process.argv.includes("--apply");
const max = Number(process.argv.find((a) => a.startsWith("--max="))?.split("=")[1]);

async function main() {
  const r = await runSavGorgiasPass({ apply, ...(Number.isFinite(max) && max >= 0 ? { maxNew: Math.floor(max) } : {}) });
  const show = (title: string, list: string[]) => {
    if (!list.length) return;
    console.log(`\n${title} (${list.length})`);
    for (const l of list) console.log(`  ${l}`);
  };
  console.log(apply ? "Passage réel" : "À blanc (--apply pour écrire)");
  show("Tickets ouverts", r.opened);
  show("Tickets à ouvrir", r.wouldOpen);
  show("Déjà liés", r.linked);
  show("Tâches closes (ticket fermé)", r.tasksClosed);
  show("Notes sur ticket", r.notes);
  show("Retards : client prévenu", r.lateInformed);
  show("Retards : ticket rouvert", r.reopened);
  show("Reportés", r.skipped);
  show("Erreurs", r.errors);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
